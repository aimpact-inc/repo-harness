import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { codeBoundariesError, codeBoundariesSkipped, describeCodeBoundaries, evaluateCodeBoundaries, pathMatchesPrefix, readCodeBoundariesConfig, resolveRelativeImportPath, type CodeBoundariesImportEdge, type CodeBoundariesProcessCall, type CodeBoundariesResult, type ImportReferenceKind, type RelativeImportResolverFs } from '../../core/ci/code-boundaries';
import {
  OPERATOR_WRITE_RUN_SOURCE,
  CANONICAL_SYMBOL_OWNERS,
  CAPABILITY_PROJECTION,
  CAPABILITY_SCRIPT,
  CAPABILITY_SOURCE,
  CLI_AUTHORITY_NAME,
  CORE_ROOTS,
  HOST_CLI_LAUNCHER_OWNERS,
  INTRA_LAYER_CYCLE_ALLOWANCES,
  INTRA_LAYER_ROOTS,
  REQUIRED_CAPABILITY_IMPORTS,
  RUNTIME_SDK_LOADS,
  SNAPSHOT_AUTHORITY_NAME,
  SNAPSHOT_FORBIDDEN_IMPORT,
  STATE_SNAPSHOT_ADAPTER,
  TIER_ROOTS,
  describeStateBoundaries,
  forbiddenCoreModule,
  isHostCliSourceFile,
  sortedStateBoundaryViolations,
  stateBoundariesError,
  stateBoundaryViolation,
  toStateBoundariesResult,
  type StateBoundariesResult,
  type StateBoundaryCheckResult,
  type StateBoundaryViolation,
  type TierCheckAuthority,
} from '../../core/ci/state-boundaries';
import { gitSpawnSync } from '../git/runner';
import { readWorkflowPolicyFile } from '../state/policy-file';
import { checkHostCliDirectSpawns } from './host-cli-spawn';
import { collectRuntimeUse } from './runtime-use';
import { astImportSpecifier, callNameFromAst, collectAstModuleReferences, declarationNamesFromAst, visitAst, type AstModuleReferences, type AstSourceFile } from './source-ast';
import { SourceSyntaxError, parseSourceAst } from './source-parser';

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']);
type PathInspection = 'missing' | 'symlink_ancestor' | 'symlink_leaf' | 'file' | 'directory' | 'other';

const firstErrorLine = (error: unknown): string => error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);
const normalizePosixRelative = (repoRoot: string, absolutePath: string): string => { const rel = relative(repoRoot, absolutePath); return sep === '\\' ? rel.replaceAll('\\', '/') : rel; };
const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const hasExcludedSegment = (path: string): boolean => path.split('/').some((seg) => IGNORED_DIRECTORY_NAMES.has(seg));

function inspectPathWithinRepo(repoRoot: string, repoRelativePath: string): PathInspection {
  if (repoRelativePath === '.') return 'directory';
  const segments = repoRelativePath.split('/').filter(Boolean);
  for (let i = 0, current = repoRoot; i < segments.length; i += 1) {
    current = resolve(current, segments[i]!);
    let stat;
    try { stat = lstatSync(current); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'; throw error; }
    const isLast = i === segments.length - 1;
    if (stat.isSymbolicLink()) return isLast ? 'symlink_leaf' : 'symlink_ancestor';
    if (!isLast) { if (!stat.isDirectory()) return 'missing'; continue; }
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
  }
  return 'missing';
}
function collectSourceFilesUnderRoot(repoRoot: string, relativeRoot: string, collected: Map<string, string>): void {
  if (hasExcludedSegment(relativeRoot)) return;
  const kind = inspectPathWithinRepo(repoRoot, relativeRoot);
  if (kind === 'file') { if (SOURCE_FILE_PATTERN.test(relativeRoot)) collected.set(relativeRoot, resolve(repoRoot, relativeRoot)); return; }
  if (kind !== 'directory') return;
  for (const stack = [relativeRoot === '.' ? repoRoot : resolve(repoRoot, relativeRoot)]; stack.length > 0; ) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const abs = resolve(current, entry.name);
      if (entry.isDirectory()) { if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) stack.push(abs); }
      else if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) collected.set(normalizePosixRelative(repoRoot, abs), abs);
    }
  }
}
function filterGitIgnoredFiles(repoRoot: string, files: readonly string[]): readonly string[] {
  if (files.length === 0) return files;
  const inside = gitSpawnSync(['-C', repoRoot, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (inside.error) throw new Error(`git rev-parse failed: ${inside.error.message}`);
  if (inside.status !== 0) { if (/not a git repository/i.test(inside.stderr ?? '')) return files; throw new Error(`git rev-parse exited ${inside.status}: ${(inside.stderr ?? '').trim()}`); }
  if (inside.stdout.trim() !== 'true') return files;
  const check = gitSpawnSync(['-C', repoRoot, 'check-ignore', '-z', '--stdin'], { input: `${files.join('\0')}\0`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (check.error) throw new Error(`git check-ignore failed: ${check.error.message}`);
  if (check.status === 1) return files;
  if (check.status !== 0) throw new Error(`git check-ignore exited ${check.status}: ${(check.stderr ?? '').trim()}`);
  const ignored = new Set(check.stdout.split('\0').filter(Boolean));
  return files.filter((entry) => !ignored.has(entry));
}
function createCheckoutResolverFs(repoRoot: string): RelativeImportResolverFs {
  const fileCache = new Map<string, boolean>(), textCache = new Map<string, string | null>();
  const isFile = (path: string): boolean => { let ok = fileCache.get(path); if (ok === undefined) fileCache.set(path, ok = inspectPathWithinRepo(repoRoot, path) === 'file'); return ok; };
  const readFile = (path: string): string | null => { let text = textCache.get(path); if (text === undefined) textCache.set(path, text = isFile(path) ? readFileSync(resolve(repoRoot, path), 'utf8') : null); return text; };
  return { isFile, readFile };
}

/** Run the declarative `CodeBoundaries` rule against a repository checkout. */
export function runCodeBoundariesCheck(input: { readonly cwd: string }): { readonly result: CodeBoundariesResult; readonly lines: readonly string[] } {
  const finish = (result: CodeBoundariesResult) => ({ result, lines: describeCodeBoundaries(result) }), repoRoot = resolve(input.cwd);
  try { if (!statSync(repoRoot).isDirectory()) return finish(codeBoundariesError(`repository path is not a directory: ${input.cwd}`, 'repository_unavailable')); }
  catch (error) { return finish(codeBoundariesError(`repository path is unavailable: ${input.cwd} (${firstErrorLine(error)})`, 'repository_unavailable')); }
  let policy;
  try { policy = readWorkflowPolicyFile(repoRoot); } catch (error) { const msg = firstErrorLine(error); return finish(codeBoundariesError(msg, msg.startsWith('invalid workflow policy JSON') ? 'policy_invalid' : 'policy_unreadable')); }
  const configRead = readCodeBoundariesConfig(policy);
  if (configRead.status === 'absent') return finish(codeBoundariesSkipped('no rules.CodeBoundaries configuration in .ai/harness/policy.json'));
  if (configRead.status === 'invalid') return finish(codeBoundariesError(configRead.message, configRead.code));
  const { config } = configRead;
  if (!config.enabled) return finish(codeBoundariesSkipped('rules.CodeBoundaries.enabled is false in .ai/harness/policy.json'));
  try {
    const scanRoots = new Set<string>([...config.pure_roots, ...config.forbid_imports.map((r) => r.from), ...config.no_intra_layer_cycles]), scannedFiles = new Map<string, string>();
    for (const root of scanRoots) collectSourceFilesUnderRoot(repoRoot, root, scannedFiles);
    const files = filterGitIgnoredFiles(repoRoot, [...scannedFiles.keys()].sort(compareStrings)), checkoutFs = createCheckoutResolverFs(repoRoot);
    const imports: CodeBoundariesImportEdge[] = [], processCalls: CodeBoundariesProcessCall[] = [];
    for (const file of files) {
      const pushImport = (specifier: string, kind: ImportReferenceKind, line: number, anchor?: string | null): void => {
        imports.push({ file, specifier, resolved_path: anchor === null ? null : resolveRelativeImportPath(anchor ?? file, specifier, checkoutFs, kind), line });
      };
      let source: AstSourceFile;
      try { source = parseSourceAst(file, readFileSync(scannedFiles.get(file)!, 'utf8')); }
      catch (error) { return finish(codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed')); }
      // The runtime analysis reads each load, because it knows the names that a scope shadows.
      const { loads, processSinks } = collectRuntimeUse(source);
      for (const { node, specifier, kind } of collectAstModuleReferences(source).resolved) if (node.kind !== 'CallExpression' && (kind === 'type-import' || node.kind !== 'ImportEqualsDeclaration')) pushImport(specifier, kind, node.line);
      for (const load of loads) pushImport(load.specifier, load.kind, load.line, load.anchor);
      if (config.pure_roots.some((root) => pathMatchesPrefix(file, root))) for (const { sink, line } of processSinks) processCalls.push({ file, sink, line });
    }
    const existingRetiredPaths = config.retired_paths.filter((p) => { const k = inspectPathWithinRepo(repoRoot, p); return k === 'file' || k === 'directory' || k === 'symlink_leaf' || k === 'other'; });
    return finish(evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths }));
  } catch (error) { return finish(codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed')); }
}

// ---------- Unified StateBoundaries Engine ----------

/** Cheap text test for a file that can start a host process. */
const HOST_PROCESS_TEXT = /child_process|\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|Bun)\b/;

function normalizePosixPathStr(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function relPathPosix(repoRoot: string, absolutePath: string): string {
  return normalizePosixPathStr(relative(repoRoot, absolutePath));
}

function resolvePosixLexical(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const parts = dirname(fromFile).split('/').filter((p) => p !== '' && p !== '.');
  for (const seg of specifier.replaceAll('\\', '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

function collectStateSourceFiles(
  repoRoot: string,
  relativeRoot: string,
  matches: (name: string) => boolean,
  violations: StateBoundaryViolation[],
): string[] {
  const absoluteRoot = resolve(repoRoot, relativeRoot);
  if (!existsSync(absoluteRoot)) {
    violations.push(stateBoundaryViolation('REQUIRED_PATH_MISSING', relativeRoot, `required architecture path is missing: ${relativeRoot}`));
    return [];
  }
  if (!lstatSync(absoluteRoot).isDirectory()) {
    violations.push(stateBoundaryViolation('REQUIRED_PATH_INVALID', relativeRoot, `required architecture path is not a directory: ${relativeRoot}`));
    return [];
  }
  const files: string[] = [];
  const stack = [absoluteRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absoluteEntry = resolve(current, entry.name);
      if (entry.isSymbolicLink()) {
        violations.push(stateBoundaryViolation(
          'SOURCE_SYMLINK_FORBIDDEN',
          relPathPosix(repoRoot, absoluteEntry),
          'source-boundary checks do not follow symbolic links',
        ));
      } else if (entry.isDirectory()) {
        stack.push(absoluteEntry);
      } else if (entry.isFile() && matches(entry.name)) {
        files.push(absoluteEntry);
      }
    }
  }
  return files.sort((left, right) => relPathPosix(repoRoot, left).localeCompare(relPathPosix(repoRoot, right)));
}

function checkGeneratedCapabilityProjection(repoRoot: string, violations: StateBoundaryViolation[]): void {
  const sourcePath = resolve(repoRoot, CAPABILITY_SOURCE);
  const projectionPath = resolve(repoRoot, CAPABILITY_PROJECTION);
  for (const [file, absolutePath] of [[CAPABILITY_SOURCE, sourcePath], [CAPABILITY_PROJECTION, projectionPath]] as const) {
    if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) {
      violations.push(stateBoundaryViolation('REQUIRED_PATH_MISSING', file, `required capability projection path is missing or not a file: ${file}`));
      return;
    }
  }
  const sourceHash = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
  const projection = readFileSync(projectionPath, 'utf8');
  const markers = [...projection.matchAll(/^\/\/ @generated-from (\S+) sha256:([0-9a-f]{64})$/gm)];
  if (markers.length !== 1) {
    violations.push(stateBoundaryViolation(
      'CAPABILITY_PROJECTION_MARKER',
      CAPABILITY_PROJECTION,
      `generated capability helper must contain exactly one @generated-from marker; found ${markers.length}`,
    ));
  } else {
    const [, markerSource, markerHash] = markers[0]!;
    if (markerSource !== CAPABILITY_SOURCE) {
      violations.push(stateBoundaryViolation(
        'CAPABILITY_PROJECTION_SOURCE',
        CAPABILITY_PROJECTION,
        `generated capability helper points to ${markerSource}; expected ${CAPABILITY_SOURCE}`,
      ));
    }
    if (markerHash !== sourceHash) {
      violations.push(stateBoundaryViolation(
        'CAPABILITY_PROJECTION_HASH',
        CAPABILITY_PROJECTION,
        `generated capability helper hash ${markerHash} does not match canonical source sha256:${sourceHash}`,
      ));
    }
  }
  if ((lstatSync(projectionPath).mode & 0o111) === 0) {
    violations.push(stateBoundaryViolation(
      'HELPER_PROJECTION_MODE',
      CAPABILITY_PROJECTION,
      'generated capability helper must be executable (mode 100755)',
    ));
  }
}

function checkCapabilityScript(source: AstSourceFile | undefined, violations: StateBoundaryViolation[]): void {
  if (!source) return;
  const imported = new Set<string>();
  for (const stmt of source.statements) {
    if (stmt.kind !== 'ImportDeclaration' || stmt.moduleSpecifier?.text !== '../src/core/capabilities/registry') continue;
    if (stmt.namespaceName) {
      for (const name of REQUIRED_CAPABILITY_IMPORTS) imported.add(name);
    } else if (stmt.namedImports) {
      for (const el of stmt.namedImports) imported.add(el.propertyName?.text ?? el.name.text);
    }
  }
  const missing = [...REQUIRED_CAPABILITY_IMPORTS].filter((name) => !imported.has(name)).sort();
  if (missing.length > 0) {
    violations.push(stateBoundaryViolation(
      'CAPABILITY_HELPER_NOT_CANONICAL',
      CAPABILITY_SCRIPT,
      `standalone helper source must import canonical registry operations from ${CAPABILITY_SOURCE}; missing ${missing.join(', ')}`,
    ));
  }
}

function checkStateSnapshotAdapter(source: AstSourceFile | undefined, violations: StateBoundaryViolation[]): void {
  if (!source) return;
  visitAst(source, (node) => {
    const specifier = astImportSpecifier(node);
    if (specifier && (forbiddenCoreModule(specifier) || SNAPSHOT_FORBIDDEN_IMPORT.test(specifier))) {
      violations.push(stateBoundaryViolation(
        'STATE_SNAPSHOT_AUTHORITY',
        STATE_SNAPSHOT_ADAPTER,
        `state-snapshot adapter cannot import parser, Git, lock, cache, or host-I/O authority: ${specifier}`,
        node.line,
        node.column,
      ));
    }
    if (node.kind === 'RegularExpressionLiteral') {
      violations.push(stateBoundaryViolation(
        'STATE_SNAPSHOT_AUTHORITY',
        STATE_SNAPSHOT_ADAPTER,
        'state-snapshot adapter cannot own regular-expression artifact parsing',
        node.line,
        node.column,
      ));
    }
    if (node.kind === 'CallExpression') {
      const name = callNameFromAst(node.expression);
      if (name && (['match', 'exec', 'test'].includes(name.split('.').at(-1) ?? '') || SNAPSHOT_AUTHORITY_NAME.test(name))) {
        violations.push(stateBoundaryViolation(
          'STATE_SNAPSHOT_AUTHORITY',
          STATE_SNAPSHOT_ADAPTER,
          `state-snapshot adapter cannot own parser, Git, lock, or cache behavior: ${name}`,
          node.line,
          node.column,
        ));
      }
    }
    if (node.kind === 'NewExpression' && callNameFromAst(node.expression) === 'RegExp') {
      violations.push(stateBoundaryViolation(
        'STATE_SNAPSHOT_AUTHORITY',
        STATE_SNAPSHOT_ADAPTER,
        'state-snapshot adapter cannot construct artifact parsers',
        node.line,
        node.column,
      ));
    }
    for (const name of declarationNamesFromAst(node)) {
      if (SNAPSHOT_AUTHORITY_NAME.test(name)) {
        violations.push(stateBoundaryViolation(
          'STATE_SNAPSHOT_AUTHORITY',
          STATE_SNAPSHOT_ADAPTER,
          `state-snapshot adapter cannot declare parser, Git, lock, or cache authority: ${name}`,
          node.line,
          node.column,
        ));
      }
    }
  });
}

function checkOperatorWriteAtomicity(
  writeRunSource: AstSourceFile | undefined,
  violations: StateBoundaryViolation[],
): void {
  if (writeRunSource) {
    let lockCalls = 0;
    visitAst(writeRunSource, (node) => {
      if (node.kind !== 'CallExpression' || callNameFromAst(node.expression) !== 'withAuditLock') return;
      lockCalls += 1;
      const callback = node.arguments[1];
      if (!callback) return;
      visitAst(callback, (inner) => {
        if (inner.kind === 'AwaitExpression' || inner.kind === 'YieldExpression') {
          violations.push(stateBoundaryViolation(
            'OPERATOR_WRITE_AWAIT_UNDER_LOCK',
            OPERATOR_WRITE_RUN_SOURCE,
            'withAuditLock critical section in write-run.ts must stay synchronous, so the request lookup and its record are one step',
            inner.line,
            inner.column,
          ));
        }
      });
    });
    if (lockCalls < 2) {
      violations.push(stateBoundaryViolation(
        'OPERATOR_WRITE_LOCK_MISSING',
        OPERATOR_WRITE_RUN_SOURCE,
        'runOperatorWrite must guard both intent admission and result recording through withAuditLock',
      ));
    }
  }
}

function checkCanonicalDeclarations(sources: Iterable<AstSourceFile>, violations: StateBoundaryViolation[]): void {
  const ownerCounts = new Map<string, number>();
  for (const source of sources) {
    const file = source.fileName;
    visitAst(source, (node) => {
      for (const name of declarationNamesFromAst(node)) {
        if (Object.hasOwn(CANONICAL_SYMBOL_OWNERS, name)) {
          const owner = CANONICAL_SYMBOL_OWNERS[name]!;
          if (file === owner) {
            ownerCounts.set(name, (ownerCounts.get(name) ?? 0) + 1);
          } else {
            violations.push(stateBoundaryViolation(
              'CANONICAL_SYMBOL_OWNER',
              file,
              `${name} may only be declared by ${owner}; found a competing declaration`,
              node.line,
              node.column,
            ));
          }
          continue;
        }
        if (file.startsWith('src/cli/') && CLI_AUTHORITY_NAME.test(name)) {
          violations.push(stateBoundaryViolation(
            'CLI_AUTHORITY_REDECLARATION',
            file,
            `CLI adapter declaration ${name} appears to reimplement workflow, capability, or artifact authority`,
            node.line,
            node.column,
          ));
        }
      }
    });
  }

  for (const [name, owner] of Object.entries(CANONICAL_SYMBOL_OWNERS)) {
    const count = ownerCounts.get(name) ?? 0;
    if (count !== 1) {
      violations.push(stateBoundaryViolation(
        'CANONICAL_SYMBOL_MISSING',
        owner,
        `${owner} must declare canonical symbol ${name} exactly once; found ${count}`,
      ));
    }
  }
}

/**
 * Checks all repository state-architecture, layer, canonical-symbol, helper-projection,
 * tier, and host-CLI boundaries without spawning a separate TypeScript compiler service.
 */
export async function checkStateBoundaries(
  repoInput: string,
  tierAuthority: TierCheckAuthority,
  intraLayerCycleAllowances: Readonly<Record<string, string>> = INTRA_LAYER_CYCLE_ALLOWANCES,
): Promise<StateBoundaryCheckResult> {
  const repoRoot = resolve(repoInput);
  const violations: StateBoundaryViolation[] = [];
  try {
    const configRead = readCodeBoundariesConfig(readWorkflowPolicyFile(repoRoot));
    if (configRead.status === 'absent') throw new Error('no rules.CodeBoundaries configuration in .ai/harness/policy.json');
    if (configRead.status === 'invalid') throw new Error(configRead.message);
    const boundaries = configRead.config;
    const coreFiles = CORE_ROOTS.flatMap((root) => collectStateSourceFiles(repoRoot, root, (name) => /\.tsx?$/.test(name), violations));
    const cliFiles = collectStateSourceFiles(repoRoot, 'src/cli', (name) => /\.tsx?$/.test(name), violations);
    const effectsFiles = collectStateSourceFiles(repoRoot, 'src/effects', (name) => /\.tsx?$/.test(name), violations);

    for (const file of [CAPABILITY_SCRIPT, STATE_SNAPSHOT_ADAPTER]) {
      const abs = resolve(repoRoot, file);
      if (!existsSync(abs) || !lstatSync(abs).isFile()) {
        violations.push(stateBoundaryViolation('REQUIRED_PATH_MISSING', file, `required architecture file is missing: ${file}`));
      }
    }
    for (const retiredPath of boundaries.retired_paths) {
      if (existsSync(resolve(repoRoot, retiredPath))) {
        violations.push(stateBoundaryViolation('RETIRED_ADAPTER_PATH', retiredPath, `retired path ${retiredPath} is forbidden`));
      }
    }

    const layerFileList = [...new Set([
      ...coreFiles,
      ...cliFiles,
      ...effectsFiles,
      resolve(repoRoot, CAPABILITY_SCRIPT),
    ].filter((abs) => existsSync(abs)))].map((abs) => relPathPosix(repoRoot, abs));
    const layerFileSet = new Set(layerFileList);

    const tierScanViolations: StateBoundaryViolation[] = [];
    const tierFileSet = new Set(
      TIER_ROOTS.flatMap((root) => collectStateSourceFiles(repoRoot, root, (name) => /\.tsx?$/.test(name), tierScanViolations))
        .map((abs) => relPathPosix(repoRoot, abs))
        .filter((file) => !file.endsWith('.d.ts') && !/\.test\.tsx?$/.test(file)),
    );
    violations.push(...tierScanViolations.filter((item) =>
      !INTRA_LAYER_ROOTS.some((root) => item.file === root || item.file.startsWith(`${root}/`))));

    // Symlinks under src/cli and src/effects are already reported by the layer scan above.
    const hostCliScanViolations: StateBoundaryViolation[] = [];
    const hostCliFiles = [
      ...collectStateSourceFiles(repoRoot, 'src/cli', isHostCliSourceFile, hostCliScanViolations),
      ...collectStateSourceFiles(repoRoot, 'src/effects', isHostCliSourceFile, hostCliScanViolations),
    ].map((abs) => relPathPosix(repoRoot, abs));

    const allFiles = [...new Set([...layerFileList, ...tierFileSet, ...hostCliFiles])].sort();
    // The tier read takes longer than the parse. It takes every candidate file, so that it can start first.
    const tierPromise = tierAuthority(repoRoot, [...tierFileSet].sort()).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const textByFile = new Map<string, string>();
    for (const file of allFiles) {
      const abs = resolve(repoRoot, file);
      if (existsSync(abs) && lstatSync(abs).isFile()) textByFile.set(file, readFileSync(abs, 'utf8'));
    }

    const coreSet = new Set(coreFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const effectsSet = new Set(effectsFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const cliSet = new Set(cliFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const astCache = new Map<string, AstSourceFile>();
    const refsByFile = new Map<string, AstModuleReferences>();
    for (const [file, text] of textByFile) {
      try {
        const source = parseSourceAst(file, text);
        astCache.set(file, source);
        refsByFile.set(file, collectAstModuleReferences(source));
      } catch (error) {
        if (!(error instanceof SourceSyntaxError)) throw error;
        violations.push(stateBoundaryViolation('TYPESCRIPT_SYNTAX_ERROR', file, `TypeScript AST parse failed: ${error.message}`, error.line, error.column));
      }
    }

    interface PendingTierEdge {
      readonly from: string;
      readonly to: string;
      readonly specifier: string;
      readonly line: number;
      readonly column: number;
    }
    const tierEdges: PendingTierEdge[] = [];
    for (const from of [...tierFileSet].sort()) {
      const refs = refsByFile.get(from);
      if (!refs) continue;
      for (const ref of refs.resolved) {
        if (!ref.specifier.startsWith('.')) continue;
        const base = (resolvePosixLexical(from, ref.specifier) ?? '').replace(/\.js$/, '');
        if (!base) continue;
        const to = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((c) => tierFileSet.has(c));
        if (to && to !== from) tierEdges.push({ from, to, specifier: ref.specifier, line: ref.node.line, column: ref.node.column });
      }
    }
    const tierEndpoints = [...new Set(tierEdges.flatMap((e) => [e.from, e.to]))].sort();

    // Evaluate shared CodeBoundaries invariants (layers, cycles, process sinks, retired paths).
    const dirEntriesCache = new Map<string, Set<string> | null>();
    const dirHasNonSymlinkFile = (repoRel: string): boolean => {
      if (textByFile.has(repoRel)) return true;
      const slash = repoRel.lastIndexOf('/');
      const dirRel = slash >= 0 ? repoRel.slice(0, slash) : '.';
      const base = slash >= 0 ? repoRel.slice(slash + 1) : repoRel;
      let entries = dirEntriesCache.get(dirRel);
      if (entries === undefined) {
        const dirKind = inspectPathWithinRepo(repoRoot, dirRel);
        if (dirKind !== 'directory') {
          entries = null;
        } else {
          entries = new Set<string>();
          for (const e of readdirSync(dirRel === '.' ? repoRoot : resolve(repoRoot, dirRel), { withFileTypes: true })) {
            if (!e.isSymbolicLink() && e.isFile()) entries.add(e.name);
          }
        }
        dirEntriesCache.set(dirRel, entries);
      }
      return entries !== null && entries.has(base);
    };
    const checkoutFs: RelativeImportResolverFs = {
      isFile: dirHasNonSymlinkFile,
      readFile: (path: string): string | null => {
        const cached = textByFile.get(path);
        if (cached !== undefined) return cached;
        return dirHasNonSymlinkFile(path) ? readFileSync(resolve(repoRoot, path), 'utf8') : null;
      },
    };
    const sharedEdges: CodeBoundariesImportEdge[] = [];
    const pureRootProcessCalls: CodeBoundariesProcessCall[] = [];
    for (const file of layerFileList) {
      const refs = refsByFile.get(file);
      if (!refs) continue;
      for (const ref of refs.resolved) {
        const resolvedPath = resolveRelativeImportPath(file, ref.specifier, checkoutFs, ref.kind)
          ?? (ref.specifier.startsWith('.') ? resolvePosixLexical(file, ref.specifier) : null);
        sharedEdges.push({ file, specifier: ref.specifier, resolved_path: resolvedPath, line: ref.node.line });
      }
      const source = coreSet.has(file) ? astCache.get(file) : undefined;
      if (source) for (const { sink, line } of collectRuntimeUse(source).processSinks) pureRootProcessCalls.push({ file, sink, line });
    }

    const cycleConfig = {
      ...boundaries,
      forbid_imports: [],
      retired_paths: [],
    };
    const evaluated = evaluateCodeBoundaries(cycleConfig, {
      files: layerFileList,
      imports: sharedEdges,
      process_calls: pureRootProcessCalls,
      existing_retired_paths: [],
    });

    const reportedCyclePairs = new Set<string>();
    const seenPureSinks = new Set<string>();
    for (const item of evaluated.violations) {
      if (item.code === 'INTRA_LAYER_CYCLE') {
        const match = /^intra-layer directory cycle ([^:]+):/.exec(item.reason);
        const pair = match?.[1] ?? '';
        if (pair) reportedCyclePairs.add(pair);
        if (pair && intraLayerCycleAllowances[pair]) continue;
        const firstLine = item.line ?? 1;
        violations.push(stateBoundaryViolation('INTRA_LAYER_CYCLE', item.file, item.reason, firstLine, 1));
      } else if (item.code === 'PURE_ROOT_FORBIDDEN_IMPORT' && !item.reason.includes('cannot import runtime I/O module')) {
        const line = item.line ?? 1;
        const k = `${item.file}\0${line}\0${item.reason}`;
        if (!seenPureSinks.has(k)) {
          seenPureSinks.add(k);
          violations.push(stateBoundaryViolation('CORE_PROCESS_EXECUTION', item.file, `pure core cannot execute host processes: ${item.reason}`, line, 1));
        }
      }
    }

    // Intra-layer allowance staleness check
    const knownLayerDirs = new Set<string>();
    for (const file of layerFileList) {
      for (const root of INTRA_LAYER_ROOTS) {
        const rest = file.startsWith(`${root}/`) ? file.slice(root.length + 1).split('/') : [];
        if (rest.length > 1) knownLayerDirs.add(`${root}/${rest[0]}`);
      }
    }
    for (const pair of Object.keys(intraLayerCycleAllowances).sort()) {
      if (reportedCyclePairs.has(pair) || !pair.split(' <-> ').every((dir) => knownLayerDirs.has(dir))) continue;
      violations.push(stateBoundaryViolation(
        'INTRA_LAYER_CYCLE_ALLOWANCE_STALE',
        pair.split(' <-> ')[0]!,
        `intra-layer cycle allowance ${pair} no longer matches a cycle; remove it`,
      ));
    }

    // Core, effects, and src/ -> scripts/ layer checks + dynamic load checks
    for (const file of coreSet) {
      const refs = refsByFile.get(file);
      if (!refs) continue;
      for (const ref of refs.resolved) {
        const target = ref.specifier.startsWith('.') ? (resolvePosixLexical(file, ref.specifier) ?? ref.specifier) : normalizePosixPathStr(ref.specifier);
        if (target === 'scripts' || target.startsWith('scripts/')) {
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.node.line, ref.node.column));
        }
        const forbidden = forbiddenCoreModule(ref.specifier);
        if (forbidden) {
          violations.push(stateBoundaryViolation(
            'CORE_FORBIDDEN_IMPORT',
            file,
            `pure core cannot import ${ref.specifier} (forbidden runtime authority: ${forbidden})`,
            ref.node.line,
            ref.node.column,
          ));
        }
        for (const rev of ['src/cli', 'src/effects']) {
          if (target === rev || target.startsWith(`${rev}/`)) {
            violations.push(stateBoundaryViolation(
              'CORE_REVERSE_IMPORT',
              file,
              `pure core cannot depend on adapter/effect layer ${rev}: ${ref.specifier}`,
              ref.node.line,
              ref.node.column,
            ));
          }
        }
      }
      for (const unres of refs.unresolvedLoads) {
        violations.push(stateBoundaryViolation(
          'CORE_DYNAMIC_IMPORT_UNRESOLVED',
          file,
          'pure core dynamic module loads must use a literal so the boundary can be verified',
          unres.line,
          unres.column,
        ));
      }
    }

    for (const file of effectsSet) {
      const refs = refsByFile.get(file);
      if (!refs) continue;
      const sourceText = textByFile.get(file) ?? '';
      const runtimeSdkLoad = RUNTIME_SDK_LOADS[file];
      for (const ref of refs.resolved) {
        const target = ref.specifier.startsWith('.') ? (resolvePosixLexical(file, ref.specifier) ?? ref.specifier) : normalizePosixPathStr(ref.specifier);
        if (target === 'scripts' || target.startsWith('scripts/')) {
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.node.line, ref.node.column));
        }
        if (target === 'src/cli' || target.startsWith('src/cli/')) {
          violations.push(stateBoundaryViolation('EFFECTS_REVERSE_IMPORT', file, `effect modules cannot depend on CLI adapters: ${ref.specifier}`, ref.node.line, ref.node.column));
        }
      }
      for (const unres of refs.unresolvedLoads) {
        if (runtimeSdkLoad !== undefined && sourceText.slice(unres.start, unres.end) === runtimeSdkLoad) continue;
        violations.push(stateBoundaryViolation(
          'EFFECTS_DYNAMIC_IMPORT_UNRESOLVED',
          file,
          'effect dynamic module loads must resolve to a literal or match the exact runtime SDK load so reverse CLI dependencies can be verified',
          unres.line,
          unres.column,
        ));
      }
    }

    for (const file of cliSet) {
      const refs = refsByFile.get(file);
      if (!refs) continue;
      for (const ref of refs.resolved) {
        const target = ref.specifier.startsWith('.') ? (resolvePosixLexical(file, ref.specifier) ?? ref.specifier) : normalizePosixPathStr(ref.specifier);
        if (target === 'scripts' || target.startsWith('scripts/')) {
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.node.line, ref.node.column));
        }
      }
    }

    // Host CLI direct spawns, canonical symbols, capability script, snapshot adapter, helper projection, boss atomicity
    const hostCandidates = hostCliFiles.filter((file) => HOST_PROCESS_TEXT.test(textByFile.get(file) ?? ''));
    // A command name can come from a file outside the checked roots.
    const sourceOf = (file: string): AstSourceFile | undefined => {
      const absolute = resolve(repoRoot, file);
      if (!astCache.has(file) && !textByFile.has(file) && existsSync(absolute) && lstatSync(absolute).isFile()) astCache.set(file, parseSourceAst(file, readFileSync(absolute, 'utf8')));
      return astCache.get(file);
    };
    checkHostCliDirectSpawns(repoRoot, hostCandidates, sourceOf, violations);

    const canonicalAsts = layerFileList
      .map((file) => astCache.get(file))
      .filter((ast): ast is AstSourceFile => ast !== undefined);
    checkCanonicalDeclarations(canonicalAsts, violations);
    checkCapabilityScript(astCache.get(CAPABILITY_SCRIPT), violations);
    checkStateSnapshotAdapter(astCache.get(STATE_SNAPSHOT_ADAPTER), violations);
    checkGeneratedCapabilityProjection(repoRoot, violations);
    checkOperatorWriteAtomicity(astCache.get(OPERATOR_WRITE_RUN_SOURCE), violations);

    // Core/plugin/composition tier check
    const tierResolved = await tierPromise;
    if (tierEndpoints.length > 0) {
      if (!tierResolved.ok) {
        const err = tierResolved.error;
        violations.push(stateBoundaryViolation(
          'HARNESS_TIER_AUTHORITY_UNAVAILABLE',
          '.archcontext/model/nodes',
          `core/plugin tiers need the ArchContext model: ${err instanceof Error ? err.message : String(err)}${existsSync(join(repoRoot, 'node_modules')) ? '' : '; node_modules is missing, run `bun install` first'}`,
        ));
      } else {
        const { tiers, owners, modelViolations } = tierResolved.value;
        violations.push(...modelViolations);
        const fileTier = new Map<string, { readonly tier: string; readonly contract: string | null; readonly nodeId: string; readonly capabilityId: string }>();
        for (const path of tierEndpoints) {
          const owner = owners.get(path)!;
          if (owner.kind === 'unowned') {
            violations.push(stateBoundaryViolation('HARNESS_TIER_OWNER_MISSING', path, 'no ArchContext node owns this file, so its core/plugin tier is unknown'));
          } else if (owner.kind === 'ambiguous' || owner.candidates.some((candidate) => tiers.has(candidate) && candidate !== owner.capabilityId)) {
            violations.push(stateBoundaryViolation('HARNESS_TIER_OWNER_AMBIGUOUS', path, `ambiguous ArchContext owner, so its core/plugin tier is unknown: ${owner.candidates.join(', ')}`));
          } else {
            const tier = tiers.get(owner.nodeId) ?? tiers.get(owner.capabilityId);
            if (tier) fileTier.set(path, { ...tier, nodeId: owner.nodeId, capabilityId: owner.capabilityId });
          }
        }
        for (const edge of tierEdges) {
          if (fileTier.get(edge.from)?.tier !== 'core') continue;
          const target = fileTier.get(edge.to);
          if (!target || target.tier === 'core') continue;
          const owner = target.nodeId === target.capabilityId ? target.capabilityId : `${target.nodeId} in ${target.capabilityId}`;
          violations.push(stateBoundaryViolation(
            target.tier === 'plugin' ? 'CORE_IMPORTS_PLUGIN' : 'CORE_IMPORTS_COMPOSITION',
            edge.from,
            target.tier === 'plugin'
              ? `core imports ${edge.to} (plugin ${owner}) through ${edge.specifier}; depend on the core ${target.contract} contract, or move or re-own the code`
              : `core imports the composition root ${edge.to} (${owner}) through ${edge.specifier}; only the composition root may import plugins`,
            edge.line,
            edge.column,
          ));
        }
      }
    }

    const sorted = sortedStateBoundaryViolations(violations);
    return { ok: sorted.length === 0, filesChecked: layerFileSet.size, violations: sorted };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const sorted = sortedStateBoundaryViolations([
      ...violations,
      stateBoundaryViolation('BOUNDARY_CHECKER_FAILURE', '(checker)', `state boundary analysis failed closed: ${message}`),
    ]);
    return { ok: false, filesChecked: 0, violations: sorted };
  }
}

/** Run the unified `StateBoundaries` rule check and format its report + summary lines. */
export async function runStateBoundariesCheck(input: {
  readonly cwd: string;
  readonly allowances?: Readonly<Record<string, string>>;
  readonly tierAuthority: TierCheckAuthority;
}): Promise<{ readonly result: StateBoundariesResult; readonly lines: readonly string[] }> {
  const finish = (result: StateBoundariesResult) => ({ result, lines: describeStateBoundaries(result) });
  const repoRoot = resolve(input.cwd);
  try {
    if (!statSync(repoRoot).isDirectory()) {
      return finish(stateBoundariesError(`repository path is not a directory: ${input.cwd}`, 'repository_unavailable'));
    }
  } catch (error) {
    return finish(stateBoundariesError(`repository path is unavailable: ${input.cwd} (${firstErrorLine(error)})`, 'repository_unavailable'));
  }
  const check = await checkStateBoundaries(repoRoot, input.tierAuthority, input.allowances ?? INTRA_LAYER_CYCLE_ALLOWANCES);
  return finish(toStateBoundariesResult(check));
}
