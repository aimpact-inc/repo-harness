#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { API, type Checker, type Project, type Snapshot } from 'typescript/unstable/async';
import { ARCHCTX_REQUIRED_VERSION } from '../src/core/architecture/projection';
import { runPackageLocalArchctxJson } from '../src/effects/architecture/archctx-provider';
import { readArchitectureNativeContext } from '../src/effects/architecture/architecture-read';
import {
  NodeFlags,
  SyntaxKind,
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAssignmentOperator,
  isArrayBindingPattern,
  isAwaitExpression,
  isBinaryExpression,
  isBlock,
  isCallExpression,
  isCaseClause,
  isCatchClause,
  isClassDeclaration,
  isComputedPropertyName,
  isConditionalExpression,
  isConstructorDeclaration,
  isDefaultClause,
  isDoStatement,
  isElementAccessExpression,
  isEnumDeclaration,
  isExportDeclaration,
  isExpressionStatement,
  isExternalModuleReference,
  isForStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isForInStatement,
  isForOfStatement,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isMethodDeclaration,
  isModuleBlock,
  isNamedImports,
  isNamespaceImport,
  isNewExpression,
  isNonNullExpression,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPrefixUnaryExpression,
  isPostfixUnaryExpression,
  isQualifiedName,
  isRegularExpressionLiteral,
  isSatisfiesExpression,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isSourceFile,
  isStringLiteralLikeNode,
  isStringLiteral,
  isTaggedTemplateExpression,
  isTemplateExpression,
  isTypeAliasDeclaration,
  isTypeQueryNode,
  isVariableDeclaration,
  isVariableDeclarationList,
  isVariableStatement,
  isWhileStatement,
  isYieldExpression,
  type BindingName,
  type CallExpression,
  type Identifier,
  type Node,
  type ParameterDeclaration,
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
const MODULE_SPECIFIERS = new Set(['module', 'node:module']);
const UTIL_SPECIFIERS = new Set(['util', 'node:util']);
const CHILD_PROCESS_SPAWN_FUNCS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const BUN_SPAWN_CALLS = new Set(['Bun.spawn', 'Bun.spawnSync']);
const PI_RESOLVER_FUNCS = new Set(['resolvePiPathTarget', 'resolvePiLaunchTarget', 'piExecutable']);
const WINDOWS_LAUNCHER_FUNCS = new Set(['resolveWindowsPathCommand', 'resolveWindowsLaunchTarget']);
const PI_EXECUTABLE_SPECIFIER = /(?:^|[\\/])pi-executable(?:\.[cm]?[jt]s)?$/;
const WINDOWS_LAUNCHER_SPECIFIER = /(?:^|[\\/])process-windows-launcher(?:\.[cm]?[jt]s)?$/;
const LAUNCH_TARGET_PROPS = new Set(['command', 'path', 'entryPath']);
const POSIX_SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'fish']);
const CMD_SHELL_NAMES = new Set(['cmd']);
const MAX_STRING_COMBINATIONS = 64;
const HOST_CLI_SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_SOURCE_EXT = /\.d\.[cm]?ts$/;

function isHostCliSourceFile(name: string): boolean {
  return HOST_CLI_SOURCE_EXT.test(name) && !DECLARATION_SOURCE_EXT.test(name);
}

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

function unwrapExpression(node: Node, unwrapAwait = false): Node {
  let current = node;
  while (
    isParenthesizedExpression(current) || isAsExpression(current) || isNonNullExpression(current) ||
    isSatisfiesExpression(current) || (unwrapAwait && isAwaitExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

const unwrapValueExpression = (node: Node): Node => unwrapExpression(node, true);

const hasDeclareModifier = (node: { readonly modifiers?: readonly Node[] }): boolean =>
  node.modifiers?.some((modifier) => modifier.kind === SyntaxKind.DeclareKeyword) === true;

const isFunctionLikeNode = (node: Node): boolean =>
  isFunctionDeclaration(node) || isFunctionExpression(node) || isArrowFunction(node) ||
  isMethodDeclaration(node) || isGetAccessorDeclaration(node) || isSetAccessorDeclaration(node) ||
  isConstructorDeclaration(node);

const isStatementContainerNode = (node: Node): node is Node & { readonly statements: readonly Node[] } =>
  isBlock(node) || isCaseClause(node) || isDefaultClause(node) || isModuleBlock(node) || isSourceFile(node);

const isLoopStatementNode = (node: Node): boolean =>
  isForStatement(node) || isForInStatement(node) || isForOfStatement(node) || isWhileStatement(node) || isDoStatement(node);

type ShellDialect = 'posix' | 'cmd' | 'both';

function hostCliFromExecutableText(raw: string, stripQuotes: 'both' | 'none' = 'both'): HostCliName | null {
  const trimmed = stripQuotes === 'both' ? raw.trim().replace(/^["']|["']$/g, '') : raw.trim();
  if (trimmed === '') return null;
  const segment = trimmed.split(/[\\/]/).at(-1) ?? '';
  const stem = segment.replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  return HOST_CLI_NAMES.has(stem as HostCliName) ? (stem as HostCliName) : null;
}

function isPosixWordBoundary(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '<' || ch === '>' || ch === '(' || ch === ')';
}

function splitUnquotedPosixCommands(raw: string): string[] {
  const commands: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inWord = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) { current += ch + raw[++i]!; continue; }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; current += ch; continue; }
    if (ch === '\\' && i + 1 < raw.length) {
      if (raw[i + 1] === '\n') { i += 1; continue; } // POSIX line continuation preserves word state.
      inWord = true; current += ch + raw[++i]!; continue;
    }
    if (ch === '#' && !inWord) {
      while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
      if (current.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(current);
      current = ''; inWord = false; continue;
    }
    inWord = !isPosixWordBoundary(ch);
    current += ch;
  }
  if (current.replace(/^[ \t]+|[ \t]+$/g, '') !== '') commands.push(current);
  return commands;
}

function extractFirstPosixWord(rest: string): string {
  let token = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < rest.length) {
        const next = rest[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') { token += next; i += 1; continue; }
        if (next === '\n') { i += 1; continue; }
      }
      if (ch === quote) { quote = null; continue; }
      token += ch; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\' && i + 1 < rest.length) {
      if (rest[i + 1] === '\n') { i += 1; continue; }
      token += rest[++i]!; continue;
    }
    if (isPosixWordBoundary(ch) || ch === ';' || ch === '&' || ch === '|' || ch === '\n') break;
    token += ch;
  }
  return token;
}

function hostCliFromPosixCommand(raw: string): HostCliName | null {
  for (const segment of splitUnquotedPosixCommands(raw)) {
    let rest = segment.replace(/^[ \t]+/, '');
    while (rest.startsWith('(') || /^[{!][ \t]+/.test(rest)) rest = rest.slice(1).replace(/^[ \t]+/, '');
    while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'[^']*'|[^ \t;&|<>()]*)[ \t]+/u.test(rest)) {
      rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'[^']*'|[^ \t;&|<>()]*)[ \t]+/u, '');
    }
    if (rest === '') continue;
    const cli = hostCliFromExecutableText(extractFirstPosixWord(rest), 'none');
    if (cli !== null) return cli;
  }
  return null;
}

function splitUnquotedCmdCommands(raw: string): string[] {
  const commands: string[] = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') { inQuote = !inQuote; current += ch; continue; }
    if (inQuote) { current += ch; continue; }
    if (ch === '^' && i + 1 < raw.length) { current += ch + raw[++i]!; continue; }
    if (/^[ \t\r(@]*$/.test(current) && /^rem(?=[ \t\r\n]|$)/i.test(raw.slice(i))) {
      while (i + 1 < raw.length && raw[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === '\n') {
      if (current.replace(/^[ \t\r]+|[ \t\r]+$/g, '') !== '') commands.push(current);
      current = ''; continue;
    }
    current += ch;
  }
  if (current.replace(/^[ \t\r]+|[ \t\r]+$/g, '') !== '') commands.push(current);
  return commands;
}

function extractFirstCmdWord(rest: string): string {
  let token = '';
  let inQuote = false;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (inQuote) { token += ch; continue; }
    if (ch === '^' && i + 1 < rest.length) { token += rest[++i]!; continue; }
    if (/[ \t\r\n&|<>()=,;]/.test(ch)) break;
    token += ch;
  }
  return token;
}

function hostCliFromCmdCommand(raw: string): HostCliName | null {
  for (const segment of splitUnquotedCmdCommands(raw)) {
    const rest = segment.replace(/^[ \t\r(@]+/, '');
    if (rest === '') continue;
    const cli = hostCliFromExecutableText(extractFirstCmdWord(rest), 'none');
    if (cli !== null) return cli;
  }
  return null;
}

function hostCliFromShellCommand(raw: string, dialect: ShellDialect = 'both'): HostCliName | null {
  if (dialect === 'posix') return hostCliFromPosixCommand(raw);
  if (dialect === 'cmd') return hostCliFromCmdCommand(raw);
  return hostCliFromPosixCommand(raw) ?? hostCliFromCmdCommand(raw);
}

function shellDialectFromPath(raw: string): ShellDialect {
  const stem = (raw.trim().split(/[\\/]/).at(-1) ?? '').replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  if (POSIX_SHELL_NAMES.has(stem)) return 'posix';
  if (CMD_SHELL_NAMES.has(stem)) return 'cmd';
  return 'both';
}

type LexicalBinding =
  | { readonly kind: 'var'; readonly decl: VariableDeclaration; readonly props?: readonly string[]; readonly isAmbient: boolean }
  | { readonly kind: 'param'; readonly decl: ParameterDeclaration; readonly props?: readonly string[] }
  | { readonly kind: 'func'; readonly decl: Node; readonly isAmbient: boolean }
  | { readonly kind: 'import_named'; readonly decl: Node; readonly specifier: string; readonly importedName: string }
  | { readonly kind: 'import_default' | 'import_namespace'; readonly decl: Node; readonly specifier: string }
  | { readonly kind: 'other'; readonly decl: Node };

function matchBindingPattern(
  pattern: BindingName,
  name: string,
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
): { readonly matched: true; readonly props?: readonly string[] } | null {
  if (isIdentifier(pattern)) return pattern.text === name ? { matched: true } : null;
  if (isObjectBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (element.name && isIdentifier(element.name) && element.name.text === name) {
        const props = element.propertyName
          ? propertyKeyNames(element.propertyName, scopeNode, source, visited)
          : [element.name.text];
        return { matched: true, props };
      }
    }
  }
  return null;
}

function findLexicalBinding(
  scopeNode: Node,
  name: string,
  source: SourceFile,
  visited = new Set<Node>(),
): LexicalBinding | null {
  let current: Node | undefined = scopeNode;
  while (current) {
    if (
      isFunctionDeclaration(current) || isFunctionExpression(current) || isArrowFunction(current) ||
      isMethodDeclaration(current) || isGetAccessorDeclaration(current) || isSetAccessorDeclaration(current) ||
      isConstructorDeclaration(current)
    ) {
      for (const param of current.parameters) {
        const hit = matchBindingPattern(param.name, name, param, source, visited);
        if (hit) return { kind: 'param', decl: param, ...(hit.props ? { props: hit.props } : {}) };
      }
      if (isFunctionExpression(current) && current.name?.text === name) {
        return { kind: 'func', decl: current, isAmbient: false };
      }
    }
    if (isCatchClause(current) && current.variableDeclaration) {
      const decl = current.variableDeclaration;
      const hit = matchBindingPattern(decl.name, name, decl, source, visited);
      if (hit) return { kind: 'var', decl, isAmbient: false, ...(hit.props ? { props: hit.props } : {}) };
    }
    if (
      (isForStatement(current) || isForInStatement(current) || isForOfStatement(current)) &&
      current.initializer && isVariableDeclarationList(current.initializer)
    ) {
      for (const decl of current.initializer.declarations) {
        const hit = matchBindingPattern(decl.name, name, decl, source, visited);
        if (hit) return { kind: 'var', decl, isAmbient: false, ...(hit.props ? { props: hit.props } : {}) };
      }
    }
    if (isStatementContainerNode(current)) {
      for (const statement of current.statements) {
        if (isVariableStatement(statement)) {
          const isAmbient = hasDeclareModifier(statement);
          for (const decl of statement.declarationList.declarations) {
            const hit = matchBindingPattern(decl.name, name, decl, source, visited);
            if (hit) return { kind: 'var', decl, isAmbient, ...(hit.props ? { props: hit.props } : {}) };
          }
        } else if (isFunctionDeclaration(statement) && statement.name?.text === name) {
          return { kind: 'func', decl: statement, isAmbient: statement.body === undefined || hasDeclareModifier(statement) };
        } else if ((isClassDeclaration(statement) || isEnumDeclaration(statement)) && statement.name?.text === name) {
          return { kind: 'other', decl: statement };
        } else if (isImportDeclaration(statement) && isStringLiteralLikeNode(statement.moduleSpecifier)) {
          const specifier = statement.moduleSpecifier.text;
          const clause = statement.importClause;
          if (!clause) continue;
          if (clause.name?.text === name) return { kind: 'import_default', decl: statement, specifier };
          const bindings = clause.namedBindings;
          if (bindings && isNamespaceImport(bindings) && bindings.name.text === name) {
            return { kind: 'import_namespace', decl: statement, specifier };
          }
          if (bindings && isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.name.text === name) {
                return { kind: 'import_named', decl: element, specifier, importedName: element.propertyName?.text ?? element.name.text };
              }
            }
          }
        } else if (
          isImportEqualsDeclaration(statement) && statement.name.text === name &&
          isExternalModuleReference(statement.moduleReference) && statement.moduleReference.expression &&
          isStringLiteralLikeNode(statement.moduleReference.expression)
        ) {
          return { kind: 'import_namespace', decl: statement, specifier: statement.moduleReference.expression.text };
        }
      }
    }
    current = current.parent;
  }
  return null;
}

function bindingOwnerScope(decl: VariableDeclaration | ParameterDeclaration, source: SourceFile): Node {
  const isBlockScoped = isVariableDeclaration(decl) && isVariableDeclarationList(decl.parent)
    && (decl.parent.flags & (NodeFlags.Const | NodeFlags.Let)) !== 0;
  let current: Node | undefined = decl.parent;
  while (current) {
    if (isBlockScoped ? isStatementContainerNode(current) : (isFunctionLikeNode(current) || isSourceFile(current))) {
      return current;
    }
    current = current.parent;
  }
  return source;
}

type VariableWriteKind = 'assign' | 'plus_assign' | 'logical_assign' | 'other_compound';

interface VariableWrite {
  readonly pos: number;
  readonly endPos: number;
  readonly container: Node | null;
  readonly enclosingFunction: Node | null;
  readonly rhs: Node | null;
  readonly kind: VariableWriteKind;
  readonly mustExecuteInContainer: boolean;
  readonly loops: ReadonlySet<Node>;
}

function collectWritesToDecl(
  decl: VariableDeclaration | ParameterDeclaration,
  targetName: string,
  ownerScope: Node,
  source: SourceFile,
): VariableWrite[] {
  const writes: VariableWrite[] = [];
  visit(ownerScope, (node) => {
    if (!isIdentifier(node) || node.text !== targetName || !isAssignedIdentifier(node)) return;
    if (findLexicalBinding(node, targetName, source)?.decl !== decl) return;

    const loops = new Set<Node>();
    let enclosingFunction: Node | null = null;
    for (let cursor = node.parent; cursor && cursor !== ownerScope; cursor = cursor.parent) {
      if (isLoopStatementNode(cursor)) loops.add(cursor);
      if (enclosingFunction === null && isFunctionLikeNode(cursor)) enclosingFunction = cursor;
    }

    let lhs: Node = node;
    while (lhs.parent && (isParenthesizedExpression(lhs.parent) || isNonNullExpression(lhs.parent))) lhs = lhs.parent;
    const parent = lhs.parent;
    let rhs: Node | null = null;
    let kind: VariableWriteKind = 'other_compound';
    if (parent && isBinaryExpression(parent) && parent.left === lhs) {
      const op = parent.operatorToken.kind;
      if (op === SyntaxKind.EqualsToken) { rhs = parent.right; kind = 'assign'; }
      else if (op === SyntaxKind.PlusEqualsToken) { rhs = parent.right; kind = 'plus_assign'; }
      else if (
        op === SyntaxKind.QuestionQuestionEqualsToken ||
        op === SyntaxKind.BarBarEqualsToken ||
        op === SyntaxKind.AmpersandAmpersandEqualsToken
      ) { rhs = parent.right; kind = 'logical_assign'; }
    }

    let exprNode: Node = node;
    while (exprNode.parent) {
      const next = exprNode.parent;
      if (isBinaryExpression(next) && isAssignmentOperator(next.operatorToken.kind)) { exprNode = next; break; }
      if (
        isParenthesizedExpression(next) || isNonNullExpression(next) || isPropertyAssignment(next) ||
        isShorthandPropertyAssignment(next) || isObjectLiteralExpression(next) || isArrayLiteralExpression(next) ||
        next.kind === SyntaxKind.SpreadElement || next.kind === SyntaxKind.SpreadAssignment
      ) { exprNode = next; continue; }
      exprNode = next;
      break;
    }
    while (exprNode.parent && isParenthesizedExpression(exprNode.parent)) exprNode = exprNode.parent;
    const statement = exprNode.parent && isExpressionStatement(exprNode.parent) ? exprNode.parent : null;
    const container = statement?.parent && isStatementContainerNode(statement.parent) ? statement.parent : null;

    writes.push({
      pos: (statement ?? exprNode).getStart(source),
      endPos: (statement ?? exprNode).getEnd(),
      container,
      enclosingFunction,
      rhs,
      kind,
      mustExecuteInContainer: statement !== null && container !== null,
      loops,
    });
  });
  return writes;
}

type ReachingValue =
  | { readonly kind: 'expr'; readonly node: Node; readonly fromDestructuredInitializer?: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'unknown' };

interface StringResolution {
  readonly values: readonly string[];
  readonly complete: boolean;
}

function objectLiteralPropertyValues(
  obj: Node,
  props: readonly string[],
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
): Node[] {
  const expr = unwrapValueExpression(obj);
  if (!isObjectLiteralExpression(expr) || props.length === 0) return [];
  const wanted = new Set(props);
  const matched: Node[] = [];
  for (const prop of expr.properties) {
    if (isPropertyAssignment(prop)) {
      if (propertyKeyNames(prop.name, scopeNode, source, visited).some((name) => wanted.has(name))) {
        matched.push(prop.initializer);
      }
    } else if (isShorthandPropertyAssignment(prop) && isIdentifier(prop.name) && wanted.has(prop.name.text)) {
      matched.push(prop.name);
    }
  }
  return matched;
}

function initializerReachingValues(
  initializer: Node | undefined,
  destructuredProps: readonly string[] | undefined,
  source: SourceFile,
  visited: Set<Node>,
): ReachingValue[] {
  if (!initializer) return [];
  if (destructuredProps !== undefined) {
    const unwrapped = unwrapValueExpression(initializer);
    if (isObjectLiteralExpression(unwrapped)) {
      return objectLiteralPropertyValues(unwrapped, destructuredProps, unwrapped, source, visited)
        .map((node) => ({ kind: 'expr', node } as const));
    }
    return [{ kind: 'expr', node: initializer, fromDestructuredInitializer: true }];
  }
  return [{ kind: 'expr', node: initializer }];
}

function dedupeReachingValues(values: readonly ReachingValue[]): ReachingValue[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const key = v.kind === 'string'
      ? `s:${v.value}`
      : v.kind === 'unknown'
        ? 'u'
        : `${v.fromDestructuredInitializer ? 'd' : 'e'}:${v.node.pos}:${v.node.end}:${v.node.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function reachingValues(
  decl: VariableDeclaration | ParameterDeclaration,
  targetName: string,
  useNode: Node,
  source: SourceFile,
  visited: Set<Node>,
  destructuredProps?: readonly string[],
): ReachingValue[] {
  if (isVariableDeclaration(decl) && isVariableDeclarationList(decl.parent) && (decl.parent.flags & NodeFlags.Const) !== 0) {
    return initializerReachingValues(decl.initializer, destructuredProps, source, visited);
  }
  const ownerScope = bindingOwnerScope(decl, source);
  const writes = collectWritesToDecl(decl, targetName, ownerScope, source);
  if (writes.length === 0) return initializerReachingValues(decl.initializer, destructuredProps, source, visited);

  const usePos = useNode.getStart(source);
  const ancestorContainers = new Set<Node>();
  const ancestorLoops = new Set<Node>();
  const ancestorFunctions = new Set<Node>();
  let crossedNestedFunction = false;
  for (let cursor: Node | undefined = useNode; cursor; cursor = cursor.parent) {
    if (!crossedNestedFunction && isStatementContainerNode(cursor)) ancestorContainers.add(cursor);
    if (isLoopStatementNode(cursor)) ancestorLoops.add(cursor);
    if (cursor === ownerScope) break;
    if (isFunctionLikeNode(cursor)) { ancestorFunctions.add(cursor); crossedNestedFunction = true; }
  }

  let latestKill: VariableWrite | null = null;
  for (const write of writes) {
    if (write.kind !== 'assign' || !write.mustExecuteInContainer || !write.container || !ancestorContainers.has(write.container)) continue;
    if (write.endPos > usePos) continue;
    if (latestKill === null || write.pos > latestKill.pos) latestKill = write;
  }

  const killPos = latestKill ? latestKill.pos : -1;
  let values: ReachingValue[] = latestKill !== null
    ? (latestKill.rhs ? [{ kind: 'expr', node: latestKill.rhs }] : [])
    : initializerReachingValues(decl.initializer, destructuredProps, source, visited);

  const sequentialWrites: VariableWrite[] = [];
  const unorderedWrites: VariableWrite[] = [];
  for (const write of writes) {
    if (write === latestKill) continue;
    const sharesLoop = [...write.loops].some((loop) => ancestorLoops.has(loop));
    const inNestedOtherFunction = write.enclosingFunction !== null && !ancestorFunctions.has(write.enclosingFunction);
    if (write.pos > killPos && write.endPos <= usePos) {
      (inNestedOtherFunction ? unorderedWrites : sequentialWrites).push(write);
    } else if (sharesLoop || (crossedNestedFunction && latestKill === null)) {
      unorderedWrites.push(write);
    }
  }
  sequentialWrites.sort((left, right) => left.pos - right.pos);
  unorderedWrites.sort((left, right) => left.pos - right.pos);

  const resolveNodeStrings = (node: Node): StringResolution =>
    visited.has(node) ? { values: [], complete: false } : withVisited(visited, node, () => resolvePossibleStrings(node, node, source, visited));

  const applyPlusAssign = (write: VariableWrite, isDefinite: boolean): void => {
    if (!write.rhs) { values.push({ kind: 'unknown' }); return; }
    const rhsRes = resolveNodeStrings(write.rhs);
    const baseStrings = (v: ReachingValue): StringResolution | null => (
      v.kind === 'string' ? { values: [v.value], complete: true }
        : v.kind === 'expr' && !v.fromDestructuredInitializer ? resolveNodeStrings(v.node) : null
    );
    if (isDefinite && rhsRes.complete && rhsRes.values.length > 0) {
      const next: ReachingValue[] = [];
      let overflowed = false;
      for (const existing of values) {
        const base = baseStrings(existing);
        const folded = base && base.complete ? combineStringLists(base, rhsRes) : null;
        if (folded && folded.complete && next.length + folded.values.length <= MAX_STRING_COMBINATIONS) {
          for (const value of folded.values) next.push({ kind: 'string', value });
        } else {
          if (folded && !folded.complete) overflowed = true;
          next.push(existing);
        }
      }
      if (overflowed) next.push({ kind: 'unknown' });
      values = dedupeReachingValues(next);
      return;
    }
    if (rhsRes.values.length > 0) {
      for (const existing of [...values]) {
        const base = baseStrings(existing);
        if (!base) continue;
        for (const value of combineStringLists(base, rhsRes).values) values.push({ kind: 'string', value });
      }
    }
    if (!rhsRes.complete) values.push({ kind: 'unknown' });
    values = dedupeReachingValues(values);
  };

  for (const write of sequentialWrites) {
    if (write.kind === 'plus_assign') {
      applyPlusAssign(write, write.mustExecuteInContainer && write.container !== null && ancestorContainers.has(write.container));
    } else {
      values.push(write.rhs ? { kind: 'expr', node: write.rhs } : { kind: 'unknown' });
    }
  }
  for (const write of unorderedWrites) {
    if (write.kind === 'plus_assign') applyPlusAssign(write, false);
    else values.push(write.rhs ? { kind: 'expr', node: write.rhs } : { kind: 'unknown' });
  }
  return dedupeReachingValues(values);
}

function combineStringLists(left: StringResolution, right: StringResolution): StringResolution {
  if (left.values.length === 0 || right.values.length === 0) return { values: [], complete: false };
  const combined: string[] = [];
  let overflowed = false;
  for (const a of left.values) {
    for (const b of right.values) {
      if (combined.length >= MAX_STRING_COMBINATIONS) { overflowed = true; break; }
      combined.push(a + b);
    }
    if (overflowed) break;
  }
  return { values: [...new Set(combined)], complete: left.complete && right.complete && !overflowed };
}

function resolvePossibleStrings(node: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): StringResolution {
  const expr = unwrapExpression(node);
  if (isStringLiteralLikeNode(expr)) return { values: [expr.text], complete: true };
  if (isConditionalExpression(expr)) {
    const a = resolvePossibleStrings(expr.whenTrue, scopeNode, source, visited);
    const b = resolvePossibleStrings(expr.whenFalse, scopeNode, source, visited);
    return { values: [...new Set([...a.values, ...b.values])], complete: a.complete && b.complete };
  }
  if (isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) {
      const a = resolvePossibleStrings(expr.left, scopeNode, source, visited);
      const b = resolvePossibleStrings(expr.right, scopeNode, source, visited);
      return { values: [...new Set([...a.values, ...b.values])], complete: a.complete && b.complete };
    }
    if (op === SyntaxKind.PlusToken) {
      return combineStringLists(
        resolvePossibleStrings(expr.left, scopeNode, source, visited),
        resolvePossibleStrings(expr.right, scopeNode, source, visited),
      );
    }
    return { values: [], complete: false };
  }
  if (isTemplateExpression(expr)) {
    let acc: StringResolution = { values: [expr.head.text], complete: true };
    for (const span of expr.templateSpans) {
      acc = combineStringLists(acc, resolvePossibleStrings(span.expression, scopeNode, source, visited));
      if (acc.values.length === 0) return { values: [], complete: false };
      acc = { values: acc.values.map((value) => value + span.literal.text), complete: acc.complete };
    }
    return { values: [...new Set(acc.values)], complete: acc.complete && acc.values.length > 0 };
  }
  if (isIdentifier(expr)) {
    const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
    if (!binding || (binding.kind !== 'var' && binding.kind !== 'param')) return { values: [], complete: false };
    const candidates = reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props);
    if (candidates.length === 0) return { values: [], complete: false };
    const collected: string[] = [];
    let complete = true;
    for (const candidate of candidates) {
      if (candidate.kind === 'string') { collected.push(candidate.value); continue; }
      if (candidate.kind === 'unknown' || candidate.fromDestructuredInitializer || visited.has(candidate.node)) {
        complete = false; continue;
      }
      visited.add(candidate.node);
      try {
        const res = resolvePossibleStrings(candidate.node, candidate.node, source, visited);
        collected.push(...res.values);
        if (!res.complete) complete = false;
      } finally { visited.delete(candidate.node); }
    }
    const unique = [...new Set(collected)];
    return { values: unique, complete: complete && unique.length > 0 };
  }
  return { values: [], complete: false };
}

function propertyKeyNames(nameNode: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): readonly string[] {
  if (isIdentifier(nameNode) || isStringLiteralLikeNode(nameNode)) return [nameNode.text];
  if (isComputedPropertyName(nameNode)) return resolvePossibleStrings(nameNode.expression, scopeNode, source, visited).values;
  return [];
}

function staticPropertyNames(
  expr: Node,
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
): { readonly object: Node; readonly names: readonly string[] } | null {
  if (isPropertyAccessExpression(expr)) return { object: expr.expression, names: [expr.name.text] };
  if (isElementAccessExpression(expr) && expr.argumentExpression) {
    const names = resolvePossibleStrings(expr.argumentExpression, scopeNode, source, visited).values;
    return names.length === 0 ? null : { object: expr.expression, names };
  }
  return null;
}

function unwrapReceiverOnlyBind(expr: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): Node | null {
  if (!isCallExpression(expr) || expr.arguments.length > 1 || expr.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)) {
    return null;
  }
  const access = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, source, visited);
  return access && access.names.includes('bind') ? access.object : null;
}

function withVisited<T>(visited: Set<Node>, node: Node, fn: () => T): T {
  visited.add(node);
  try { return fn(); } finally { visited.delete(node); }
}

function isUnshadowedGlobalBun(node: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): boolean {
  const expr = unwrapExpression(node);
  if (isIdentifier(expr)) {
    if (expr.text === 'Bun') {
      const binding = findLexicalBinding(scopeNode, 'Bun', source, visited);
      return binding === null || (binding.kind === 'var' && binding.isAmbient);
    }
    const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
    if (!binding || binding.kind !== 'var') return false;
    return reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props).some((c) => (
      c.kind === 'expr' && !c.fromDestructuredInitializer && !visited.has(c.node)
        && withVisited(visited, c.node, () => isUnshadowedGlobalBun(c.node, c.node, source, visited))
    ));
  }
  const access = staticPropertyNames(expr, scopeNode, source, visited);
  if (access && access.names.includes('Bun') && isIdentifier(unwrapExpression(access.object))) {
    return (unwrapExpression(access.object) as Identifier).text === 'globalThis'
      && findLexicalBinding(scopeNode, 'globalThis', source, visited) === null;
  }
  return false;
}

function resolveThenModuleSpecifiers(param: ParameterDeclaration, source: SourceFile, visited: Set<Node>): readonly string[] {
  const fn = param.parent;
  if (!fn || (!isArrowFunction(fn) && !isFunctionExpression(fn)) || fn.parameters[0] !== param) return [];
  const call = fn.parent;
  if (!call || !isCallExpression(call) || call.arguments[0] !== fn) return [];
  const access = staticPropertyNames(unwrapExpression(call.expression), call, source, visited);
  return access && access.names.includes('then') ? resolveModuleSpecifiers(access.object, call, source, visited) : [];
}

interface ExportMatcher {
  readonly names: ReadonlySet<string>;
  readonly matchesModule: (specifier: string) => boolean;
  readonly allowAmbient?: boolean;
  readonly allowUnbound?: boolean;
  readonly allowAnyModuleName?: string;
  readonly allowUnboundObject?: string;
  readonly allowGlobalBun?: boolean;
}

function matchesModuleExport(
  node: Node,
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
  matcher: ExportMatcher,
): boolean {
  const expr = unwrapValueExpression(node);
  const bound = unwrapReceiverOnlyBind(expr, scopeNode, source, visited);
  if (bound) return matchesModuleExport(bound, bound, source, visited, matcher);
  const nameHit = (n: string) => matcher.names.has(n) || n === matcher.allowAnyModuleName;
  const access = staticPropertyNames(expr, scopeNode, source, visited);
  if (access) {
    if (matcher.allowAnyModuleName && access.names.includes(matcher.allowAnyModuleName)) return true;
    if (!access.names.some((n) => matcher.names.has(n))) return false;
    if (matcher.allowGlobalBun && isUnshadowedGlobalBun(access.object, scopeNode, source, visited)) return true;
    if (resolveModuleSpecifiers(access.object, scopeNode, source, visited).some(matcher.matchesModule)) return true;
    if (matcher.allowUnboundObject) {
      const obj = unwrapExpression(access.object);
      if (isIdentifier(obj) && obj.text === matcher.allowUnboundObject) {
        const b = findLexicalBinding(scopeNode, matcher.allowUnboundObject, source, visited);
        return b === null || (b.kind === 'var' && b.isAmbient);
      }
    }
    return false;
  }
  if (!isIdentifier(expr)) return false;
  const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
  if (!binding) return Boolean((matcher.allowUnbound && matcher.names.has(expr.text)) || expr.text === matcher.allowAnyModuleName);
  if (binding.kind === 'import_named') {
    if (binding.importedName === matcher.allowAnyModuleName) return true;
    return matcher.names.has(binding.importedName) && matcher.matchesModule(binding.specifier);
  }
  if (binding.kind === 'func') {
    return expr.text === matcher.allowAnyModuleName || Boolean(matcher.allowAmbient && binding.isAmbient && matcher.names.has(expr.text));
  }
  if (binding.kind === 'param') {
    if (!binding.props?.some((p) => matcher.names.has(p)) || visited.has(binding.decl)) return false;
    return withVisited(visited, binding.decl, () => resolveThenModuleSpecifiers(binding.decl, source, visited).some(matcher.matchesModule));
  }
  if (binding.kind === 'var') {
    if (binding.isAmbient && binding.props === undefined && matcher.allowAmbient && nameHit(expr.text)) return true;
    return reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props).some((c) => {
      if (c.kind !== 'expr' || visited.has(c.node)) return false;
      return withVisited(visited, c.node, () => {
        if (c.fromDestructuredInitializer) {
          if (matcher.allowAnyModuleName && binding.props?.includes(matcher.allowAnyModuleName)) return true;
          if (!binding.props?.some((p) => matcher.names.has(p))) return false;
          if (matcher.allowGlobalBun && isUnshadowedGlobalBun(c.node, c.node, source, visited)) return true;
          return resolveModuleSpecifiers(c.node, c.node, source, visited).some(matcher.matchesModule);
        }
        return matchesModuleExport(c.node, c.node, source, visited, matcher);
      });
    });
  }
  return false;
}

const CREATE_REQUIRE_MATCHER: ExportMatcher = { names: new Set(['createRequire']), matchesModule: (s) => MODULE_SPECIFIERS.has(s) };
const PROMISIFY_MATCHER: ExportMatcher = { names: new Set(['promisify']), matchesModule: (s) => UTIL_SPECIFIERS.has(s), allowAmbient: true, allowUnbound: true, allowUnboundObject: 'util' };
const PI_RESOLVER_MATCHER: ExportMatcher = { names: PI_RESOLVER_FUNCS, matchesModule: (s) => PI_EXECUTABLE_SPECIFIER.test(s), allowAmbient: true };
const BUN_WHICH_MATCHER: ExportMatcher = { names: new Set(['which']), matchesModule: () => false, allowGlobalBun: true };
const PATH_LOOKUP_MATCHER: ExportMatcher = { names: WINDOWS_LAUNCHER_FUNCS, matchesModule: (s) => WINDOWS_LAUNCHER_SPECIFIER.test(s), allowAmbient: true, allowAnyModuleName: 'findCommandOnPath' };

function isRequireFunctionExpr(node: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): boolean {
  const expr = unwrapValueExpression(node);
  const bound = unwrapReceiverOnlyBind(expr, scopeNode, source, visited);
  if (bound) return isRequireFunctionExpr(bound, bound, source, visited);
  if (isCallExpression(expr)) return matchesModuleExport(expr.expression, scopeNode, source, visited, CREATE_REQUIRE_MATCHER);
  if (!isIdentifier(expr)) return false;
  const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
  if (binding === null) return expr.text === 'require';
  if (binding.kind === 'func') return binding.isAmbient && expr.text === 'require';
  if (binding.kind === 'var') {
    if (binding.isAmbient && binding.props === undefined) return expr.text === 'require';
    return reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props).some((c) => (
      c.kind === 'expr' && !c.fromDestructuredInitializer && !visited.has(c.node)
        && withVisited(visited, c.node, () => isRequireFunctionExpr(c.node, c.node, source, visited))
    ));
  }
  return false;
}

function resolveModuleSpecifiers(node: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): readonly string[] {
  const expr = unwrapValueExpression(node);
  const access = staticPropertyNames(expr, scopeNode, source, visited);
  if (access && access.names.includes('default')) return resolveModuleSpecifiers(access.object, scopeNode, source, visited);
  if (isCallExpression(expr) && expr.arguments[0]) {
    if (expr.expression.kind === SyntaxKind.ImportKeyword || isRequireFunctionExpr(expr.expression, scopeNode, source, visited)) {
      return resolvePossibleStrings(expr.arguments[0], scopeNode, source, visited).values;
    }
    return [];
  }
  if (!isIdentifier(expr)) return [];
  const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
  if (!binding) return [];
  if (binding.kind === 'import_default' || binding.kind === 'import_namespace') return [binding.specifier];
  if (binding.kind === 'param') {
    if ((binding.props !== undefined && !binding.props.includes('default')) || visited.has(binding.decl)) return [];
    return withVisited(visited, binding.decl, () => resolveThenModuleSpecifiers(binding.decl, source, visited));
  }
  if (binding.kind === 'var') {
    const specs: string[] = [];
    for (const c of reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props)) {
      if (c.kind !== 'expr' || visited.has(c.node) || (c.fromDestructuredInitializer && !binding.props?.includes('default'))) continue;
      specs.push(...withVisited(visited, c.node, () => resolveModuleSpecifiers(c.node, c.node, source, visited)));
    }
    return [...new Set(specs)];
  }
  return [];
}

function hostCliFromTypeNode(typeNode: Node, scopeNode: Node, source: SourceFile): HostCliName | null {
  let found: HostCliName | null = null;
  visit(typeNode, (node) => {
    if (found !== null || !isTypeQueryNode(node)) return;
    if (isIdentifier(node.exprName) && matchesModuleExport(node.exprName, scopeNode, source, new Set(), PI_RESOLVER_MATCHER)) {
      found = 'pi';
    } else if (
      isQualifiedName(node.exprName) && PI_RESOLVER_FUNCS.has(node.exprName.right.text) && isIdentifier(node.exprName.left)
      && resolveModuleSpecifiers(node.exprName.left, scopeNode, source, new Set()).some((s) => PI_EXECUTABLE_SPECIFIER.test(s))
    ) {
      found = 'pi';
    }
  });
  return found;
}

function resolveObjectPropertyHostCli(
  objectNode: Node,
  propNames: readonly string[],
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
): HostCliName | null {
  const expr = unwrapValueExpression(objectNode);
  if (isObjectLiteralExpression(expr)) {
    for (const init of objectLiteralPropertyValues(expr, propNames, scopeNode, source, visited)) {
      const resolved = resolveHostCliExpr(init, scopeNode, source, false, 'both', visited);
      if (resolved) return resolved;
    }
    return null;
  }
  if (isIdentifier(expr)) {
    const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
    if (!binding || (binding.kind !== 'var' && binding.kind !== 'param')) return null;
    const candidates = reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props);
    if (candidates.length > 0) {
      for (const c of candidates) {
        if (c.kind !== 'expr' || c.fromDestructuredInitializer || visited.has(c.node)) continue;
        const resolved = withVisited(visited, c.node, () => resolveObjectPropertyHostCli(c.node, propNames, c.node, source, visited));
        if (resolved) return resolved;
      }
      return null;
    }
    return binding.props === undefined && binding.decl.type ? hostCliFromTypeNode(binding.decl.type, binding.decl, source) : null;
  }
  return resolveHostCliExpr(objectNode, scopeNode, source, false, 'both', visited);
}

function resolveHostCliExpr(
  node: Node,
  scopeNode: Node,
  source: SourceFile,
  shellMode: boolean,
  shellDialect: ShellDialect,
  visited: Set<Node>,
): HostCliName | null {
  const expr = unwrapValueExpression(node);
  const checkText = (text: string) => (shellMode ? hostCliFromShellCommand(text, shellDialect) : hostCliFromExecutableText(text));
  if (isStringLiteralLikeNode(expr)) return checkText(expr.text);
  if (isTemplateExpression(expr)) {
    const resolved = resolvePossibleStrings(expr, scopeNode, source, visited);
    for (const value of resolved.values) { const cli = checkText(value); if (cli) return cli; }
    if (resolved.complete) return null;
    if (shellMode) return hostCliFromShellCommand(expr.head.text, shellDialect);
    const tail = expr.templateSpans.at(-1)?.literal.text ?? '';
    const sep = Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\'));
    return sep >= 0 ? hostCliFromExecutableText(tail.slice(sep + 1)) : null;
  }
  if (isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) {
      return resolveHostCliExpr(expr.left, scopeNode, source, shellMode, shellDialect, visited)
        ?? resolveHostCliExpr(expr.right, scopeNode, source, shellMode, shellDialect, visited);
    }
    if (op === SyntaxKind.PlusToken) {
      for (const value of resolvePossibleStrings(expr, scopeNode, source, visited).values) {
        const cli = checkText(value); if (cli) return cli;
      }
    }
    return null;
  }
  if (isConditionalExpression(expr)) {
    return resolveHostCliExpr(expr.whenTrue, scopeNode, source, shellMode, shellDialect, visited)
      ?? resolveHostCliExpr(expr.whenFalse, scopeNode, source, shellMode, shellDialect, visited);
  }
  if (isCallExpression(expr)) {
    if (matchesModuleExport(expr.expression, scopeNode, source, visited, PI_RESOLVER_MATCHER)) return 'pi';
    if (
      (matchesModuleExport(expr.expression, scopeNode, source, visited, BUN_WHICH_MATCHER)
        || matchesModuleExport(expr.expression, scopeNode, source, visited, PATH_LOOKUP_MATCHER))
      && expr.arguments[0]
    ) {
      return resolveHostCliExpr(expr.arguments[0], scopeNode, source, false, 'both', visited);
    }
    const callee = callName(unwrapExpression(expr.expression));
    if ((callee === 'join' || callee === 'path.join' || callee === 'resolve' || callee === 'path.resolve') && expr.arguments.length > 0) {
      return resolveHostCliExpr(expr.arguments[expr.arguments.length - 1]!, scopeNode, source, false, 'both', visited);
    }
    return null;
  }
  const access = staticPropertyNames(expr, scopeNode, source, visited);
  if (access) {
    const launchProps = access.names.filter((n) => LAUNCH_TARGET_PROPS.has(n));
    return launchProps.length > 0 ? resolveObjectPropertyHostCli(access.object, launchProps, scopeNode, source, visited) : null;
  }
  if (isIdentifier(expr)) {
    const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
    if (!binding || (binding.kind !== 'var' && binding.kind !== 'param')) return null;
    const candidates = reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props);
    if (candidates.length > 0) {
      for (const c of candidates) {
        if (c.kind === 'string') { const cli = checkText(c.value); if (cli) return cli; continue; }
        if (c.kind !== 'expr' || visited.has(c.node)) continue;
        const resolved = withVisited(visited, c.node, () => {
          if (c.fromDestructuredInitializer) {
            const launchProps = (binding.props ?? []).filter((p) => LAUNCH_TARGET_PROPS.has(p));
            return launchProps.length > 0 ? resolveObjectPropertyHostCli(c.node, launchProps, c.node, source, visited) : null;
          }
          return resolveHostCliExpr(c.node, c.node, source, shellMode, shellDialect, visited);
        });
        if (resolved) return resolved;
      }
      return null;
    }
    if (binding.props !== undefined && !binding.props.some((p) => LAUNCH_TARGET_PROPS.has(p))) return null;
    return binding.decl.type ? hostCliFromTypeNode(binding.decl.type, binding.decl, source) : null;
  }
  return null;
}

function resolveBunSpawnTarget(node: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): HostCliName | null {
  const expr = unwrapValueExpression(node);
  if (isArrayLiteralExpression(expr)) {
    return expr.elements[0] ? resolveHostCliExpr(expr.elements[0], scopeNode, source, false, 'both', visited) : null;
  }
  if (isObjectLiteralExpression(expr)) {
    for (const init of objectLiteralPropertyValues(expr, ['cmd'], scopeNode, source, visited)) {
      const resolved = resolveBunSpawnTarget(init, scopeNode, source, visited);
      if (resolved) return resolved;
    }
    return null;
  }
  if (isIdentifier(expr)) {
    const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
    if (!binding || (binding.kind !== 'var' && binding.kind !== 'param')) return null;
    for (const c of reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props)) {
      if (c.kind !== 'expr' || c.fromDestructuredInitializer || visited.has(c.node)) continue;
      const resolved = withVisited(visited, c.node, () => resolveBunSpawnTarget(c.node, c.node, source, visited));
      if (resolved) return resolved;
    }
  }
  return null;
}

interface ScopedArg { readonly node: Node; readonly scope: Node; }
interface ResolvedSpawnTarget { readonly kind: string; readonly boundArgs: readonly ScopedArg[]; }

function dedupeSpawnTargets(targets: readonly ResolvedSpawnTarget[]): ResolvedSpawnTarget[] {
  const seen = new Set<string>();
  return targets.filter((t) => {
    const key = `${t.kind}:${t.boundArgs.map((a) => `${a.node.pos}:${a.node.end}`).join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function spawnTargetsForProps(
  objectNode: Node,
  props: readonly string[],
  scopeNode: Node,
  source: SourceFile,
  visited: Set<Node>,
): ResolvedSpawnTarget[] {
  const found: ResolvedSpawnTarget[] = [];
  const bunProps = props.filter((p) => p === 'spawn' || p === 'spawnSync');
  if (bunProps.length > 0 && isUnshadowedGlobalBun(objectNode, scopeNode, source, visited)) {
    for (const prop of bunProps) found.push({ kind: `Bun.${prop}`, boundArgs: [] });
  }
  const cpProps = props.filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p));
  if (cpProps.length > 0 && resolveModuleSpecifiers(objectNode, scopeNode, source, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s))) {
    for (const prop of cpProps) found.push({ kind: prop, boundArgs: [] });
  }
  return found;
}

function resolveSpawnTargets(exprNode: Node, scopeNode: Node, source: SourceFile, visited: Set<Node>): ResolvedSpawnTarget[] {
  const expr = unwrapValueExpression(exprNode);
  if (isCallExpression(expr)) {
    if (expr.arguments[0] && matchesModuleExport(expr.expression, scopeNode, source, visited, PROMISIFY_MATCHER)) {
      return resolveSpawnTargets(expr.arguments[0], expr.arguments[0], source, visited);
    }
    const bindAccess = staticPropertyNames(unwrapValueExpression(expr.expression), scopeNode, source, visited);
    if (bindAccess && bindAccess.names.includes('bind') && !expr.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)) {
      const inner = resolveSpawnTargets(bindAccess.object, bindAccess.object, source, visited);
      if (expr.arguments.length <= 1) return inner;
      const appended: ScopedArg[] = expr.arguments.slice(1).map((arg) => ({ node: arg, scope: arg }));
      return dedupeSpawnTargets(inner.map((t) => ({ kind: t.kind, boundArgs: [...t.boundArgs, ...appended] })));
    }
    return [];
  }
  if (isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === SyntaxKind.QuestionQuestionToken || op === SyntaxKind.BarBarToken) {
      return dedupeSpawnTargets([...resolveSpawnTargets(expr.left, scopeNode, source, visited), ...resolveSpawnTargets(expr.right, scopeNode, source, visited)]);
    }
    return [];
  }
  if (isConditionalExpression(expr)) {
    return dedupeSpawnTargets([...resolveSpawnTargets(expr.whenTrue, scopeNode, source, visited), ...resolveSpawnTargets(expr.whenFalse, scopeNode, source, visited)]);
  }
  const access = staticPropertyNames(expr, scopeNode, source, visited);
  if (access) return dedupeSpawnTargets(spawnTargetsForProps(access.object, access.names, scopeNode, source, visited));
  if (!isIdentifier(expr)) return [];
  const binding = findLexicalBinding(scopeNode, expr.text, source, visited);
  if (binding === null) return CHILD_PROCESS_SPAWN_FUNCS.has(expr.text) ? [{ kind: expr.text, boundArgs: [] }] : [];
  if (binding.kind === 'import_named') {
    return CHILD_PROCESS_SPECIFIERS.has(binding.specifier) && CHILD_PROCESS_SPAWN_FUNCS.has(binding.importedName)
      ? [{ kind: binding.importedName, boundArgs: [] }] : [];
  }
  if (binding.kind === 'func') return binding.isAmbient && CHILD_PROCESS_SPAWN_FUNCS.has(expr.text) ? [{ kind: expr.text, boundArgs: [] }] : [];
  if (binding.kind === 'param') {
    const cpProps = (binding.props ?? []).filter((p) => CHILD_PROCESS_SPAWN_FUNCS.has(p));
    if (cpProps.length === 0 || visited.has(binding.decl)) return [];
    return withVisited(visited, binding.decl, () => (
      resolveThenModuleSpecifiers(binding.decl, source, visited).some((s) => CHILD_PROCESS_SPECIFIERS.has(s))
        ? cpProps.map((prop) => ({ kind: prop, boundArgs: [] })) : []
    ));
  }
  if (binding.kind === 'var') {
    if (binding.isAmbient && binding.props === undefined) {
      return CHILD_PROCESS_SPAWN_FUNCS.has(expr.text) ? [{ kind: expr.text, boundArgs: [] }] : [];
    }
    const found: ResolvedSpawnTarget[] = [];
    for (const c of reachingValues(binding.decl, expr.text, scopeNode, source, visited, binding.props)) {
      if (c.kind !== 'expr' || visited.has(c.node)) continue;
      found.push(...withVisited(visited, c.node, () => (
        c.fromDestructuredInitializer
          ? spawnTargetsForProps(c.node, binding.props ?? [], c.node, source, visited)
          : resolveSpawnTargets(c.node, c.node, source, visited)
      )));
    }
    return dedupeSpawnTargets(found);
  }
  return [];
}

function resolveShellDialect(optionsArg: ScopedArg | undefined, source: SourceFile, visited: Set<Node>): ShellDialect {
  if (!optionsArg) return 'both';
  const expr = unwrapValueExpression(optionsArg.node);
  if (isObjectLiteralExpression(expr)) {
    const props = objectLiteralPropertyValues(expr, ['shell'], optionsArg.scope, source, visited);
    if (props.length === 0 || expr.properties.some((p) => p.kind === SyntaxKind.SpreadAssignment)) return 'both';
    const dialects = new Set<ShellDialect>();
    for (const propNode of props) {
      const res = resolvePossibleStrings(unwrapValueExpression(propNode), optionsArg.scope, source, visited);
      if (!res.complete || res.values.length === 0) return 'both';
      for (const value of res.values) dialects.add(shellDialectFromPath(value));
    }
    return dialects.size === 1 ? [...dialects][0]! : 'both';
  }
  if (!isIdentifier(expr)) return 'both';
  const binding = findLexicalBinding(optionsArg.scope, expr.text, source, visited);
  if (!binding || (binding.kind !== 'var' && binding.kind !== 'param')) return 'both';
  const candidates = reachingValues(binding.decl, expr.text, optionsArg.scope, source, visited, binding.props);
  if (candidates.length === 0) return 'both';
  const dialects = new Set<ShellDialect>();
  for (const c of candidates) {
    if (c.kind !== 'expr' || c.fromDestructuredInitializer || visited.has(c.node)) return 'both';
    dialects.add(withVisited(visited, c.node, () => resolveShellDialect({ node: c.node, scope: c.node }, source, visited)));
  }
  return dialects.size === 1 ? [...dialects][0]! : 'both';
}

function checkHostCliDirectSpawns(
  repoRoot: string,
  files: Iterable<string>,
  sources: ReadonlyMap<string, SourceFile>,
  violations: StateBoundaryViolation[],
): void {
  for (const file of files) {
    if (HOST_CLI_LAUNCHER_OWNERS.has(file)) continue;
    const source = sources.get(file);
    if (!source) continue;
    visit(source, (node) => {
      if (!isCallExpression(node)) return;
      const targets = resolveSpawnTargets(node.expression, node, source, new Set<Node>());
      if (targets.length === 0) return;
      const callArgs: readonly ScopedArg[] = node.arguments.map((arg) => ({ node: arg, scope: node }));
      for (const target of targets) {
        const effectiveArgs = [...target.boundArgs, ...callArgs];
        const firstArg = effectiveArgs[0];
        if (!firstArg) continue;
        const cli = BUN_SPAWN_CALLS.has(target.kind)
          ? resolveBunSpawnTarget(firstArg.node, firstArg.scope, source, new Set<Node>())
          : resolveHostCliExpr(
            firstArg.node,
            firstArg.scope,
            source,
            target.kind === 'exec' || target.kind === 'execSync',
            target.kind === 'exec' || target.kind === 'execSync'
              ? resolveShellDialect(effectiveArgs[1], source, new Set<Node>())
              : 'both',
            new Set<Node>(),
          );
        if (!cli) continue;
        violations.push(nodeViolation(
          repoRoot,
          source,
          node,
          'HOST_CLI_DIRECT_SPAWN',
          `direct spawn of host CLI "${cli}" via ${target.kind} is forbidden outside owning launcher modules; use ${HOST_CLI_OWNERS[cli]} for ${cli}`,
        ));
        return;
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
