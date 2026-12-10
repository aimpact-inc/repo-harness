import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { codeBoundariesError, codeBoundariesSkipped, describeCodeBoundaries, evaluateCodeBoundaries, pathMatchesPrefix, readCodeBoundariesConfig, resolveRelativeImportPath, type CodeBoundariesImportEdge, type CodeBoundariesProcessCall, type CodeBoundariesResult, type ImportReferenceKind, type RelativeImportResolverFs } from '../../core/ci/code-boundaries';
import {
  BOSS_ADVISOR_ROUTE_SOURCE,
  BOSS_WRITE_RUN_SOURCE,
  CANONICAL_SYMBOL_OWNERS,
  CAPABILITY_PROJECTION,
  CAPABILITY_SCRIPT,
  CAPABILITY_SOURCE,
  CLI_AUTHORITY_NAME,
  CORE_ROOTS,
  HOST_CLI_LAUNCHER_OWNERS,
  INTRA_LAYER_CYCLE_ALLOWANCES,
  INTRA_LAYER_ROOTS,
  REPO_HARNESS_CODE_BOUNDARIES_CONFIG,
  REQUIRED_CAPABILITY_IMPORTS,
  RETIRED_ADAPTER_PATHS,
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
import {
  astImportSpecifier,
  callNameFromAst,
  collectAstModuleReferences,
  declarationNamesFromAst,
  parseSourceAst,
  tokenizeJs,
  visitAst,
  type AstSourceFile,
  type Token,
} from './source-ast';

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']);
const JSX_SYNTHETIC_RUNTIME_SPECIFIERS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']), VAR_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const BARE_PROCESS_EXECUTION_SINKS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', '$']);
const BUN_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['spawn', 'Bun.spawn'], ['spawnSync', 'Bun.spawnSync'], ['$', 'Bun.$']]);
const DENO_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['Command', 'Deno.Command']]);
const PROCESS_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['abort', 'process.abort'], ['chdir', 'process.chdir'], ['exit', 'process.exit'], ['kill', 'process.kill']]);
const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'global', 'self']);
const EXPR_PRECEDING_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default']);
const CONTINUATION_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=', '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>', '+', '-', '*', '/', '%', '**', 'in', 'instanceof', '?']);

type TranspilerLoader = 'ts' | 'tsx' | 'jsx';
// Bun runtime accepts `macro: false` to block macro execution during transformSync; bun-types 1.4.4 omits `| false`.
const makeTranspiler = (loader: TranspilerLoader) => new Bun.Transpiler({ loader, trimUnusedImports: false, deadCodeElimination: false, macro: false as unknown as Bun.TranspilerOptions['macro'] });
const TRANSPILERS: Record<TranspilerLoader, Bun.Transpiler> = { ts: makeTranspiler('ts'), tsx: makeTranspiler('tsx'), jsx: makeTranspiler('jsx') };

interface ScannedSourceImport { readonly specifier: string; readonly kind: ImportReferenceKind; readonly line: number; }
interface DetectedSink { readonly sink: string; readonly hintKey: string; readonly rank: number; readonly total: number; }
interface RuntimeImportCall { readonly specifier: string; readonly kind: ImportReferenceKind; readonly hintKey?: string; readonly rank?: number; readonly total?: number; readonly anchor?: string | null; }
type LexicalKind = 'local' | 'bun' | 'deno' | 'process' | 'global' | 'promise' | 'promise-all' | 'promise-resolve' | 'url-ctor' | 'url-anchor' | 'import-meta' | 'cjs-module' | 'module' | 'createRequire' | 'require' | 'bare-sink' | 'pending-bun' | 'pending-module' | 'tuple' | 'pending-tuple';
interface BindingEntry { readonly kind: LexicalKind; readonly tuple?: readonly ExprInfo[]; readonly anchor?: string | null; }
interface Scope { readonly bindings: Map<string, BindingEntry>; readonly everTracked: Map<string, BindingEntry>; readonly exportedNames?: Set<string>; readonly parent: Scope | null; readonly isVarScope: boolean; }
interface ExprInfo { readonly kind: LexicalKind; readonly sinkName?: string; readonly tokIdx: number; readonly hintKey: string; readonly recv: string; readonly chainedToken?: number; readonly fromDestructAssign?: boolean; readonly fromLocalAssign?: boolean; readonly tuple?: readonly ExprInfo[]; readonly anchor?: string | null; }
type PathInspection = 'missing' | 'symlink_ancestor' | 'symlink_leaf' | 'file' | 'directory' | 'other';

const LOCAL_BINDING: BindingEntry = { kind: 'local' };
const GLOBAL_BINDINGS: ReadonlyMap<string, LexicalKind> = new Map<string, LexicalKind>([
  ['Bun', 'bun'], ['Deno', 'deno'], ['process', 'process'], ['globalThis', 'global'], ['global', 'global'], ['self', 'global'], ['Promise', 'promise'], ['module', 'cjs-module'], ['require', 'require'],
  ...[...BARE_PROCESS_EXECUTION_SINKS].map((name): [string, LexicalKind] => [name, 'bare-sink']),
]);
const firstErrorLine = (error: unknown): string => error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);
const normalizePosixRelative = (repoRoot: string, absolutePath: string): string => { const rel = relative(repoRoot, absolutePath); return sep === '\\' ? rel.replaceAll('\\', '/') : rel; };
const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const hasExcludedSegment = (path: string): boolean => path.split('/').some((seg) => IGNORED_DIRECTORY_NAMES.has(seg));
const loaderForFile = (path: string): TranspilerLoader => path.endsWith('.tsx') ? 'tsx' : /\.(?:[cm]?ts)$/u.test(path) ? 'ts' : 'jsx';
const isMemberPunct = (tok: Token | undefined): boolean => tok?.kind === 'punct' && (tok.value === '.' || tok.value === '?.');
const makeScope = (parent: Scope | null, isVarScope = false): Scope => ({ bindings: new Map(), everTracked: new Map(), exportedNames: parent === null ? new Set() : undefined, parent, isVarScope });
const varTargetScope = (scope: Scope): Scope => { for (let c: Scope | null = scope; c !== null; c = c.parent) if (c.isVarScope) return c; return scope; };
const hasLocalBinding = (scope: Scope, name: string): boolean => { for (let c: Scope | null = scope; c !== null; c = c.parent) if (c.bindings.has(name)) return true; return false; };
const findOwnBinding = (scope: Scope, name: string): Scope | null => { for (let c: Scope | null = scope; c !== null; c = c.parent) { if (c.bindings.has(name)) return c; if (c.isVarScope) break; } return null; };
const lookupScope = (scope: Scope, name: string): BindingEntry => {
  let crossedFn = false;
  for (let c: Scope | null = scope; c !== null; c = c.parent) { const f = c.bindings.get(name); if (f !== undefined) return crossedFn ? (c.everTracked.get(name) ?? f) : f; if (c.isVarScope) crossedFn = true; }
  const g = GLOBAL_BINDINGS.get(name); return g !== undefined ? { kind: g } : LOCAL_BINDING;
};
const moduleNamespaceKind = (spec: string, pending = false): LexicalKind => spec === 'bun' ? (pending ? 'pending-bun' : 'bun') : spec === 'module' || spec === 'node:module' ? (pending ? 'pending-module' : 'module') : 'local';
const isTrackedLoader = (kind: LexicalKind): boolean => kind === 'module' || kind === 'cjs-module' || kind === 'createRequire' || kind === 'require' || kind === 'import-meta' || kind === 'pending-bun' || kind === 'pending-module' || kind === 'pending-tuple' || kind === 'tuple' || kind === 'url-anchor';
const isPreservedInBranch = (kind: LexicalKind): boolean => kind === 'module' || kind === 'cjs-module' || kind === 'createRequire' || kind === 'require' || kind === 'import-meta' || kind === 'pending-module' || kind === 'url-anchor';

function resolveStaticMember(ns: LexicalKind, prop: string): { readonly sink: string } | { readonly kind: LexicalKind; readonly sinkName?: string } {
  if (ns === 'bun') { if (prop === 'default') return { kind: 'bun' }; const s = BUN_SINK_MEMBERS.get(prop); return s ? { sink: s } : { kind: 'local' }; }
  if (ns === 'deno') { const s = DENO_SINK_MEMBERS.get(prop); return s ? { sink: s } : { kind: 'local' }; }
  if (ns === 'process') { const s = PROCESS_SINK_MEMBERS.get(prop); return s ? { sink: s } : { kind: 'local' }; }
  if (ns === 'global') return GLOBAL_OBJECT_NAMES.has(prop) ? { kind: 'global' } : prop === 'Bun' ? { kind: 'bun' } : prop === 'Deno' ? { kind: 'deno' } : prop === 'process' ? { kind: 'process' } : prop === 'Promise' ? { kind: 'promise' } : prop === 'URL' ? { kind: 'url-ctor' } : prop === 'require' ? { kind: 'require' } : BARE_PROCESS_EXECUTION_SINKS.has(prop) ? { kind: 'bare-sink', sinkName: prop } : { kind: 'local' };
  if (ns === 'promise') return prop === 'all' ? { kind: 'promise-all' } : prop === 'resolve' ? { kind: 'promise-resolve' } : { kind: 'local' };
  if (ns === 'import-meta') return prop === 'require' ? { kind: 'require' } : prop === 'url' ? { kind: 'url-anchor' } : { kind: 'local' };
  if (ns === 'cjs-module') return prop === 'require' ? { kind: 'require' } : { kind: 'local' };
  if (ns === 'module') return prop === 'createRequire' ? { kind: 'createRequire' } : prop === 'default' ? { kind: 'module' } : { kind: 'local' };
  return { kind: 'local' };
}
function resolveUrlAnchor(fromFile: string, rawUrl: string): string | null | undefined {
  const q = rawUrl.indexOf('?'), h = rawUrl.indexOf('#'), cut = q >= 0 && h >= 0 ? Math.min(q, h) : q >= 0 ? q : h, raw = cut >= 0 ? rawUrl.slice(0, cut) : rawUrl;
  if (raw.length === 0) return fromFile;
  if (raw.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw) || raw.includes('\\') || raw.includes('\0')) return undefined;
  const segments = fromFile.split('/').slice(0, -1); let lastPart = '';
  for (const part of raw.split('/')) {
    if (part === '') continue;
    let dec = part;
    if (part.includes('%')) { try { dec = decodeURIComponent(part); } catch { return undefined; } if (dec.includes('/') || dec.includes('\\') || dec.includes('\0')) return undefined; }
    lastPart = dec; if (dec === '' || dec === '.') continue;
    if (dec === '..') { if (segments.length === 0) return null; segments.pop(); } else segments.push(dec);
  }
  return raw.endsWith('/') || lastPart === '.' || lastPart === '..' ? (segments.length === 0 ? '' : `${segments.join('/')}/`) : segments.join('/');
}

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

function isCallSite(tokens: readonly Token[], idx: number): boolean {
  let j = idx + 1;
  while (j < tokens.length && tokens[j]!.kind === 'punct') {
    const v = tokens[j]!.value; if (v === '!' || v === '?.' || v === ')') { j += 1; continue; }
    if (v !== '<') break;
    for (let d = 1; ++j < tokens.length && d > 0; ) if (tokens[j]!.kind === 'punct') { if (tokens[j]!.value === '<') d += 1; else if (tokens[j]!.value === '>') d -= 1; }
  }
  const target = tokens[j], prev = tokens[idx - 1];
  if (target?.kind === 'template' || target?.kind === 'template_head') return true;
  if (target?.kind !== 'punct' || target.value !== '(' || (prev?.kind === 'ident' && prev.value === 'function') || (prev?.kind === 'punct' && prev.value === '*' && tokens[idx - 2]?.value === 'function')) return false;
  let k = j + 1; for (let d = 1; k < tokens.length && d > 0; k += 1) if (tokens[k]!.kind === 'punct') { if (tokens[k]!.value === '(') d += 1; else if (tokens[k]!.value === ')') d -= 1; }
  return !(tokens[k]?.kind === 'punct' && tokens[k]!.value === '{');
}
function isTypeofTypeAnnotation(tokens: readonly Token[], recvIdx: number): boolean {
  if (tokens[recvIdx - 1]?.kind !== 'ident' || tokens[recvIdx - 1]!.value !== 'typeof') return false;
  const before = tokens[recvIdx - 2]; if (!before || before.kind !== 'punct') return false;
  if (before.value === '<') return true; if (before.value !== ':') return false;
  for (let i = recvIdx - 3; i >= 0; i -= 1) { const t = tokens[i]!; if (t.kind === 'punct' && (t.value === ';' || t.value === '{' || t.value === '}')) return true; if (t.kind === 'punct' && t.value === '?') return false; }
  return true;
}
function isSimpleParamIdent(tokens: readonly Token[], idx: number): boolean {
  const prev = tokens[idx - 1]; if (!prev || prev.kind !== 'punct' || (prev.value !== '(' && prev.value !== ',' && prev.value !== '...')) return false;
  let openIdx = -1, closeIdx = -1;
  for (let i = idx - 1, d = 0; i >= 0; i -= 1) {
    const t = tokens[i]!; if (t.kind !== 'punct') continue;
    if (t.value === ')' || t.value === '}' || t.value === ']') d += 1; else if (t.value === '(') { if (d === 0) { openIdx = i; break; } d -= 1; } else if (t.value === '{' || t.value === '[') { if (d === 0) return false; d -= 1; }
  }
  if (openIdx < 0) return false;
  for (let i = openIdx + 1, d = 1; i < tokens.length; i += 1) if (tokens[i]!.kind === 'punct') { if (tokens[i]!.value === '(') d += 1; else if (tokens[i]!.value === ')' && --d === 0) { closeIdx = i; break; } }
  if (closeIdx < 0) return false;
  const before = tokens[openIdx - 1], after = tokens[closeIdx + 1];
  return (before?.kind === 'ident' && before.value === 'catch') || after?.value === '=>' || (after?.value === '{' && !(before?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(before.value)));
}
function isAllInlineTypeSpecifiers(tokens: readonly Token[], openBrace: number, closeBrace: number): boolean {
  let count = 0;
  for (let i = openBrace + 1; i < closeBrace; ) {
    if (tokens[i]?.value === ',') { i += 1; continue; }
    if (!(tokens[i]?.kind === 'ident' && tokens[i]!.value === 'type' && (tokens[i + 1]?.kind === 'ident' || tokens[i + 1]?.kind === 'string') && tokens[i + 1]!.value !== 'as')) return false;
    count += 1; i += 2; if (tokens[i]?.kind === 'ident' && tokens[i]!.value === 'as' && (tokens[i + 1]?.kind === 'ident' || tokens[i + 1]?.kind === 'string')) i += 2; if (tokens[i]?.value === ',') i += 1;
  }
  return count > 0;
}

function extractSourceImportsAndLineHints(tokens: readonly Token[]): { readonly imports: readonly ScannedSourceImport[]; readonly lineHints: ReadonlyMap<string, number[]> } {
  const imports: ScannedSourceImport[] = [], lineHints = new Map<string, number[]>(), skipIndices = new Set<number>();
  const pushHint = (key: string, lineNo: number): void => { const b = lineHints.get(key); if (b) b.push(lineNo); else lineHints.set(key, [lineNo]); };
  const recvIdxBefore = (r: number, allowOpt: boolean): number => {
    if (allowOpt && tokens[r]?.kind === 'punct' && tokens[r]!.value === '?.') r -= 1;
    while (tokens[r]?.kind === 'punct') {
      if (tokens[r]!.value === '!') { r -= 1; continue; }
      if (tokens[r]!.value !== ')') break;
      let open = r - 1; for (let d = 1; open >= 0 && d > 0; open -= 1) if (tokens[open]!.kind === 'punct') { if (tokens[open]!.value === ')') d += 1; else if (tokens[open]!.value === '(') d -= 1; }
      const beforeOpen = tokens[open];
      if (beforeOpen?.kind === 'ident' && !EXPR_PRECEDING_KEYWORDS.has(beforeOpen.value)) break;
      r -= 1;
    }
    return tokens[r]?.kind === 'ident' ? r : -1;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!, prev = tokens[i - 1], isMember = isMemberPunct(prev);
    if (tok.kind === 'ident' && tok.value === 'import' && !isMember) {
      const next = tokens[i + 1];
      if (next?.kind === 'string') imports.push({ specifier: next.value, kind: 'import-statement', line: tok.line });
      else if (next?.kind === 'punct' && next.value === '(') {
        let k = i + 2, opens = 0; while (tokens[k]?.kind === 'punct' && tokens[k]!.value === '(') { k += 1; opens += 1; }
        const arg = tokens[k]; let aIdx = k + 1; while (opens > 0 && tokens[aIdx]?.kind === 'punct' && tokens[aIdx]!.value === ')') { aIdx += 1; opens -= 1; }
        if (opens === 0 && (arg?.kind === 'string' || arg?.kind === 'template') && tokens[aIdx]?.kind === 'punct' && (tokens[aIdx]!.value === ')' || tokens[aIdx]!.value === ',')) imports.push({ specifier: arg.value, kind: 'dynamic-import', line: tok.line });
        else pushHint('call:id:import:dyn', tok.line);
      } else if (!(next?.kind === 'punct' && next.value === '.')) {
        const topType = next?.kind === 'ident' && next.value === 'type' && tokens[i + 2]?.value !== 'from' && tokens[i + 2]?.value !== ',' && tokens[i + 2]?.value !== '=';
        const eqIdx = topType ? i + 3 : i + 2;
        if (tokens[eqIdx - 1]?.kind === 'ident' && tokens[eqIdx]?.value === '=' && tokens[eqIdx + 1]?.kind === 'ident' && tokens[eqIdx + 1]!.value === 'require' && tokens[eqIdx + 2]?.value === '(' && (tokens[eqIdx + 3]?.kind === 'string' || tokens[eqIdx + 3]?.kind === 'template') && tokens[eqIdx + 4]?.value === ')') {
          if (topType) imports.push({ specifier: tokens[eqIdx + 3]!.value, kind: 'type-import', line: tok.line });
          for (let k = i + 1; k <= (topType ? eqIdx + 4 : eqIdx); k += 1) skipIndices.add(k);
        } else {
          let openBrace = -1, closeBrace = -1, hasDefaultOrNs = false;
          for (let j = i + 1, brace = 0; j < tokens.length; j += 1) {
            const cur = tokens[j]!; skipIndices.add(j);
            if (cur.kind === 'ident' && cur.value === 'from' && brace === 0 && tokens[j + 1]?.kind === 'string') {
              const spec = tokens[j + 1]!.value, isTypeOnly = topType || (!hasDefaultOrNs && openBrace >= 0 && closeBrace > openBrace && isAllInlineTypeSpecifiers(tokens, openBrace, closeBrace));
              imports.push({ specifier: spec, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
              if (!isTypeOnly && spec === 'bun') pushHint('imp:bun', tok.line);
              break;
            }
            if (cur.kind === 'punct' && cur.value === '{') { if (brace === 0) openBrace = j; brace += 1; }
            else if (cur.kind === 'punct' && cur.value === '}') { if (brace === 0) break; if (--brace === 0) closeBrace = j; }
            else if (cur.kind === 'ident' || (cur.kind === 'punct' && (cur.value === ',' || cur.value === '*')) || (brace > 0 && cur.kind === 'string')) {
              if (brace === 0 && ((cur.kind === 'ident' && !(topType && j === i + 1) && cur.value !== 'as') || cur.value === '*')) hasDefaultOrNs = true;
            } else break;
          }
        }
      }
    } else if (tok.kind === 'ident' && tok.value === 'export' && !isMember) {
      let j = i + 1; const topType = tokens[j]?.kind === 'ident' && tokens[j]!.value === 'type'; if (topType) j += 1;
      if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '*') {
        j += 1; if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'as' && (tokens[j + 1]?.kind === 'ident' || tokens[j + 1]?.kind === 'string')) j += 2;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          const spec = tokens[j + 1]!.value; imports.push({ specifier: spec, kind: topType ? 'type-import' : 'import-statement', line: tok.line });
          if (!topType && spec === 'bun') pushHint('imp:bun', tok.line);
        }
      } else if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '{') {
        const openBrace = j; let valid = true, closeBrace = -1;
        for (j += 1; j < tokens.length; j += 1) { const c = tokens[j]!; if (c.kind === 'punct' && c.value === '}') { closeBrace = j; j += 1; break; } if (!(c.kind === 'ident' || c.kind === 'string' || (c.kind === 'punct' && c.value === ','))) { valid = false; break; } }
        if (valid && tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          const spec = tokens[j + 1]!.value, isTypeOnly = topType || (closeBrace > openBrace && isAllInlineTypeSpecifiers(tokens, openBrace, closeBrace));
          imports.push({ specifier: spec, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
          if (!isTypeOnly && spec === 'bun') pushHint('imp:bun', tok.line);
        }
      }
    }
    if (skipIndices.has(i)) continue;
    const nextTok = tokens[i + 1];
    if (tok.kind === 'ident') {
      if (isMember) {
        const ri = recvIdxBefore(i - 2, false);
        if (ri >= 0 && !isTypeofTypeAnnotation(tokens, ri)) { const base = `mem:${tokens[ri]!.value}.${tok.value}`; if (isCallSite(tokens, i)) { pushHint(`call:${base}`, tok.line); if (base === 'mem:module.require') pushHint('call:id:require', tok.line); } pushHint(base, tok.line); }
      } else if (!(prev?.kind === 'punct' && prev.value === '#')) {
        if (isCallSite(tokens, i)) pushHint(`call:id:${tok.value}`, tok.line);
        if (!(prev?.kind === 'ident' && (prev.value === 'function' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'class'))
          && !(nextTok?.kind === 'punct' && (nextTok.value === ':' || nextTok.value === '=' || nextTok.value === '=>'))
          && !isTypeofTypeAnnotation(tokens, i) && !isSimpleParamIdent(tokens, i)) pushHint(`id:${tok.value}`, tok.line);
      }
    } else if (tok.kind === 'punct' && tok.value === '[') {
      const ri = recvIdxBefore(i - 1, true);
      if (ri >= 0 && !EXPR_PRECEDING_KEYWORDS.has(tokens[ri]!.value) && !isTypeofTypeAnnotation(tokens, ri)) {
        let close = i + 1; for (let d = 1; close < tokens.length && d > 0; close += 1) if (tokens[close]!.kind === 'punct') { if (tokens[close]!.value === '[') d += 1; else if (tokens[close]!.value === ']') d -= 1; }
        const end = close - 1, recv = tokens[ri]!.value;
        if (end === i + 2 && (tokens[i + 1]?.kind === 'string' || tokens[i + 1]?.kind === 'template')) { const base = `mem:${recv}.${tokens[i + 1]!.value}`; if (isCallSite(tokens, end)) { pushHint(`call:${base}`, tok.line); if (base === 'mem:module.require') pushHint('call:id:require', tok.line); } pushHint(base, tok.line); }
        else pushHint(`dyn:${recv}`, tok.line);
      }
    }
  }
  return { imports, lineHints };
}

/** Purely lexical + syntactic purity analyzer over clean ES JS from `Bun.Transpiler#transformSync` (zero flow state). */
function analyzeTranspiledJs(jsCode: string, collectProcessCalls: boolean, currentFile: string): { readonly runtimeImports: readonly RuntimeImportCall[]; readonly processCalls: readonly DetectedSink[] } {
  const tokens = tokenizeJs(jsCode, false);
  const staticImports: RuntimeImportCall[] = [], deferredBodies: Array<{ readonly scope: Scope; readonly start: number; readonly end: number }> = [];
  const runtimeCallByToken = new Map<number, { readonly specifier: string; readonly kind: ImportReferenceKind; readonly hintKey: string; readonly rankToken: number; readonly anchor?: string | null }>();
  const emittedSinks = new Map<string, { readonly sink: string; readonly hintKey: string; readonly rankToken: number; readonly orderTok: number }>();
  const allHintTokens = new Map<string, Set<number>>(), preParsedImports = new Map<number, number>();
  let pos = 0, limit = tokens.length, conditionalDepth = 0;
  const NONE: ExprInfo = { kind: 'local', tokIdx: -1, hintKey: '', recv: '' };
  const peek = (off = 0): Token | undefined => tokens[pos + off];
  const isPunct = (v: string, off = 0): boolean => peek(off)?.kind === 'punct' && peek(off)!.value === v;
  const isIdent = (v: string, off = 0): boolean => peek(off)?.kind === 'ident' && peek(off)!.value === v;
  const matchClose = (openVal: string, closeVal: string, start = pos): number => {
    for (let i = start, d = 0; i < limit; i += 1) { const t = tokens[i]!; if (t.kind === 'punct' && t.value === openVal) d += 1; else if (t.kind === 'punct' && t.value === closeVal && --d === 0) return i; }
    return limit;
  };
  const withBound = <T>(bound: number, fn: () => T): T => { const prev = limit; limit = bound; try { return fn(); } finally { limit = prev; } };
  const withConditional = <T>(fn: () => T): T => { conditionalDepth += 1; try { return fn(); } finally { conditionalDepth -= 1; } };
  const inDelimited = (open: string, close: string, fn: () => void): void => { const c = matchClose(open, close); pos += 1; withBound(c, fn); pos = Math.min(c + 1, limit); };
  const recordHint = (hintKey: string, tokIdx: number): void => { if (!hintKey || tokIdx < 0) return; let s = allHintTokens.get(hintKey); if (!s) allHintTokens.set(hintKey, s = new Set()); s.add(tokIdx); };
  const emitSink = (sink: string, hintKey: string, orderTok: number, rankToken = orderTok): void => {
    if (!collectProcessCalls) return;
    const key = `${orderTok}\0${sink}`;
    if (!emittedSinks.has(key)) emittedSinks.set(key, { sink, hintKey, rankToken, orderTok });
  };
  const checkEscape = (expr: ExprInfo, includePending = true): void => {
    if (expr.kind === 'bun' || (includePending && expr.kind === 'pending-bun')) emitSink('Bun', expr.hintKey, expr.tokIdx);
    else if (expr.kind === 'deno') emitSink('Deno', expr.hintKey, expr.tokIdx);
    else if ((expr.kind === 'tuple' || (includePending && expr.kind === 'pending-tuple')) && expr.tuple) for (const item of expr.tuple) checkEscape(item, includePending);
  };
  const checkExprEscape = (expr: ExprInfo, allowRuntime: boolean, allowPending: boolean): void => {
    if (!allowRuntime && !allowPending) checkEscape(expr, true);
    else if (!allowRuntime) checkEscape(expr, false);
    else if (!allowPending && (expr.kind === 'pending-bun' || expr.kind === 'pending-tuple')) checkEscape(expr, true);
  };
  const promoteAwaited = (expr: ExprInfo): ExprInfo => expr.kind === 'pending-bun' ? { ...expr, kind: 'bun' } : expr.kind === 'pending-module' ? { ...expr, kind: 'module' } : expr.kind === 'pending-tuple' && expr.tuple ? { ...expr, kind: 'tuple', tuple: expr.tuple.map(promoteAwaited) } : expr;
  const stripEscapedFromTuple = (items: readonly ExprInfo[], stripPending: boolean): readonly ExprInfo[] | undefined => {
    let any = false;
    const mapped = items.map((item): ExprInfo => item.kind === 'bun' || item.kind === 'deno' || (stripPending && item.kind === 'pending-bun') ? NONE
      : (item.kind === 'tuple' || (stripPending && item.kind === 'pending-tuple')) && item.tuple ? ((inner) => inner ? (any = true, { ...item, tuple: inner }) : NONE)(stripEscapedFromTuple(item.tuple, stripPending))
        : isTrackedLoader(item.kind) ? (any = true, item) : NONE);
    return any ? mapped : undefined;
  };
  const toBindingEntry = (expr: ExprInfo, allowPending = true): BindingEntry => {
    if (!isTrackedLoader(expr.kind) || (!allowPending && expr.kind === 'pending-bun')) return LOCAL_BINDING;
    if ((expr.kind === 'tuple' || (!allowPending && expr.kind === 'pending-tuple')) && expr.tuple) { const cleaned = stripEscapedFromTuple(expr.tuple, !allowPending); return cleaned ? { kind: expr.kind, tuple: cleaned } : LOCAL_BINDING; }
    return expr.tuple !== undefined || expr.anchor !== undefined ? { kind: expr.kind, tuple: expr.tuple, anchor: expr.anchor } : { kind: expr.kind };
  };
  const emitDynamicOrRest = (expr: ExprInfo, isRest: boolean, hintKey: string, orderTok: number, rankToken = orderTok): void => {
    if (expr.kind === 'bun') emitSink(isRest ? 'Bun' : 'Bun[...]', hintKey, orderTok, rankToken);
    else if (expr.kind === 'deno') emitSink(isRest ? 'Deno' : 'Deno[...]', hintKey, orderTok, rankToken);
    else if (expr.kind === 'process') emitSink('process[...]', hintKey, orderTok, rankToken);
    else if (expr.kind === 'tuple') checkEscape(expr, true);
  };
  const scanDelimitedExprs = (scope: Scope, open: string, close: string): void => inDelimited(open, close, () => { while (pos < limit) { const kb = pos; scanExpr(scope, false, false, false); if (pos === kb) pos += 1; } });
  const scanArgList = (scope: Scope, open: string, close: string): void => inDelimited(open, close, () => { while (pos < limit) { const b = pos; if (isPunct(',') || isPunct('...')) { pos += 1; continue; } scanExpr(scope, true, false, false); if (pos === b) pos += 1; } });
  const setScopeBinding = (target: Scope, name: string, entry: BindingEntry): void => { target.bindings.set(name, entry); if (entry.kind !== 'local') target.everTracked.set(name, entry); };
  const bindLocal = (scope: Scope, name: string, entry: BindingEntry, mode: 'decl' | 'var' | 'assign', canClear = false): void => {
    const stored: BindingEntry = isTrackedLoader(entry.kind) ? entry : LOCAL_BINDING;
    if (mode === 'assign') { if (stored.kind === 'local') return; for (let c: Scope | null = scope; c !== null; c = c.parent) if (c.bindings.has(name)) { setScopeBinding(c, name, stored); return; } return; }
    const target = mode === 'var' ? varTargetScope(scope) : scope;
    if (stored.kind !== 'local' || !target.bindings.has(name) || canClear) setScopeBinding(target, name, stored);
  };
  const addLocalBinding = (target: Scope, name: string, exportSet?: Set<string>): void => { if (!target.bindings.has(name)) target.bindings.set(name, LOCAL_BINDING); if (exportSet) exportSet.add(name); };
  const skipDeclInit = (i: number, end: number): number => {
    for (let d = 0; i < end; i += 1) { const t = tokens[i]!; if (t.kind === 'punct') { if (t.value === '(' || t.value === '[' || t.value === '{') d += 1; else if (t.value === ')' || t.value === ']' || t.value === '}') { if (d === 0) break; d -= 1; } else if (d === 0 && (t.value === ',' || t.value === ';')) break; } else if (t.kind === 'template_head') d += 1; else if (t.kind === 'template_tail' && d > 0) d -= 1; }
    return i;
  };
  const registerPatNames = (target: Scope, i: number, end: number, exportSet?: Set<string>): number => {
    if (i < end && tokens[i]!.value === '...') i += 1;
    const t = tokens[i]; if (!t || i >= end) return i;
    if (t.kind === 'ident') { addLocalBinding(target, t.value, exportSet); return i + 1; }
    if (t.kind !== 'punct' || (t.value !== '{' && t.value !== '[')) return i + 1;
    const isObj = t.value === '{', close = matchClose(t.value, isObj ? '}' : ']', i);
    for (let j = i + 1; j < close; ) {
      const b = j, cur = tokens[j]!;
      if (cur.value === ',') { j += 1; continue; }
      if (cur.value === '...') j = registerPatNames(target, j + 1, close, exportSet);
      else if (isObj) { j = cur.value === '[' ? Math.min(matchClose('[', ']', j) + 1, close) : j + 1; if (j < close && tokens[j]!.value === ':') j = registerPatNames(target, j + 1, close, exportSet); else if (cur.kind === 'ident') addLocalBinding(target, cur.value, exportSet); }
      else j = registerPatNames(target, j, close, exportSet);
      if (j < close && tokens[j]!.value === '=') j = skipDeclInit(j + 1, close); if (j < close && tokens[j]!.value === ',') j += 1; if (j === b) j += 1;
    }
    return Math.min(close + 1, end);
  };
  const registerDeclList = (target: Scope, from: number, end: number, exportSet?: Set<string>): number => {
    let j = from; while (j < end) { const b = j; j = registerPatNames(target, j, end, exportSet); if (j < end && tokens[j]!.value === '=') j = skipDeclInit(j + 1, end); if (j < end && tokens[j]!.value === ',') { j += 1; continue; } if (j === b) j += 1; break; }
    return j - 1;
  };
  const isEndOfExpr = (prevLine: number, stopAtComma: boolean): boolean => {
    const t = peek(); if (!t || pos >= limit || t.kind === 'template_middle' || t.kind === 'template_tail') return true;
    if (t.kind === 'punct' && (t.value === ';' || t.value === ')' || t.value === ']' || t.value === '}' || t.value === ':' || (stopAtComma && t.value === ','))) return true;
    if (t.line !== prevLine && !CONTINUATION_OPS.has(t.value) && !(t.kind === 'punct' && (t.value === '.' || t.value === '?.' || t.value === '[' || t.value === '(' || (!stopAtComma && t.value === ',')))) return true;
    return false;
  };
  const scanExpr = (scope: Scope, stopAtComma: boolean, allowRuntimePassThrough: boolean, allowPendingPassThrough = false): ExprInfo => {
    let first: ExprInfo = NONE, sawExpr = false, multi = false, sawShortCircuit = false;
    try {
      while (pos < limit) {
        const prevLine = tokens[pos - 1]?.line ?? 0;
        if (sawExpr && isEndOfExpr(prevLine, stopAtComma)) break;
        const b = pos, t = peek()!;
        if (sawExpr && (t.kind === 'punct' || t.kind === 'ident') && (CONTINUATION_OPS.has(t.value) || (!stopAtComma && t.value === ','))) {
          if (!first.fromDestructAssign) checkEscape(first, !(first.fromLocalAssign && t.value === ','));
          if (t.value === '=' || t.value === '&&=' || t.value === '||=' || t.value === '??=') {
            const target = first.recv && first.hintKey === `id:${first.recv}` ? first.recv : null, isCondAssign = t.value !== '=';
            const localOwner = target !== null && !isCondAssign ? findOwnBinding(scope, target) : null, canHoldPending = localOwner !== null && !localOwner.exportedNames?.has(target!);
            pos += 1;
            const rhs = isCondAssign ? withConditional(() => scanExpr(scope, true, false, false)) : scanExpr(scope, true, false, canHoldPending);
            if (target !== null) { const entry = toBindingEntry(rhs, canHoldPending); if (entry.kind !== 'local') bindLocal(scope, target, entry, 'assign'); else if (localOwner !== null && conditionalDepth === 0) localOwner.bindings.set(target, LOCAL_BINDING); }
            first = canHoldPending && (rhs.kind === 'pending-bun' || rhs.kind === 'pending-tuple') ? { ...rhs, fromLocalAssign: true } : rhs; multi = true; continue;
          }
          if (t.value === '?') {
            pos += 1; let thenRes: ExprInfo = NONE, elseRes: ExprInfo = NONE;
            withConditional(() => { thenRes = scanExpr(scope, false, false, false); if (isPunct(':')) { pos += 1; elseRes = scanExpr(scope, true, false, false); } });
            first = isPreservedInBranch(thenRes.kind) ? thenRes : isPreservedInBranch(elseRes.kind) ? elseRes : NONE; multi = true; continue;
          }
          const isShortCircuit = t.value === '&&' || t.value === '||' || t.value === '??', isComma = !stopAtComma && t.value === ',';
          pos += 1; if (isShortCircuit && !sawShortCircuit) { sawShortCircuit = true; conditionalDepth += 1; }
          const nextItem = scanExprItem(scope, isComma && allowRuntimePassThrough, isComma && allowPendingPassThrough);
          first = isShortCircuit ? (isPreservedInBranch(nextItem.kind) ? nextItem : isPreservedInBranch(first.kind) ? first : NONE) : nextItem; multi = true; continue;
        }
        if (sawExpr) break;
        first = scanExprItem(scope, allowRuntimePassThrough, allowPendingPassThrough); sawExpr = true; if (pos === b) pos += 1;
      }
    } finally { if (sawShortCircuit) conditionalDepth -= 1; }
    if (multi) {
      if (!first.fromDestructAssign && !first.fromLocalAssign) checkExprEscape(first, allowRuntimePassThrough, allowPendingPassThrough);
      else if (first.fromDestructAssign && !allowRuntimePassThrough) checkEscape(first, false);
      else if (first.fromLocalAssign && !allowPendingPassThrough) checkEscape(first, true);
    }
    return multi ? (first.kind === 'bare-sink' || isTrackedLoader(first.kind) || first.fromDestructAssign || first.fromLocalAssign ? first : NONE) : first;
  };

  const bindPattern = (scope: Scope, src: ExprInfo, mode: 'decl' | 'var' | 'assign', isDeclInit = false): void => {
    if (isPunct('...')) pos += 1;
    const tok = peek(); if (!tok || pos >= limit) return;
    if (tok.kind === 'ident') {
      if (mode === 'assign' && (isPunct('.', 1) || isPunct('[', 1))) { checkEscape(src, true); scanMemberChain(scope, false); if (pos < limit && isPunct('=')) { pos += 1; withConditional(() => scanExpr(scope, true, false, false)); } return; }
      pos += 1;
      const exported = (mode === 'var' ? varTargetScope(scope) : scope).exportedNames?.has(tok.value) === true;
      checkExprEscape(src, false, !exported);
      let entry: BindingEntry = toBindingEntry(src, !exported), hasInit = false;
      if (pos < limit && isPunct('=')) { hasInit = true; pos += 1; const d = isDeclInit ? scanExpr(scope, true, false, !exported) : withConditional(() => scanExpr(scope, true, false, !exported)); const de = toBindingEntry(d, !exported); if (de.kind !== 'local') entry = de; }
      bindLocal(scope, tok.value, entry, mode, hasInit && isDeclInit && conditionalDepth === 0); return;
    }
    if (!isPunct('{') && !isPunct('[')) return;
    const isObj = isPunct('{'), close = matchClose(isObj ? '{' : '[', isObj ? '}' : ']');
    let def: ExprInfo = NONE, afterDef = -1;
    if (close + 1 < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') { const saved = pos; pos = close + 2; def = isDeclInit ? scanExpr(scope, true, true, false) : withConditional(() => scanExpr(scope, true, true, false)); afterDef = pos; pos = saved; }
    if (!isObj) {
      const tupleSources: ExprInfo[] = []; for (const s of [src, def]) { if (s.kind === 'tuple' && s.tuple) tupleSources.push(s); else checkEscape(s, true); }
      let elemIdx = 0;
      inDelimited('[', ']', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct(',')) { elemIdx += 1; pos += 1; continue; }
          if (isPunct('...')) {
            const rem: ExprInfo[] = []; for (const ts of tupleSources) for (let j = elemIdx; j < ts.tuple!.length; j += 1) rem.push(ts.tuple![j]!);
            bindPattern(scope, rem.length > 0 ? { kind: 'tuple', tokIdx: tupleSources[0]!.tokIdx, hintKey: tupleSources[0]!.hintKey, recv: '', tuple: rem } : NONE, mode);
          } else {
            let elemSrc: ExprInfo = NONE;
            for (const ts of tupleSources) { const c = ts.tuple![elemIdx]; if (c && c.kind !== 'local') { if (elemSrc.kind === 'local') elemSrc = c; else checkEscape(c, true); } }
            bindPattern(scope, elemSrc, mode); elemIdx += 1;
          }
          if (isPunct(',')) pos += 1; if (pos === b) pos += 1;
        }
      });
      if (afterDef >= 0) pos = afterDef; return;
    }
    const sources = [src, def].filter((s) => s.kind !== 'local');
    inDelimited('{', '}', () => {
      while (pos < limit) {
        const b = pos;
        if (isPunct('...')) { const rt = pos; pos += 1; for (const s of sources) emitDynamicOrRest(s, true, s.hintKey, rt, s.tokIdx); bindPattern(scope, NONE, mode); }
        else {
          const propTok = pos; let propName: string | null = null;
          if (isPunct('[')) { const cb = matchClose('[', ']'); if (cb === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template')) propName = tokens[pos + 1]!.value; scanDelimitedExprs(scope, '[', ']'); if (propName === null) for (const s of sources) emitDynamicOrRest(s, false, s.hintKey, propTok, s.tokIdx); }
          else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') { propName = peek()!.value; pos += 1; }
          else { pos += 1; continue; }
          let childSrc: ExprInfo = NONE;
          if (propName !== null) for (const s of sources) {
            if (s.kind === 'tuple' && s.tuple) { if (/^(?:0|[1-9]\d*)$/u.test(propName)) { const item = s.tuple[Number(propName)]; if (item && item.kind !== 'local') { if (childSrc.kind === 'local') childSrc = item; else checkEscape(item, true); } } continue; }
            const m = resolveStaticMember(s.kind, propName);
            if ('sink' in m) emitSink(m.sink, s.hintKey, propTok, s.tokIdx);
            else if (m.kind !== 'local' && childSrc.kind === 'local') childSrc = { kind: m.kind, sinkName: m.sinkName, tokIdx: s.tokIdx, hintKey: s.hintKey, recv: propName, anchor: m.kind === 'url-anchor' ? currentFile : undefined };
          }
          if (isPunct(':')) { pos += 1; bindPattern(scope, childSrc, mode); }
          else if (propName !== null) {
            const exported = (mode === 'var' ? varTargetScope(scope) : scope).exportedNames?.has(propName) === true;
            checkExprEscape(childSrc, false, !exported);
            let entry: BindingEntry = toBindingEntry(childSrc, !exported);
            if (isPunct('=')) { pos += 1; const d = withConditional(() => scanExpr(scope, true, false, !exported)); const de = toBindingEntry(d, !exported); if (de.kind !== 'local') entry = de; }
            bindLocal(scope, propName, entry, mode);
          }
        }
        if (isPunct(',')) pos += 1; if (pos === b) pos += 1;
      }
    });
    if (afterDef >= 0) pos = afterDef;
  };
  const deferFunction = (parentScope: Scope, bindName?: string, singleParam?: string): void => {
    const fnScope = makeScope(parentScope, true);
    if (bindName) fnScope.bindings.set(bindName, LOCAL_BINDING);
    if (singleParam !== undefined) fnScope.bindings.set(singleParam, LOCAL_BINDING);
    else if (isPunct('(')) inDelimited('(', ')', () => {
      registerDeclList(fnScope, pos, limit);
      while (pos < limit) { const b = pos; bindPattern(fnScope, NONE, 'decl'); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; }
    });
    if (isPunct('=>')) pos += 1;
    if (isPunct('{')) { const c = matchClose('{', '}'); deferredBodies.push({ scope: fnScope, start: pos + 1, end: c }); pos = Math.min(c + 1, limit); }
    else withConditional(() => scanExpr(fnScope, true, false, false));
  };
  const skipMemberModifiers = (allowStatic: boolean): void => {
    while (pos < limit) {
      if (isPunct('*')) { pos += 1; continue; }
      const isMod = (allowStatic && isIdent('static')) || isIdent('async') || isIdent('get') || isIdent('set');
      if (!isMod || isPunct('(', 1) || isPunct('=', 1) || isPunct(';', 1) || isPunct('}', 1) || isPunct(':', 1) || isPunct(',', 1)) break;
      if (isIdent('async') && peek(1) !== undefined && peek(1)!.line !== peek()!.line) break;
      pos += 1;
    }
  };
  const parseClassBody = (parentScope: Scope): void => {
    if (isIdent('extends')) { pos += 1; scanExpr(parentScope, true, false, false); }
    if (!isPunct('{')) return;
    inDelimited('{', '}', () => {
      while (pos < limit) {
        const b = pos; if (isPunct(';')) { pos += 1; continue; }
        if (isIdent('static') && isPunct('{', 1)) { pos += 1; const sb = matchClose('{', '}'); deferredBodies.push({ scope: makeScope(parentScope, true), start: pos + 1, end: sb }); pos = Math.min(sb + 1, limit); continue; }
        skipMemberModifiers(true);
        if (isPunct('[')) scanDelimitedExprs(parentScope, '[', ']');
        else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number' || isPunct('#')) { if (isPunct('#')) pos += 1; if (pos < limit) pos += 1; }
        else { pos += 1; continue; }
        if (isPunct('(')) deferFunction(parentScope); else if (isPunct('=')) { pos += 1; withConditional(() => scanExpr(parentScope, true, false, false)); }
        if (pos === b) pos += 1;
      }
    });
  };
  const isArrowStart = (): boolean => {
    const off = isIdent('async') ? 1 : 0;
    if (peek(off)?.kind === 'ident' && isPunct('=>', off + 1)) return true;
    if (!isPunct('(', off)) return false;
    const close = matchClose('(', ')', pos + off); return close < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=>';
  };
  const parseTemplateRest = (scope: Scope): void => { while (pos < limit) { scanExpr(scope, false, false, false); if (peek()?.kind === 'template_middle') { pos += 1; continue; } if (peek()?.kind === 'template_tail') pos += 1; break; } };

  const scanPrimary = (scope: Scope): ExprInfo => {
    const tok = peek(); if (!tok || pos >= limit) return NONE;
    if (isArrowStart()) { if (isIdent('async')) pos += 1; if (peek()?.kind === 'ident' && isPunct('=>', 1)) { const p = peek()!.value; pos += 1; deferFunction(scope, undefined, p); return NONE; } deferFunction(scope); return NONE; }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) { if (isIdent('async')) pos += 1; pos += 1; if (isPunct('*')) pos += 1; const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined; deferFunction(scope, fnName); return NONE; }
    if (isIdent('class')) { pos += 1; const cs = makeScope(scope); if (peek()?.kind === 'ident' && !isIdent('extends')) { cs.bindings.set(peek()!.value, LOCAL_BINDING); pos += 1; } parseClassBody(cs); return NONE; }
    if (isIdent('new')) {
      if (isPunct('.', 1)) { pos += 3; return NONE; }
      pos += 1; const ctorTok = pos, ctor = scanMemberChain(scope, false); checkEscape(ctor, true);
      if (ctor.kind === 'bare-sink' && ctor.sinkName) emitSink(ctor.sinkName, ctor.hintKey, pos, ctor.tokIdx);
      const isGlobalUrl = (ctor.recv === 'URL' && ctor.hintKey === 'id:URL' && !hasLocalBinding(scope, 'URL')) || ctor.kind === 'url-ctor';
      let urlAnchor: string | null | undefined, hasAnchor = false;
      if (isPunct('(')) {
        if (isGlobalUrl) {
          let argIdx = 0, relSpec: string | null = null, baseExpr: ExprInfo = NONE;
          inDelimited('(', ')', () => {
            while (pos < limit) {
              const b = pos; if (isPunct(',')) { pos += 1; continue; }
              if (isPunct('...')) { pos += 1; argIdx = 9; scanExpr(scope, true, false, false); continue; }
              const firstTok = peek(), nextTok = peek(1);
              if (argIdx === 0 && (firstTok?.kind === 'string' || firstTok?.kind === 'template') && (nextTok === undefined || (nextTok.kind === 'punct' && nextTok.value === ','))) relSpec = firstTok.value;
              const res = scanExpr(scope, true, false, false);
              if (argIdx === 1) baseExpr = res;
              argIdx += 1; if (pos === b) pos += 1;
            }
          });
          if (relSpec !== null && baseExpr.kind === 'url-anchor') { urlAnchor = baseExpr.anchor === null ? null : baseExpr.anchor !== undefined ? resolveUrlAnchor(baseExpr.anchor, relSpec) : undefined; hasAnchor = urlAnchor !== undefined; }
        } else scanArgList(scope, '(', ')');
      }
      return hasAnchor ? { kind: 'url-anchor', tokIdx: ctorTok, hintKey: '', recv: '', anchor: urlAnchor } : NONE;
    }
    if (isIdent('typeof')) { pos += 1; scanExprItem(scope, true, true); return NONE; }
    if (isIdent('await')) { pos += 1; return promoteAwaited(scanExprItem(scope, true, true)); }
    if (isIdent('void') || isIdent('delete') || isIdent('yield')) { pos += 1; if (isPunct('*')) pos += 1; scanExprItem(scope, false, false); return NONE; }
    if (isPunct('(')) {
      let res: ExprInfo = NONE, sawComma = false;
      inDelimited('(', ')', () => {
        for (let i = pos, d = 0; i < limit; i += 1) { const t = tokens[i]!; if (t.value === '(' || t.value === '[' || t.value === '{') d += 1; else if (t.value === ')' || t.value === ']' || t.value === '}') d -= 1; else if (d === 0 && t.value === ',') { sawComma = true; break; } }
        res = scanExpr(scope, false, true, true);
      });
      if (sawComma) { checkEscape(res, true); return res.kind === 'bare-sink' || isPreservedInBranch(res.kind) ? { ...res, recv: '', fromDestructAssign: false, fromLocalAssign: false } : NONE; }
      return { ...res, recv: '' };
    }
    if (isPunct('[') || isPunct('{')) {
      const isObj = isPunct('{'), close = matchClose(isObj ? '{' : '[', isObj ? '}' : ']');
      if (close + 1 < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') {
        const patStart = pos; pos = close + 2; const rhs = scanExpr(scope, true, true, false), afterRhs = pos;
        pos = patStart; withBound(close + 1, () => bindPattern(scope, rhs, 'assign')); pos = afterRhs; return { ...rhs, fromDestructAssign: true };
      }
      if (!isObj) { scanArgList(scope, '[', ']'); return NONE; }
      inDelimited('{', '}', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct('...')) { pos += 1; scanExpr(scope, true, false, false); }
          else {
            skipMemberModifiers(false);
            if (isPunct('[')) scanDelimitedExprs(scope, '[', ']');
            else if (peek()?.kind === 'ident') {
              const idTok = pos, name = peek()!.value; pos += 1;
              if (!isPunct('(') && !isPunct(':')) { const hk = `id:${name}`; recordHint(hk, idTok); const entry = lookupScope(scope, name); checkEscape({ ...entry, tokIdx: idTok, hintKey: hk, recv: name }, true); }
            } else if (peek()?.kind === 'string' || peek()?.kind === 'number') pos += 1;
            else { pos += 1; continue; }
            if (isPunct('(')) deferFunction(scope); else if (isPunct(':')) { pos += 1; scanExpr(scope, true, false, false); }
          }
          if (isPunct(',')) pos += 1; if (pos === b) pos += 1;
        }
      });
      return NONE;
    }
    if (tok.kind === 'template_head') { pos += 1; parseTemplateRest(scope); return NONE; }
    if (isPunct('#') && peek(1)?.kind === 'ident') { pos += 2; return NONE; }
    if (tok.kind === 'ident') { const idTok = pos, hk = `id:${tok.value}`; pos += 1; recordHint(hk, idTok); const entry = lookupScope(scope, tok.value); return { ...entry, sinkName: entry.kind === 'bare-sink' ? tok.value : undefined, tokIdx: idTok, hintKey: hk, recv: tok.value }; }
    pos += 1; return NONE;
  };
  const scanMemberChain = (scope: Scope, allowCalls: boolean): ExprInfo => {
    const startToken = peek(); let current = scanPrimary(scope), isBareImport = startToken?.kind === 'ident' && startToken.value === 'import';
    while (pos < limit) {
      if ((isPunct('.') || isPunct('?.')) && isPunct('#', 1) && peek(2)?.kind === 'ident') { checkEscape(current, true); pos += 3; current = NONE; }
      else if ((isPunct('.') || isPunct('?.')) && peek(1)?.kind === 'ident') {
        const pt = pos + 1, prop = peek(1)!.value, hk = current.recv ? `mem:${current.recv}.${prop}` : current.hintKey, rk = current.recv ? pt : current.tokIdx;
        pos += 2; if (current.recv) recordHint(hk, pt);
        if (isBareImport && prop === 'meta') { current = { kind: 'import-meta', tokIdx: rk, hintKey: hk, recv: prop }; isBareImport = false; continue; }
        if (current.kind === 'url-anchor' && prop === 'href') { current = { ...current, recv: prop }; isBareImport = false; continue; }
        if (current.kind === 'pending-bun' || current.kind === 'pending-tuple' || current.kind === 'tuple') { checkEscape(current, true); current = NONE; isBareImport = false; continue; }
        const m = resolveStaticMember(current.kind, prop);
        if ('sink' in m) { emitSink(m.sink, hk, pt, rk); current = NONE; } else current = { kind: m.kind, sinkName: m.sinkName, tokIdx: rk, hintKey: hk, recv: prop, anchor: m.kind === 'url-anchor' ? currentFile : undefined };
      } else if (isPunct('[') || (isPunct('?.') && isPunct('[', 1))) {
        const isOptIdx = isPunct('?.'); if (isOptIdx) pos += 1;
        const bt = pos, close = matchClose('[', ']'), keyTok = close === pos + 2 ? tokens[pos + 1] : undefined;
        const lit = keyTok?.kind === 'string' || keyTok?.kind === 'template' ? keyTok.value : null;
        const idxNum = keyTok?.kind === 'number' && /^(?:0|[1-9]\d*)$/u.test(keyTok.value) ? Number(keyTok.value) : lit !== null && /^(?:0|[1-9]\d*)$/u.test(lit) ? Number(lit) : null;
        const hk = lit !== null ? (current.recv ? `mem:${current.recv}.${lit}` : current.hintKey) : (current.recv ? `dyn:${current.recv}` : current.hintKey), rk = current.recv ? bt : current.tokIdx;
        if (current.recv) recordHint(hk, bt);
        if (isOptIdx) withConditional(() => scanDelimitedExprs(scope, '[', ']')); else scanDelimitedExprs(scope, '[', ']');
        if (current.kind === 'tuple') { if (idxNum !== null && current.tuple) current = current.tuple[idxNum] ?? NONE; else { checkEscape(current, true); current = NONE; } }
        else if (current.kind === 'pending-bun' || current.kind === 'pending-tuple') { checkEscape(current, true); current = NONE; }
        else if (current.kind === 'url-anchor' && lit === 'href') current = { ...current, recv: '' };
        else if (lit !== null) { const m = resolveStaticMember(current.kind, lit); if ('sink' in m) { emitSink(m.sink, hk, bt, rk); current = NONE; } else current = { kind: m.kind, sinkName: m.sinkName, tokIdx: rk, hintKey: hk, recv: '', anchor: m.kind === 'url-anchor' ? currentFile : undefined }; }
        else { emitDynamicOrRest(current, false, hk, bt, rk); current = NONE; }
      } else if (allowCalls && (isPunct('(') || (isPunct('?.') && isPunct('(', 1)))) {
        const isOptCall = isPunct('?.'); if (isOptCall) pos += 1;
        const ct = pos, close = matchClose('(', ')'), arg = tokens[pos + 1], rt = current.chainedToken ?? ct, chk = current.hintKey ? `call:${current.hintKey}` : '';
        const argLit = (arg?.kind === 'string' || arg?.kind === 'template') && (pos + 2 === close || (tokens[pos + 2]?.kind === 'punct' && tokens[pos + 2]!.value === ',')) ? arg.value : null;
        if (current.chainedToken === undefined) recordHint(chk, ct);
        checkEscape(current, true);
        if (isBareImport && argLit !== null) runtimeCallByToken.set(ct, { specifier: argLit, kind: 'dynamic-import', hintKey: chk, rankToken: rt });
        if (current.kind === 'require' && argLit !== null) runtimeCallByToken.set(ct, { specifier: argLit, kind: 'require-call', hintKey: chk, rankToken: rt, anchor: current.anchor });
        if (current.kind === 'bare-sink' && current.sinkName) emitSink(current.sinkName, chk, ct, rt);
        const callKind = current.kind, loadedNs: LexicalKind = argLit !== null && (isBareImport || callKind === 'require') ? moduleNamespaceKind(argLit, isBareImport) : 'local';
        let nextExpr: ExprInfo = NONE;
        const scanCallArgs = (): void => {
          if (callKind === 'promise-all' && arg?.kind === 'punct' && arg.value === '[') {
            const arrClose = matchClose('[', ']', pos + 1);
            if (arrClose < close && (arrClose + 1 === close || (tokens[arrClose + 1]?.kind === 'punct' && tokens[arrClose + 1]!.value === ','))) {
              const elems: ExprInfo[] = []; let hasTracked = false, sawSpread = false;
              inDelimited('(', ')', () => {
                inDelimited('[', ']', () => { while (pos < limit) { const b = pos; if (isPunct(',')) { elems.push(NONE); pos += 1; continue; } if (isPunct('...')) { sawSpread = true; pos += 1; scanExpr(scope, true, false, false); } else { const el = scanExpr(scope, true, false, !sawSpread); if (!sawSpread) { elems.push(el); if (el.kind === 'pending-bun' || el.kind === 'pending-module' || el.kind === 'pending-tuple') hasTracked = true; } } if (isPunct(',')) pos += 1; if (pos === b) pos += 1; } });
                while (pos < limit) { const b = pos; if (isPunct(',') || isPunct('...')) { pos += 1; continue; } scanExpr(scope, true, false, false); if (pos === b) pos += 1; }
              });
              if (hasTracked) nextExpr = { kind: 'pending-tuple', tokIdx: ct, hintKey: chk || current.hintKey, recv: '', tuple: elems };
              return;
            }
          }
          if (callKind === 'promise-resolve' || callKind === 'createRequire') {
            let firstArg: ExprInfo = NONE, sawFirst = false;
            inDelimited('(', ')', () => { while (pos < limit) { const b = pos; if (isPunct(',')) { pos += 1; sawFirst = true; continue; } if (isPunct('...')) { pos += 1; sawFirst = true; scanExpr(scope, true, false, false); continue; } const res = scanExpr(scope, true, false, callKind === 'promise-resolve' && !sawFirst); if (!sawFirst) { firstArg = res; sawFirst = true; } if (pos === b) pos += 1; } });
            if (callKind === 'createRequire') nextExpr = { kind: 'require', tokIdx: ct, hintKey: current.hintKey, recv: '', chainedToken: rt, anchor: firstArg.kind === 'url-anchor' ? firstArg.anchor : undefined };
            else if (firstArg.kind === 'pending-bun' || firstArg.kind === 'pending-module' || firstArg.kind === 'pending-tuple') nextExpr = firstArg;
            return;
          }
          scanArgList(scope, '(', ')');
          if (loadedNs !== 'local') nextExpr = { kind: loadedNs, tokIdx: ct, hintKey: chk || current.hintKey, recv: '' };
        };
        if (isOptCall) withConditional(scanCallArgs); else scanCallArgs();
        current = nextExpr;
      } else if (allowCalls && (peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
        const ct = pos, rt = current.chainedToken ?? ct, isHead = peek()!.kind === 'template_head', chk = current.hintKey ? `call:${current.hintKey}` : '';
        if (current.chainedToken === undefined) recordHint(chk, ct);
        checkEscape(current, true);
        if (current.kind === 'bare-sink' && current.sinkName) emitSink(current.sinkName, chk, ct, rt);
        pos += 1; if (isHead) parseTemplateRest(scope); current = NONE;
      } else break;
      isBareImport = false;
    }
    return current;
  };
  const scanExprItem = (scope: Scope, allowRuntimePassThrough: boolean, allowPendingPassThrough: boolean): ExprInfo => {
    let sawUnary = false;
    while (pos < limit && peek()?.kind === 'punct' && (peek()!.value === '!' || peek()!.value === '~' || peek()!.value === '+' || peek()!.value === '-' || peek()!.value === '++' || peek()!.value === '--')) { sawUnary = true; pos += 1; }
    const res = scanMemberChain(scope, true);
    if (pos < limit && (isPunct('++') || isPunct('--'))) { sawUnary = true; pos += 1; }
    if (sawUnary) { checkEscape(res, true); return NONE; }
    if (res.fromDestructAssign) { if (!allowRuntimePassThrough) checkEscape(res, false); if (!allowPendingPassThrough && (res.kind === 'pending-bun' || res.kind === 'pending-tuple')) checkEscape(res, true); return res; }
    if (res.fromLocalAssign) { if (!allowPendingPassThrough) checkEscape(res, true); return res; }
    checkExprEscape(res, allowRuntimePassThrough, allowPendingPassThrough); return res;
  };
  const parseImportStatement = (scope: Scope): void => {
    const impTok = pos; pos += 1;
    const finishImport = (): void => { if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; pos = Math.min(matchClose('{', '}') + 1, limit); } if (isPunct(';')) pos += 1; };
    if (peek()?.kind === 'string') { staticImports.push({ specifier: peek()!.value, kind: 'import-statement' }); pos += 1; finishImport(); return; }
    let defaultLocal: string | null = null, nsLocal: string | null = null;
    const named: Array<{ imported: string; local: string; tokIdx: number }> = [];
    while (pos < limit && !isPunct(';')) {
      if (isIdent('from') && peek(1)?.kind === 'string') {
        const spec = peek(1)!.value; pos += 2; staticImports.push({ specifier: spec, kind: 'import-statement' });
        if (spec === 'bun') recordHint('imp:bun', impTok);
        const nsKind: LexicalKind = spec === 'bun' ? 'bun' : spec === 'module' || spec === 'node:module' ? 'module' : 'local';
        if (defaultLocal) setScopeBinding(scope, defaultLocal, { kind: nsKind });
        if (nsLocal) setScopeBinding(scope, nsLocal, { kind: nsKind });
        for (const item of named) {
          if (spec === 'bun') { if (item.imported === 'default') setScopeBinding(scope, item.local, { kind: 'bun' }); else { const s = BUN_SINK_MEMBERS.get(item.imported); if (s) emitSink(s, 'imp:bun', item.tokIdx, impTok); setScopeBinding(scope, item.local, LOCAL_BINDING); } }
          else if (nsKind === 'module') setScopeBinding(scope, item.local, { kind: item.imported === 'createRequire' ? 'createRequire' : item.imported === 'default' ? 'module' : 'local' });
          else setScopeBinding(scope, item.local, LOCAL_BINDING);
        }
        finishImport(); return;
      }
      if (isPunct('*') && isIdent('as', 1) && peek(2)?.kind === 'ident') { nsLocal = peek(2)!.value; pos += 3; }
      else if (isPunct('{')) {
        for (pos += 1; pos < limit && !isPunct('}'); ) { const imp = peek(), it = pos; if (imp?.kind === 'ident' || imp?.kind === 'string') { pos += 1; named.push({ imported: imp.value, local: isIdent('as') && peek(1)?.kind === 'ident' ? (pos += 2, tokens[pos - 1]!.value) : imp.value, tokIdx: it }); } else pos += 1; if (isPunct(',')) pos += 1; }
        if (isPunct('}')) pos += 1;
      } else if (peek()?.kind === 'ident' && defaultLocal === null) { defaultLocal = peek()!.value; pos += 1; }
      else pos += 1;
    }
    if (isPunct(';')) pos += 1;
  };
  const hoistDecls = (scope: Scope, start: number, end: number, hoistVarDeep: boolean): void => {
    const isDeclStart = (kwIdx: number, allowAsync: boolean): boolean => {
      let head = kwIdx;
      if (allowAsync && head > start && tokens[head - 1]?.kind === 'ident' && tokens[head - 1]!.value === 'async' && tokens[head - 1]!.line === tokens[kwIdx]!.line) head -= 1;
      if (head > start + 1 && tokens[head - 1]?.value === 'default' && tokens[head - 2]?.value === 'export') head -= 2; else if (head > start && tokens[head - 1]?.value === 'export') head -= 1;
      const prev = head > start ? tokens[head - 1] : undefined;
      if (prev === undefined || (prev.kind === 'punct' && (prev.value === ';' || prev.value === '}'))) return true;
      return prev.line !== tokens[head]!.line && !(prev.kind === 'punct' && (prev.value === '=' || prev.value === '(' || prev.value === '[' || prev.value === ',' || prev.value === ':' || CONTINUATION_OPS.has(prev.value))) && !(prev.kind === 'ident' && EXPR_PRECEDING_KEYWORDS.has(prev.value));
    };
    for (let scan = start; scan < end; scan += 1) {
      const t = tokens[scan]!;
      if (t.kind === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) scan = matchClose(t.value, t.value === '{' ? '}' : t.value === '(' ? ')' : ']', scan);
      else if (scope.parent === null && t.kind === 'ident' && t.value === 'import' && !isMemberPunct(tokens[scan - 1]) && tokens[scan + 1]?.value !== '(' && tokens[scan + 1]?.value !== '.') { pos = scan; parseImportStatement(scope); preParsedImports.set(scan, pos); scan = Math.max(scan, pos - 1); }
      else if (scope.parent === null && t.kind === 'ident' && t.value === 'export' && !isMemberPunct(tokens[scan - 1]) && tokens[scan + 1]?.value === '{') {
        const close = matchClose('{', '}', scan + 1);
        if (!(tokens[close + 1]?.kind === 'ident' && tokens[close + 1]!.value === 'from')) {
          for (let j = scan + 2; j < close; ) { const c = tokens[j]!; if (c.kind === 'ident') { scope.exportedNames!.add(c.value); j += 1; if (tokens[j]?.value === 'as') j += 2; } else j += 1; if (tokens[j]?.value === ',') j += 1; }
        }
        scan = close;
      }
      else if (t.kind === 'ident' && t.value === 'function' && isDeclStart(scan, true)) { const nIdx = tokens[scan + 1]?.value === '*' ? scan + 2 : scan + 1; if (tokens[nIdx]?.kind === 'ident') addLocalBinding(scope, tokens[nIdx]!.value); }
      else if (t.kind === 'ident' && t.value === 'class' && isDeclStart(scan, false) && tokens[scan + 1]?.kind === 'ident' && tokens[scan + 1]!.value !== 'extends') addLocalBinding(scope, tokens[scan + 1]!.value);
      else if (t.kind === 'ident' && (t.value === 'const' || t.value === 'let') && isDeclStart(scan, false)) {
        const expSet = scope.parent === null && tokens[scan - 1]?.kind === 'ident' && tokens[scan - 1]!.value === 'export' ? scope.exportedNames : undefined;
        scan = registerDeclList(scope, scan + 1, end, expSet);
      }
    }
    if (!hoistVarDeep) return;
    for (let i = start; i < end; i += 1) {
      const t = tokens[i]!, prev = tokens[i - 1];
      if (t.kind === 'ident' && t.value === 'function' && !isMemberPunct(prev) && tokens[i + 1]?.value !== ':') { let j = i + 1; if (tokens[j]?.value === '*') j += 1; if (tokens[j]?.kind === 'ident') j += 1; if (tokens[j]?.value === '(') j = matchClose('(', ')', j) + 1; if (tokens[j]?.value === '{') i = matchClose('{', '}', j); }
      else if (t.kind === 'ident' && t.value === 'class' && !isMemberPunct(prev) && tokens[i + 1]?.value !== ':' && tokens[i + 1]?.value !== '(') { let j = i + 1; while (j < end && tokens[j]!.value !== '{') j += 1; if (j < end) i = matchClose('{', '}', j); }
      else if (t.kind === 'punct' && t.value === '=>' && tokens[i + 1]?.value === '{') i = matchClose('{', '}', i + 1);
      else if (t.kind === 'punct' && t.value === '(' && (prev?.kind === 'ident' ? !VAR_HEADER_KEYWORDS.has(prev.value) : prev?.value === ']')) { const c = matchClose('(', ')', i); if (tokens[c + 1]?.value === '{' && tokens[c + 1]!.line === tokens[c]?.line) i = matchClose('{', '}', c + 1); }
      else if (t.kind === 'ident' && t.value === 'var' && !isMemberPunct(prev) && tokens[i + 1]?.value !== ':' && tokens[i + 1]?.value !== '(') {
        const expSet = scope.parent === null && prev?.kind === 'ident' && prev.value === 'export' ? scope.exportedNames : undefined;
        i = registerDeclList(scope, i + 1, end, expSet);
      }
    }
  };
  const parseOneStatement = (scope: Scope): void => {
    if (isPunct(';')) { pos += 1; return; }
    const preEnd = preParsedImports.get(pos); if (preEnd !== undefined) { pos = preEnd; return; }
    if (isIdent('import') && !isPunct('(', 1) && !isPunct('.', 1)) { parseImportStatement(scope); return; }
    if (isIdent('export')) {
      const expTok = pos; pos += 1;
      if (isIdent('default')) { pos += 1; if ((isIdent('async') && isIdent('function', 1)) || isIdent('function') || isIdent('class')) return; scanExpr(scope, false, false, false); }
      else if (isPunct('*')) { pos += 1; if (isIdent('as') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) pos += 2; if (isIdent('from') && peek(1)?.kind === 'string') { const spec = peek(1)!.value; pos += 2; staticImports.push({ specifier: spec, kind: 'import-statement' }); if (spec === 'bun') { recordHint('imp:bun', expTok); emitSink('Bun', 'imp:bun', expTok); } } }
      else if (isPunct('{')) {
        const close = matchClose('{', '}'), exported: Array<{ name: string; tokIdx: number }> = [];
        for (let j = pos + 1; j < close; ) { const cur = tokens[j]!; if (cur.kind === 'ident' || cur.kind === 'string') { exported.push({ name: cur.value, tokIdx: j }); j += 1; if (tokens[j]?.value === 'as') j += 2; } else j += 1; if (tokens[j]?.value === ',') j += 1; }
        pos = Math.min(close + 1, limit);
        if (isIdent('from') && peek(1)?.kind === 'string') { const spec = peek(1)!.value; pos += 2; staticImports.push({ specifier: spec, kind: 'import-statement' }); if (spec === 'bun') { recordHint('imp:bun', expTok); for (const item of exported) if (item.name === 'default') emitSink('Bun', 'imp:bun', item.tokIdx, expTok); else { const s = BUN_SINK_MEMBERS.get(item.name); if (s) emitSink(s, 'imp:bun', item.tokIdx, expTok); } } }
        else for (const item of exported) { const b = lookupScope(scope, item.name); if (b.kind === 'bun' || b.kind === 'deno' || b.kind === 'pending-bun' || b.kind === 'pending-tuple' || b.kind === 'tuple') { const hk = `id:${item.name}`; recordHint(hk, item.tokIdx); checkEscape({ ...b, tokIdx: item.tokIdx, hintKey: hk, recv: item.name }, true); } }
      }
      return;
    }
    if (isIdent('const') || isIdent('let') || isIdent('var')) { const mode = isIdent('var') ? 'var' : 'decl'; pos += 1; while (pos < limit && !isPunct(';')) { const b = pos; bindPattern(scope, NONE, mode, true); if (pos === b) pos += 1; if (isPunct(',')) pos += 1; else break; } if (isPunct(';')) pos += 1; return; }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) { if (isIdent('async')) pos += 1; pos += 1; if (isPunct('*')) pos += 1; const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined; if (fnName) scope.bindings.set(fnName, LOCAL_BINDING); deferFunction(scope); return; }
    if (isIdent('class')) { pos += 1; if (peek()?.kind === 'ident' && !isIdent('extends')) { scope.bindings.set(peek()!.value, LOCAL_BINDING); pos += 1; } parseClassBody(scope); return; }
    if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList(makeScope(scope), pos + 1, c); pos = Math.min(c + 1, limit); return; }
    if (isIdent('for') || isIdent('catch')) {
      const isCatch = isIdent('catch'); pos += 1; if (!isCatch && isIdent('await')) pos += 1;
      const inner = makeScope(scope);
      withConditional(() => {
        if (isPunct('(')) { if (isCatch) inDelimited('(', ')', () => { while (pos < limit) { const b = pos; bindPattern(inner, NONE, 'decl'); if (pos === b) pos += 1; } }); else { const c = matchClose('(', ')'); parseStatementList(inner, pos + 1, c); pos = Math.min(c + 1, limit); } }
        if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList(inner, pos + 1, c); pos = Math.min(c + 1, limit); } else if (!isCatch && pos < limit) parseOneStatement(inner);
      });
      return;
    }
    if (isIdent('if') || isIdent('while') || isIdent('with') || isIdent('switch')) { pos += 1; if (isPunct('(')) scanDelimitedExprs(scope, '(', ')'); if (pos < limit) withConditional(() => parseOneStatement(scope)); if (isIdent('else')) { pos += 1; if (pos < limit) withConditional(() => parseOneStatement(scope)); } return; }
    if (isIdent('try')) { pos += 1; if (isPunct('{')) { const c = matchClose('{', '}'); withConditional(() => parseStatementList(makeScope(scope), pos + 1, c)); pos = Math.min(c + 1, limit); } if (isIdent('catch')) parseOneStatement(scope); if (isIdent('finally')) { pos += 1; if (pos < limit) parseOneStatement(scope); } return; }
    if (isIdent('do')) { pos += 1; if (pos < limit) withConditional(() => parseOneStatement(scope)); if (isIdent('while')) { pos += 1; if (isPunct('(')) scanDelimitedExprs(scope, '(', ')'); } if (isPunct(';')) pos += 1; return; }
    if (isIdent('else') || isIdent('finally') || isIdent('default') || isIdent('debugger') || isIdent('break') || isIdent('continue') || isIdent('case') || isIdent('return') || isIdent('throw')) {
      const kwLine = peek()!.line, takesExpr = isIdent('return') || isIdent('throw') || isIdent('case'), takesLabel = isIdent('break') || isIdent('continue'); pos += 1;
      if (takesExpr && !isPunct(';') && !isPunct('}') && !isPunct(':') && (!isIdent('case', -1) ? peek()?.line === kwLine : true)) scanExpr(scope, false, false, false);
      else if (takesLabel && peek()?.kind === 'ident' && peek()!.line === kwLine) pos += 1;
      if (isPunct(':') || isPunct(';')) pos += 1; return;
    }
    if (peek()?.kind === 'ident' && isPunct(':', 1)) { pos += 2; if (pos < limit) parseOneStatement(scope); return; }
    const before = pos, expr = scanExpr(scope, false, true, true);
    if (!expr.fromDestructAssign && !expr.fromLocalAssign) checkEscape(expr, true);
    if (pos === before) pos += 1; if (isPunct(';')) pos += 1;
  };
  const parseStatementList = (scope: Scope, start: number, end: number): void => {
    const savedPos = pos; withBound(end, () => { hoistDecls(scope, start, limit, scope.isVarScope); pos = start; while (pos < limit) { const b = pos; parseOneStatement(scope); if (pos === b) pos += 1; } }); pos = savedPos;
  };
  parseStatementList(makeScope(null, true), 0, tokens.length);
  for (let i = 0; i < deferredBodies.length; i += 1) parseStatementList(deferredBodies[i]!.scope, deferredBodies[i]!.start, deferredBodies[i]!.end);
  const sortedHints = new Map<string, readonly number[]>(), rankOf = (hintKey: string, tokIdx: number) => {
    if (!hintKey) return { rank: -1, total: 0 };
    let arr = sortedHints.get(hintKey); if (!arr) sortedHints.set(hintKey, arr = [...(allHintTokens.get(hintKey) ?? [])].sort((a, b) => a - b));
    return { rank: arr.indexOf(tokIdx), total: arr.length };
  };
  const runtimeImports: RuntimeImportCall[] = [...staticImports, ...[...runtimeCallByToken.keys()].sort((a, b) => a - b).map((k) => { const e = runtimeCallByToken.get(k)!; return { specifier: e.specifier, kind: e.kind, hintKey: e.hintKey, anchor: e.anchor, ...rankOf(e.hintKey, e.rankToken) }; })];
  const processCalls: DetectedSink[] = [...emittedSinks.values()].sort((a, b) => a.orderTok - b.orderTok || compareStrings(a.sink, b.sink)).map((e) => ({ sink: e.sink, hintKey: e.hintKey, ...rankOf(e.hintKey, e.rankToken) }));
  return { runtimeImports, processCalls };
}
const mapTranspilerKind = (kind: string): ImportReferenceKind => kind === 'require-call' ? 'require-call' : kind === 'dynamic-import' ? 'dynamic-import' : 'import-statement';

const stripShebangLine = (source: string): string => (source.startsWith('#!') ? source.replace(/^#![^\r\n]*/, '') : source);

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
      const source = readFileSync(scannedFiles.get(file)!, 'utf8'), cleanSource = stripShebangLine(source), loader = loaderForFile(file), transpiler = TRANSPILERS[loader];
      let scannedByTranspiler, transpiledJs: string;
      try { scannedByTranspiler = transpiler.scanImports(cleanSource); transpiledJs = transpiler.transformSync(cleanSource); }
      catch (error) { return finish(codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed')); }
      const inPureRoot = config.pure_roots.some((root) => pathMatchesPrefix(file, root)), analyzed = analyzeTranspiledJs(transpiledJs, inPureRoot, file);
      const { imports: sourceImports, lineHints } = extractSourceImportsAndLineHints(tokenizeJs(source, loader !== 'ts'));
      const sourceBuckets = new Map<string, number[]>(), runtimeCounts = new Map<string, number>(), scannedDynAt = new Map<string, number>(), scannedDynCounts = new Map<string, number>(), hintCursors = new Map<string, number>(), consumed = new Set<number>();
      sourceImports.forEach((entry, idx) => { const b = sourceBuckets.get(entry.specifier); if (b) b.push(idx); else sourceBuckets.set(entry.specifier, [idx]); });
      for (const entry of analyzed.runtimeImports) if (entry.kind !== 'require-call') runtimeCounts.set(entry.specifier, (runtimeCounts.get(entry.specifier) ?? 0) + 1);
      const nextHintLine = (hintKey: string, rank = -1, total = 0): number | null => {
        if (!hintKey) return null;
        const key = lineHints.has(hintKey) ? hintKey : hintKey.startsWith('call:') && lineHints.has(hintKey.slice(5)) ? hintKey.slice(5) : hintKey, candidates = lineHints.get(key);
        if (!candidates?.length) return null;
        if (rank >= 0 && total > 0 && candidates.length === total) return candidates[rank]!;
        const cursor = hintCursors.get(key) ?? 0;
        if (cursor >= candidates.length) return candidates[rank >= 0 && rank < candidates.length ? rank : candidates.length - 1]!;
        hintCursors.set(key, cursor + 1); return candidates[cursor]!;
      };
      const pushImport = (specifier: string, refKind: ImportReferenceKind, line: number | null, anchor?: string | null): void => { imports.push({ file, specifier, resolved_path: anchor === null ? null : resolveRelativeImportPath(anchor ?? file, specifier, checkoutFs, refKind), line }); };
      for (const entry of scannedByTranspiler) {
        const refKind = mapTranspilerKind(entry.kind), remainingRuntime = runtimeCounts.get(entry.path) ?? 0;
        if (refKind === 'require-call' || (JSX_SYNTHETIC_RUNTIME_SPECIFIERS.has(entry.path) && !(sourceBuckets.get(entry.path)?.length) && remainingRuntime <= 0)) continue;
        if (remainingRuntime > 0) runtimeCounts.set(entry.path, remainingRuntime - 1);
        const bucket = sourceBuckets.get(entry.path); let matchedIdx = -1;
        if (bucket?.length) { const vp = bucket.findIndex((idx) => sourceImports[idx]!.kind !== 'type-import'); matchedIdx = bucket.splice(vp >= 0 ? vp : 0, 1)[0]!; }
        const matchedLine = matchedIdx >= 0 ? (consumed.add(matchedIdx), sourceImports[matchedIdx]!.line) : null;
        if (refKind === 'dynamic-import') { scannedDynCounts.set(entry.path, (scannedDynCounts.get(entry.path) ?? 0) + 1); if (matchedLine !== null) scannedDynAt.set(`${entry.path}\0${matchedLine}`, (scannedDynAt.get(`${entry.path}\0${matchedLine}`) ?? 0) + 1); }
        pushImport(entry.path, refKind, matchedLine);
      }
      sourceImports.forEach((entry, idx) => { if (!consumed.has(idx)) pushImport(entry.specifier, 'type-import', entry.line); });
      const allDynHints = lineHints.get('call:id:import');
      for (const entry of analyzed.runtimeImports) {
        if (entry.kind === 'require-call') pushImport(entry.specifier, 'require-call', nextHintLine(entry.hintKey ?? '', entry.rank, entry.total), entry.anchor);
        else if (entry.kind === 'dynamic-import') {
          const exactLine = allDynHints && entry.rank !== undefined && entry.rank >= 0 && entry.total !== undefined && allDynHints.length === entry.total ? allDynHints[entry.rank]! : null;
          if (exactLine !== null) { const k = `${entry.specifier}\0${exactLine}`, at = scannedDynAt.get(k) ?? 0; if (at > 0) { scannedDynAt.set(k, at - 1); continue; } pushImport(entry.specifier, 'dynamic-import', exactLine); }
          else { const seen = scannedDynCounts.get(entry.specifier) ?? 0; if (seen > 0) scannedDynCounts.set(entry.specifier, seen - 1); else pushImport(entry.specifier, 'dynamic-import', nextHintLine('call:id:import:dyn') ?? nextHintLine(entry.hintKey ?? '', entry.rank, entry.total)); }
        }
      }
      if (inPureRoot) for (const call of analyzed.processCalls) processCalls.push({ file, sink: call.sink, line: nextHintLine(call.hintKey, call.rank, call.total) });
    }
    const existingRetiredPaths = config.retired_paths.filter((p) => { const k = inspectPathWithinRepo(repoRoot, p); return k === 'file' || k === 'directory' || k === 'symlink_leaf' || k === 'other'; });
    return finish(evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths }));
  } catch (error) { return finish(codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed')); }
}

// ---------- Unified StateBoundaries Engine ----------

let defaultTierCheckAuthority: TierCheckAuthority | null = null;

/** Registers the composition-supplied tier authority resolver used when callers omit one. */
export function setDefaultTierCheckAuthority(authority: TierCheckAuthority | null): void {
  defaultTierCheckAuthority = authority;
}

const HOST_CLI_TRIGGER_IDENTS = new Set([
  'spawn', 'spawnSync', 'execSync', 'execFile', 'execFileSync',
]);
const SAFE_BUN_MEMBERS = new Set([
  'YAML', 'file', 'write', 'semver', 'sleep', 'stringWidth', 'inspect', 'version', 'env',
  'hash', 'password', 'gc', 'nanoseconds', 'serve', 'connect', 'listen', 'Glob', 'CryptoHasher',
  'sha', 'escapeHTML', 'deepEquals', 'readableStreamToText', 'argv', 'execPath', 'main',
  'stdin', 'stdout', 'stderr', 'AllocUnsafe', 'peek', 'color', 'stripANSI', 'which', 'Transpiler',
]);
const PURE_ROOT_TRIGGER_IDENTS = new Set([
  'Bun', 'Deno', 'process', '$', 'spawn', 'spawnSync', 'exec', 'execSync',
  'execFile', 'execFileSync', 'fork', 'globalThis', 'global', 'self',
]);
const CANONICAL_OWNER_FILES = new Set(Object.values(CANONICAL_SYMBOL_OWNERS));
const CANONICAL_SYMBOL_RE = new RegExp(`\\b(?:${Object.keys(CANONICAL_SYMBOL_OWNERS).join('|')})\\b`);
const HOST_PRECHECK_RE = /child_process|\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|Bun)\b/;
const CORE_PROCESS_PRECHECK_RE = /\b(?:Bun|Deno|process|spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|globalThis|global|self|bun)\b|\$/;

interface FastModuleRef {
  readonly specifier: string;
  readonly kind: ImportReferenceKind;
  readonly line: number;
  readonly column: number;
}

interface FastScanResult {
  readonly refs: readonly FastModuleRef[];
  readonly needsAst: boolean;
  readonly needsCanonicalAst: boolean;
  readonly needsHostCliAst: boolean;
  readonly needsProcessCheck: boolean;
}

const ASCII_IDENT_START = new Uint8Array(128);
const ASCII_IDENT_PART = new Uint8Array(128);
for (let ch = 65; ch <= 90; ch += 1) { ASCII_IDENT_START[ch] = 1; ASCII_IDENT_PART[ch] = 1; }
for (let ch = 97; ch <= 122; ch += 1) { ASCII_IDENT_START[ch] = 1; ASCII_IDENT_PART[ch] = 1; }
for (let ch = 48; ch <= 57; ch += 1) { ASCII_IDENT_PART[ch] = 1; }
ASCII_IDENT_START[95] = 1; ASCII_IDENT_START[36] = 1; // _ and $
ASCII_IDENT_PART[95] = 1; ASCII_IDENT_PART[36] = 1;

function scanIdentEndFast(source: string, start: number): number {
  const len = source.length;
  if (start >= len) return start;
  const c0 = source.charCodeAt(start);
  let i: number;
  if (c0 < 128) {
    if (ASCII_IDENT_START[c0] === 0) return start;
    i = start + 1;
  } else {
    const ch = String.fromCodePoint(source.codePointAt(start)!);
    if (!/^[$_\p{ID_Start}]/u.test(ch)) return start;
    i = start + ch.length;
  }
  while (i < len) {
    const c = source.charCodeAt(i);
    if (c < 128) {
      if (ASCII_IDENT_PART[c] === 0) break;
      i += 1;
    } else {
      const ch = String.fromCodePoint(source.codePointAt(i)!);
      if (!/^[$\u200C\u200D\p{ID_Continue}]/u.test(ch)) break;
      i += ch.length;
    }
  }
  return i;
}

/**
 * Zero-token-allocation single-pass scanner for static/type/dynamic imports and
 * AST candidate triggers. Falls back to full AST for JSX or complex/non-literal cases.
 */
function scanSourceFast(file: string, source: string): FastScanResult {
  if (file.endsWith('.tsx') || file.endsWith('.jsx')) {
    return { refs: [], needsAst: true, needsCanonicalAst: true, needsHostCliAst: true, needsProcessCheck: true };
  }
  const refs: FastModuleRef[] = [];
  let needsAst = false;
  let needsCanonicalAst = CANONICAL_OWNER_FILES.has(file);
  let needsHostCliAst = false;
  let needsProcessCheck = false;
  const isCoreFile = file.startsWith('src/core/');
  const isCliFile = file.startsWith('src/cli/');
  const isEffectsFile = file.startsWith('src/effects/');
  const isRuntimeLayer = (isCliFile || isEffectsFile) && !HOST_CLI_LAUNCHER_OWNERS.has(file);

  const checkCanon = !needsCanonicalAst && (CANONICAL_SYMBOL_RE.test(source) || (isCliFile && CLI_AUTHORITY_NAME.test(source)));
  const checkHost = isRuntimeLayer && HOST_PRECHECK_RE.test(source);
  const hasBunMention = checkHost && source.includes('Bun');
  const checkProcess = isCoreFile && CORE_PROCESS_PRECHECK_RE.test(source);
  const needWordSlice = checkCanon || checkHost || checkProcess;

  const len = source.length;
  const scanLimit = needWordSlice
    ? len
    : (() => {
      const lastImport = source.lastIndexOf('import');
      const lastRequire = source.lastIndexOf('require');
      const lastFrom = source.lastIndexOf('from');
      const maxHit = Math.max(lastImport, lastRequire, lastFrom);
      if (maxHit < 0) return 0;
      const afterSemi = source.indexOf(';', maxHit);
      const afterNl = source.indexOf('\n', maxHit);
      const bound = Math.max(afterSemi >= 0 ? afterSemi + 1 : -1, afterNl >= 0 ? afterNl + 1 : -1);
      return bound > maxHit ? Math.min(len, bound + 512) : len;
    })();
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let canRegex = true;
  let prevWasTypeof = false;
  let prevWasDeclBlocking = false;
  let prevWasFuncOrVar = false;
  let inBindingStmt = false;
  let prevChar = 0;
  const braceExitDepths: number[] = [];
  let braceDepth = 0;

  if (source.startsWith('#!')) {
    while (i < scanLimit && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) i += 1;
    if (i < scanLimit) {
      i += source.charCodeAt(i) === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      line += 1;
      lineStart = i;
    }
  }

  const skipWsAndComments = (p: number): { pos: number; line: number; lineStart: number } => {
    let curLine = line;
    let curLineStart = lineStart;
    while (p < len) {
      const c = source.charCodeAt(p);
      if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xFEFF) { p += 1; continue; }
      if (c === 10 || c === 13) {
        curLine += 1;
        p += c === 13 && source.charCodeAt(p + 1) === 10 ? 2 : 1;
        curLineStart = p;
        continue;
      }
      if (c === 47) {
        const c1 = source.charCodeAt(p + 1);
        if (c1 === 47) { p += 2; while (p < len && source.charCodeAt(p) !== 10 && source.charCodeAt(p) !== 13) p += 1; continue; }
        if (c1 === 42) {
          p += 2;
          while (p < len) {
            const mc = source.charCodeAt(p);
            if (mc === 42 && source.charCodeAt(p + 1) === 47) { p += 2; break; }
            if (mc === 10 || mc === 13) { curLine += 1; p += mc === 13 && source.charCodeAt(p + 1) === 10 ? 2 : 1; curLineStart = p; continue; }
            p += 1;
          }
          continue;
        }
      }
      break;
    }
    return { pos: p, line: curLine, lineStart: curLineStart };
  };

  const readSimpleStringAt = (start: number): { value: string; end: number } | null => {
    const q = source.charCodeAt(start);
    if (q !== 39 && q !== 34 && q !== 96) return null;
    let p = start + 1;
    let plainStart = p;
    let out = '';
    while (p < len) {
      const c = source.charCodeAt(p);
      if (c === q) { out += source.slice(plainStart, p); return { value: out, end: p + 1 }; }
      if (c === 92 || (q === 96 && c === 36 && source.charCodeAt(p + 1) === 123) || c === 10 || c === 13) return null;
      p += 1;
    }
    return null;
  };

  const readStringAdvance = (quote: number): string => {
    let plainStart = i;
    let out = '';
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 92) {
        out += source.slice(plainStart, i);
        i += 1;
        if (i < len) {
          const esc = source.charCodeAt(i);
          if (esc === 10 || esc === 13) {
            line += 1;
            i += esc === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            lineStart = i;
          } else {
            out += esc === 110 ? '\n' : esc === 114 ? '\r' : esc === 116 ? '\t' : source[i]!;
            i += 1;
          }
        }
        plainStart = i;
        continue;
      }
      if (c === quote) { out += source.slice(plainStart, i); i += 1; return out; }
      if (c === 10 || c === 13) { out += source.slice(plainStart, i); line += 1; i += c === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1; lineStart = i; return out; }
      if (c === 0x2028 || c === 0x2029) line += 1;
      i += 1;
    }
    return out;
  };

  const scanTemplateAdvance = (): void => {
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 92) {
        i += 1;
        if (i < len && (source.charCodeAt(i) === 10 || source.charCodeAt(i) === 13)) {
          line += 1;
          i += source.charCodeAt(i) === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
          lineStart = i;
        } else i += 1;
        continue;
      }
      if (c === 96) { i += 1; return; }
      if (c === 36 && source.charCodeAt(i + 1) === 123) {
        i += 2;
        braceExitDepths.push(braceDepth);
        braceDepth += 1;
        canRegex = true;
        return;
      }
      if (c === 10 || c === 13) {
        line += 1;
        i += c === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
        lineStart = i;
        continue;
      }
      if (c === 0x2028 || c === 0x2029) line += 1;
      i += 1;
    }
  };

  while (i < scanLimit) {
    const c = source.charCodeAt(i);
    if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
      line += 1;
      i += c === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      lineStart = i;
      continue;
    }
    if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xFEFF || (c > 127 && /\s/.test(source[i]!))) {
      i += 1;
      continue;
    }
    if (c === 47) {
      const c1 = source.charCodeAt(i + 1);
      if (c1 === 47) {
        i += 2;
        while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13 && source.charCodeAt(i) !== 0x2028 && source.charCodeAt(i) !== 0x2029) i += 1;
        continue;
      }
      if (c1 === 42) {
        for (i += 2; i < len; ) {
          const mc = source.charCodeAt(i);
          if (mc === 42 && source.charCodeAt(i + 1) === 47) { i += 2; break; }
          if (mc === 10 || mc === 13 || mc === 0x2028 || mc === 0x2029) {
            line += 1;
            i += mc === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
            lineStart = i;
          } else i += 1;
        }
        continue;
      }
      if (canRegex) {
        let scan = i + 1;
        let inClass = false;
        let closed = false;
        for (; scan < len; scan += 1) {
          const rc = source.charCodeAt(scan);
          if (rc === 10 || rc === 13 || rc === 0x2028 || rc === 0x2029) break;
          if (rc === 92) { scan += 1; continue; }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            closed = true;
            for (scan += 1; scan < len && ((source.charCodeAt(scan) >= 97 && source.charCodeAt(scan) <= 122) || (source.charCodeAt(scan) >= 65 && source.charCodeAt(scan) <= 90)); scan += 1) { /* flags */ }
            break;
          }
        }
        if (closed) {
          i = scan;
          canRegex = false;
          prevWasTypeof = false;
          prevWasDeclBlocking = false;
          prevWasFuncOrVar = false;
          prevChar = 47;
          continue;
        }
      }
    }

    if (c === 39 || c === 34) {
      i += 1;
      const val = readStringAdvance(c);
      if (checkProcess && val === 'bun') needsProcessCheck = true;
      canRegex = false;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = c;
      continue;
    }
    if (c === 96) {
      i += 1;
      scanTemplateAdvance();
      canRegex = false;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = 96;
      continue;
    }
    if (c >= 48 && c <= 57) {
      for (i += 1; i < len; i += 1) {
        const nc = source.charCodeAt(i);
        if (!((nc >= 48 && nc <= 57) || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc === 95 || nc === 46)) break;
      }
      canRegex = false;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = 48;
      continue;
    }

    let identEnd = i;
    if (c < 128) {
      if (ASCII_IDENT_START[c] === 1) {
        identEnd = i + 1;
        while (identEnd < len) {
          const nc = source.charCodeAt(identEnd);
          if (nc < 128) {
            if (ASCII_IDENT_PART[nc] === 0) break;
            identEnd += 1;
          } else {
            identEnd = scanIdentEndFast(source, identEnd);
            break;
          }
        }
      }
    } else {
      identEnd = scanIdentEndFast(source, i);
    }
    if (identEnd > i) {
      const idLen = identEnd - i;
      const tokLine = line;
      const tokCol = i - lineStart + 1;
      const isMember = prevChar === 46 || prevChar === 35; // '.' (includes '?.') or '#'

      const word = needWordSlice ? source.slice(i, identEnd) : '';
      if (
        checkCanon
        && !needsCanonicalAst
        && !isMember
        && prevChar !== 40
        && prevChar !== 61
        && prevChar !== 60
        && prevChar !== 124
        && prevChar !== 38
        && (prevChar !== 58 || inBindingStmt)
        && !prevWasDeclBlocking
      ) {
        if (Object.hasOwn(CANONICAL_SYMBOL_OWNERS, word) || (isCliFile && CLI_AUTHORITY_NAME.test(word))) {
          needsCanonicalAst = true;
        }
      }
      if (checkProcess && !needsProcessCheck) {
        if (word === 'Bun') {
          const after = skipWsAndComments(identEnd);
          if (source.charCodeAt(after.pos) === 46) {
            const memEnd = scanIdentEndFast(source, after.pos + 1);
            const mem = memEnd > after.pos + 1 ? source.slice(after.pos + 1, memEnd) : '';
            if (!SAFE_BUN_MEMBERS.has(mem)) needsProcessCheck = true;
          } else {
            needsProcessCheck = true;
          }
        } else if (word === 'process') {
          const after = skipWsAndComments(identEnd);
          if (source.charCodeAt(after.pos) === 46) {
            const memEnd = scanIdentEndFast(source, after.pos + 1);
            const mem = memEnd > after.pos + 1 ? source.slice(after.pos + 1, memEnd) : '';
            if (mem === 'abort' || mem === 'chdir' || mem === 'exit' || mem === 'kill') needsProcessCheck = true;
          } else if (!prevWasTypeof && !isMember && prevChar !== 58) {
            needsProcessCheck = true;
          }
        } else if (word === 'Deno' || ((word === 'globalThis' || word === 'global' || word === 'self') && (source.includes('Bun') || source.includes('Deno') || source.includes('process'))) || (!isMember && PURE_ROOT_TRIGGER_IDENTS.has(word))) {
          needsProcessCheck = true;
        }
      }
      if (checkHost && !needsHostCliAst) {
        if (HOST_CLI_TRIGGER_IDENTS.has(word) || (word === 'exec' && !isMember) || (word === 'globalThis' && hasBunMention)) {
          needsHostCliAst = true;
        } else if (word === 'Bun') {
          const after = skipWsAndComments(identEnd);
          if (source.charCodeAt(after.pos) === 46) {
            const memEnd = scanIdentEndFast(source, after.pos + 1);
            const mem = memEnd > after.pos + 1 ? source.slice(after.pos + 1, memEnd) : '';
            if (!SAFE_BUN_MEMBERS.has(mem)) needsHostCliAst = true;
          } else {
            needsHostCliAst = true;
          }
        }
      }

      let isExprPreceding = false;
      let isTypeof = false;
      let isDeclBlocking = false;
      let isFuncOrVar = false;

      if (c === 105 && idLen === 6 && source.startsWith('import', i) && !isMember) {
        const a = skipWsAndComments(identEnd);
        const nc = source.charCodeAt(a.pos);
        if (nc === 40) { // import(...)
          const arg = skipWsAndComments(a.pos + 1);
          const str = readSimpleStringAt(arg.pos);
          if (str) {
            const afterStr = skipWsAndComments(str.end);
            if (source.charCodeAt(afterStr.pos) === 41) {
              refs.push({ specifier: str.value, kind: prevWasTypeof ? 'type-import' : 'dynamic-import', line: tokLine, column: tokCol });
              if (checkHost && (str.value === 'child_process' || str.value === 'node:child_process')) needsHostCliAst = true;
            } else if (isCoreFile || isEffectsFile) {
              needsAst = true;
            }
          } else if (isCoreFile || isEffectsFile) {
            needsAst = true;
          }
        } else if (nc === 39 || nc === 34) {
          const str = readSimpleStringAt(a.pos);
          if (str) {
            refs.push({ specifier: str.value, kind: 'import-statement', line: tokLine, column: tokCol });
            if (checkHost && (str.value === 'child_process' || str.value === 'node:child_process')) needsHostCliAst = true;
          } else needsAst = true;
        } else if (nc !== 46 && nc !== 58 && nc !== 44 && nc !== 125 && nc !== 41 && nc !== 93 && nc !== 59) {
          // Scan import statement clause to `from '...'` or `= require('...')`
          let p = a.pos;
          let pLine = a.line;
          let pLineStart = a.lineStart;
          let isTypeOnly = false;
          if (source.startsWith('type', p) && ASCII_IDENT_PART[source.charCodeAt(p + 4)] === 0) {
            const afterType = skipWsAndComments(p + 4);
            const ac = source.charCodeAt(afterType.pos);
            if (ac === 123 || ac === 42 || ASCII_IDENT_START[ac] === 1) {
              const nextEnd = scanIdentEndFast(source, afterType.pos);
              const nextWord = nextEnd > afterType.pos ? source.slice(afterType.pos, nextEnd) : '';
              if (nextWord !== 'from' && ac !== 61 && ac !== 44) {
                isTypeOnly = true;
                p = afterType.pos;
                pLine = afterType.line;
                pLineStart = afterType.lineStart;
              }
            }
          }
          let bDepth = 0;
          let resolvedStmt = false;
          let specEndPos = -1;
          let specStr = '';
          while (p < len) {
            const sc = source.charCodeAt(p);
            if (sc === 10 || sc === 13) { pLine += 1; p += sc === 13 && source.charCodeAt(p + 1) === 10 ? 2 : 1; pLineStart = p; continue; }
            if (sc === 32 || sc === 9 || sc === 11 || sc === 12) { p += 1; continue; }
            if (sc === 47 && source.charCodeAt(p + 1) === 47) { p += 2; while (p < len && source.charCodeAt(p) !== 10 && source.charCodeAt(p) !== 13) p += 1; continue; }
            if (sc === 47 && source.charCodeAt(p + 1) === 42) { p += 2; while (p < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) { if (source.charCodeAt(p) === 10) { pLine += 1; pLineStart = p + 1; } p += 1; } p += 2; continue; }
            if (sc === 123) { bDepth += 1; p += 1; continue; }
            if (sc === 125) { if (bDepth > 0) bDepth -= 1; p += 1; continue; }
            if (sc === 59 && bDepth === 0) break;
            if (bDepth === 0 && sc === 61) {
              const eqEnd = skipWsAndComments(p + 1);
              if (source.startsWith('require', eqEnd.pos) && ASCII_IDENT_PART[source.charCodeAt(eqEnd.pos + 7)] === 0) {
                const lp = skipWsAndComments(eqEnd.pos + 7);
                if (source.charCodeAt(lp.pos) === 40) {
                  const arg = skipWsAndComments(lp.pos + 1);
                  const str = readSimpleStringAt(arg.pos);
                  if (str) {
                    refs.push({ specifier: str.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tokLine, column: tokCol });
                    resolvedStmt = true;
                    specStr = str.value;
                    specEndPos = str.end;
                    break;
                  }
                }
              }
              break;
            }
            if (bDepth === 0 && sc === 102 && ASCII_IDENT_PART[source.charCodeAt(p - 1)] === 0 && source.startsWith('from', p) && ASCII_IDENT_PART[source.charCodeAt(p + 4)] === 0) {
              let fp = p + 4;
              while (fp < len && (source.charCodeAt(fp) === 32 || source.charCodeAt(fp) === 9 || source.charCodeAt(fp) === 10 || source.charCodeAt(fp) === 13)) fp += 1;
              const str = readSimpleStringAt(fp);
              if (str) {
                refs.push({ specifier: str.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tokLine, column: tokCol });
                resolvedStmt = true;
                specStr = str.value;
                specEndPos = str.end;
                break;
              }
            }
            if (sc === 39 || sc === 34) {
              const str = readSimpleStringAt(p);
              if (str) p = str.end; else { needsAst = true; break; }
              continue;
            }
            p += 1;
          }
          if (!resolvedStmt) {
            needsAst = true;
          } else if (specEndPos > i) {
            if (checkHost && (specStr === 'child_process' || specStr === 'node:child_process')) needsHostCliAst = true;
            if (checkProcess && specStr === 'bun') needsProcessCheck = true;
            // Advance past `import ... from '...'` cleanly so imported symbol names do not trigger needsCanonicalAst.
            let nlLine = pLine;
            let nlStart = pLineStart;
            for (let k = p; k < specEndPos; k += 1) {
              const kc = source.charCodeAt(k);
              if (kc === 10 || kc === 13) { nlLine += 1; if (kc === 13 && source.charCodeAt(k + 1) === 10) k += 1; nlStart = k + 1; }
            }
            line = nlLine;
            lineStart = nlStart;
            i = specEndPos;
            canRegex = false;
            prevWasTypeof = false;
            prevWasDeclBlocking = false;
            prevWasFuncOrVar = false;
            inBindingStmt = false;
            prevChar = 39;
            continue;
          }
        }
      } else if (c === 101 && idLen === 6 && source.startsWith('export', i) && !isMember) {
        isExprPreceding = true;
        let a = skipWsAndComments(identEnd);
        let isTypeOnly = false;
        if (source.startsWith('type', a.pos) && ASCII_IDENT_PART[source.charCodeAt(a.pos + 4)] === 0) {
          const afterType = skipWsAndComments(a.pos + 4);
          if (source.charCodeAt(afterType.pos) === 123 || source.charCodeAt(afterType.pos) === 42) {
            isTypeOnly = true;
            a = afterType;
          }
        }
        const nc = source.charCodeAt(a.pos);
        if (nc === 42 || nc === 123) { // export * / export { ... }
          let p = a.pos;
          let pLine = a.line;
          let pLineStart = a.lineStart;
          let bDepth = 0;
          let endPos = -1;
          while (p < len) {
            const sc = source.charCodeAt(p);
            if (sc === 10 || sc === 13) { pLine += 1; p += sc === 13 && source.charCodeAt(p + 1) === 10 ? 2 : 1; pLineStart = p; continue; }
            if (sc === 32 || sc === 9 || sc === 11 || sc === 12) { p += 1; continue; }
            if (sc === 47 && source.charCodeAt(p + 1) === 47) { p += 2; while (p < len && source.charCodeAt(p) !== 10 && source.charCodeAt(p) !== 13) p += 1; continue; }
            if (sc === 47 && source.charCodeAt(p + 1) === 42) { p += 2; while (p < len && !(source.charCodeAt(p) === 42 && source.charCodeAt(p + 1) === 47)) { if (source.charCodeAt(p) === 10) { pLine += 1; pLineStart = p + 1; } p += 1; } p += 2; continue; }
            if (sc === 123) { bDepth += 1; p += 1; continue; }
            if (sc === 125) {
              if (bDepth > 0) bDepth -= 1;
              p += 1;
              if (bDepth === 0) {
                const af = skipWsAndComments(p);
                if (!source.startsWith('from', af.pos) || ASCII_IDENT_PART[source.charCodeAt(af.pos + 4)] !== 0) {
                  endPos = p;
                  break;
                }
              }
              continue;
            }
            if (sc === 59 && bDepth === 0) { endPos = p + 1; break; }
            if (bDepth === 0 && sc === 102 && ASCII_IDENT_PART[source.charCodeAt(p - 1)] === 0 && source.startsWith('from', p) && ASCII_IDENT_PART[source.charCodeAt(p + 4)] === 0) {
              let fp = p + 4;
              while (fp < len && (source.charCodeAt(fp) === 32 || source.charCodeAt(fp) === 9 || source.charCodeAt(fp) === 10 || source.charCodeAt(fp) === 13)) fp += 1;
              const str = readSimpleStringAt(fp);
              if (str) {
                refs.push({ specifier: str.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tokLine, column: tokCol });
                if (checkHost && (str.value === 'child_process' || str.value === 'node:child_process')) needsHostCliAst = true;
                endPos = str.end;
              } else {
                needsAst = true;
              }
              break;
            }
            if (sc === 39 || sc === 34) {
              const str = readSimpleStringAt(p);
              if (str) p = str.end; else { needsAst = true; break; }
              continue;
            }
            p += 1;
          }
          if (endPos > i) {
            let nlLine = pLine;
            let nlStart = pLineStart;
            for (let k = p; k < endPos; k += 1) {
              const kc = source.charCodeAt(k);
              if (kc === 10 || kc === 13) { nlLine += 1; if (kc === 13 && source.charCodeAt(k + 1) === 10) k += 1; nlStart = k + 1; }
            }
            line = nlLine;
            lineStart = nlStart;
            i = endPos;
            canRegex = false;
            prevWasTypeof = false;
            prevWasDeclBlocking = false;
            prevWasFuncOrVar = false;
            inBindingStmt = false;
            prevChar = 59;
            continue;
          }
        }
      } else if (c === 114 && idLen === 7 && source.startsWith('require', i) && !isMember && !prevWasFuncOrVar && prevChar !== 58) {
        const a = skipWsAndComments(identEnd);
        if (source.charCodeAt(a.pos) === 40) {
          const arg = skipWsAndComments(a.pos + 1);
          const str = readSimpleStringAt(arg.pos);
          if (str) {
            const afterStr = skipWsAndComments(str.end);
            if (source.charCodeAt(afterStr.pos) === 41) {
              refs.push({ specifier: str.value, kind: 'require-call', line: tokLine, column: tokCol });
              if (checkHost && (str.value === 'child_process' || str.value === 'node:child_process')) needsHostCliAst = true;
            } else if (isCoreFile || isEffectsFile) {
              needsAst = true;
            }
          } else if (isCoreFile || isEffectsFile) {
            needsAst = true;
          }
        }
      } else if (!isMember) {
        if (c === 116 && idLen === 6 && source.startsWith('typeof', i)) {
          isTypeof = true; isExprPreceding = true; isDeclBlocking = true;
        } else if (
          (c === 114 && idLen === 6 && source.startsWith('return', i))
          || (c === 116 && idLen === 5 && source.startsWith('throw', i))
          || (c === 110 && idLen === 3 && source.startsWith('new', i))
          || (c === 101 && idLen === 7 && source.startsWith('extends', i))
          || (c === 105 && idLen === 10 && source.startsWith('implements', i))
          || (c === 97 && idLen === 2 && source.startsWith('as', i))
          || (c === 115 && idLen === 9 && source.startsWith('satisfies', i))
        ) {
          isDeclBlocking = true;
          isExprPreceding = idLen !== 7 && idLen !== 10 && idLen !== 2 && idLen !== 9;
        } else if (
          (c === 102 && idLen === 8 && source.startsWith('function', i))
          || (c === 99 && idLen === 5 && source.startsWith('const', i))
          || (c === 108 && idLen === 3 && source.startsWith('let', i))
          || (c === 118 && idLen === 3 && source.startsWith('var', i))
        ) {
          isFuncOrVar = true;
          if (c !== 102) inBindingStmt = true;
        } else if (
          (c === 97 && idLen === 5 && source.startsWith('await', i))
          || (c === 121 && idLen === 5 && source.startsWith('yield', i))
          || (c === 99 && idLen === 4 && source.startsWith('case', i))
          || (c === 100 && ((idLen === 6 && source.startsWith('delete', i)) || (idLen === 2 && source.startsWith('do', i)) || (idLen === 7 && source.startsWith('default', i))))
          || (c === 101 && idLen === 4 && source.startsWith('else', i))
          || (c === 105 && ((idLen === 2 && source.startsWith('in', i)) || (idLen === 10 && source.startsWith('instanceof', i))))
          || (c === 111 && idLen === 2 && source.startsWith('of', i))
          || (c === 118 && idLen === 4 && source.startsWith('void', i))
        ) {
          isExprPreceding = true;
        }
      }

      canRegex = isExprPreceding;
      prevWasTypeof = isTypeof;
      prevWasDeclBlocking = isDeclBlocking;
      prevWasFuncOrVar = isFuncOrVar;
      prevChar = 65;
      i = identEnd;
      continue;
    }

    if (c === 123) {
      braceDepth += 1;
      canRegex = true;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = 123;
      i += 1;
      continue;
    }
    if (c === 125) {
      if (braceDepth > 0) braceDepth -= 1;
      const topExit = braceExitDepths[braceExitDepths.length - 1];
      if (topExit !== undefined && topExit === braceDepth) {
        braceExitDepths.pop();
        i += 1;
        scanTemplateAdvance();
        canRegex = false;
        prevWasTypeof = false;
        prevWasDeclBlocking = false;
        prevWasFuncOrVar = false;
        prevChar = 96;
        continue;
      }
      canRegex = true;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = 125;
      i += 1;
      continue;
    }
    if (c === 41 || c === 93) {
      canRegex = false;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = c;
      i += 1;
      continue;
    }
    if ((c === 43 && source.charCodeAt(i + 1) === 43) || (c === 45 && source.charCodeAt(i + 1) === 45)) {
      canRegex = false;
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
      prevChar = c;
      i += 2;
      continue;
    }
    if (c === 63 && source.charCodeAt(i + 1) === 46 && !(source.charCodeAt(i + 2) >= 48 && source.charCodeAt(i + 2) <= 57)) {
      canRegex = false;
      prevChar = 46;
      i += 2;
      continue;
    }
    canRegex = true;
    if (c === 59 || (c === 61 && braceDepth === 0)) inBindingStmt = false;
    if (c !== 46 && c !== 35) {
      prevWasTypeof = false;
      prevWasDeclBlocking = false;
      prevWasFuncOrVar = false;
    }
    prevChar = c;
    i += 1;
  }

  return { refs, needsAst, needsCanonicalAst, needsHostCliAst: needsHostCliAst || (needsAst && checkHost), needsProcessCheck };
}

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

function extractTranspileDiagnostic(error: unknown): { readonly line: number; readonly column: number; readonly message: string } {
  const first = (error && typeof error === 'object' && 'errors' in error && Array.isArray((error as { errors: unknown[] }).errors) && (error as { errors: unknown[] }).errors[0]) || error;
  const pos = first && typeof first === 'object' && 'position' in first
    ? (first as { position?: { line?: number; column?: number } | null }).position
    : null;
  const rawMsg = first instanceof Error ? first.message : String(first);
  return {
    line: typeof pos?.line === 'number' && pos.line >= 1 ? pos.line : 1,
    column: typeof pos?.column === 'number' && pos.column >= 1 ? pos.column : 1,
    message: rawMsg.split('\n')[0]!.trim() || 'TypeScript syntax error',
  };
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

function checkBossCommandAtomicity(
  writeRunSource: AstSourceFile | undefined,
  advisorRouteSource: AstSourceFile | undefined,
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
            'BOSS_COMMAND_AWAIT_UNDER_LOCK',
            BOSS_WRITE_RUN_SOURCE,
            'withAuditLock critical section in write-run.ts must stay synchronous (BossCommandSend.tla Admit/Record invariant)',
            inner.line,
            inner.column,
          ));
        }
      });
    });
    if (lockCalls < 2) {
      violations.push(stateBoundaryViolation(
        'BOSS_COMMAND_LOCK_MISSING',
        BOSS_WRITE_RUN_SOURCE,
        'runOperatorWrite must guard both intent admission and result recording through withAuditLock',
      ));
    }
  }

  if (advisorRouteSource) {
    let checkedExecute = false;
    visitAst(advisorRouteSource, (node) => {
      if (node.kind !== 'FunctionDeclaration' || node.name?.text !== 'advisorBossCommandWriteRoute') return;
      visitAst(node, (prop) => {
        if (prop.kind !== 'PropertyAssignment' || prop.name.kind !== 'Identifier' || prop.name.text !== 'execute') return;
        checkedExecute = true;
        let cooldownPos = -1;
        visitAst(prop.initializer, (inner) => {
          if (inner.kind === 'CallExpression' && callNameFromAst(inner.expression) === 'advisorBossCooldownSeconds') {
            cooldownPos = inner.start;
          }
        });
        if (cooldownPos < 0) {
          violations.push(stateBoundaryViolation(
            'BOSS_COMMAND_COOLDOWN_MISSING',
            BOSS_ADVISOR_ROUTE_SOURCE,
            'advisorBossCommandWriteRoute execute must evaluate advisorBossCooldownSeconds synchronously under the target lock',
            prop.line,
            prop.column,
          ));
          return;
        }
        visitAst(prop.initializer, (inner) => {
          if ((inner.kind === 'AwaitExpression' || inner.kind === 'YieldExpression') && inner.start < cooldownPos) {
            violations.push(stateBoundaryViolation(
              'BOSS_COMMAND_AWAIT_UNDER_LOCK',
              BOSS_ADVISOR_ROUTE_SOURCE,
              'advisorBossCommandWriteRoute must not await before advisorBossCooldownSeconds completes (BossCommandSend.tla Admit invariant)',
              inner.line,
              inner.column,
            ));
          }
        });
      });
    });
    if (!checkedExecute) {
      violations.push(stateBoundaryViolation(
        'BOSS_COMMAND_COOLDOWN_MISSING',
        BOSS_ADVISOR_ROUTE_SOURCE,
        'advisorBossCommandWriteRoute execute handler was not found',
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
  repoInput = '.',
  intraLayerCycleAllowances: Readonly<Record<string, string>> = INTRA_LAYER_CYCLE_ALLOWANCES,
  tierAuthority?: TierCheckAuthority,
): Promise<StateBoundaryCheckResult> {
  const prof = process.env.RH_PROFILE_BOUNDARIES === '1';
  const tp0 = performance.now();
  const repoRoot = resolve(repoInput);
  const violations: StateBoundaryViolation[] = [];
  try {
    const coreFiles = CORE_ROOTS.flatMap((root) => collectStateSourceFiles(repoRoot, root, (name) => /\.tsx?$/.test(name), violations));
    const cliFiles = collectStateSourceFiles(repoRoot, 'src/cli', (name) => /\.tsx?$/.test(name), violations);
    const effectsFiles = collectStateSourceFiles(repoRoot, 'src/effects', (name) => /\.tsx?$/.test(name), violations);

    for (const file of [CAPABILITY_SCRIPT, STATE_SNAPSHOT_ADAPTER]) {
      const abs = resolve(repoRoot, file);
      if (!existsSync(abs) || !lstatSync(abs).isFile()) {
        violations.push(stateBoundaryViolation('REQUIRED_PATH_MISSING', file, `required architecture file is missing: ${file}`));
      }
    }
    for (const retiredPath of RETIRED_ADAPTER_PATHS) {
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

    const hostCliScanViolations: StateBoundaryViolation[] = [];
    const hostCliFiles = [
      ...collectStateSourceFiles(repoRoot, 'src/cli', isHostCliSourceFile, hostCliScanViolations),
      ...collectStateSourceFiles(repoRoot, 'src/effects', isHostCliSourceFile, hostCliScanViolations),
    ].map((abs) => relPathPosix(repoRoot, abs));
    // Symlinks under src/cli and src/effects are already collected above.
    void hostCliScanViolations;

    const allFiles = [...new Set([...layerFileList, ...tierFileSet, ...hostCliFiles])].sort();
    const textByFile = new Map<string, string>();
    for (const file of allFiles) {
      const abs = resolve(repoRoot, file);
      if (existsSync(abs) && lstatSync(abs).isFile()) textByFile.set(file, readFileSync(abs, 'utf8'));
    }
    const tp1 = performance.now();

    // Launch Bun.Transpiler syntax validation concurrently in worker threads.
    const coreSet = new Set(coreFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const effectsSet = new Set(effectsFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const cliSet = new Set(cliFiles.map((abs) => relPathPosix(repoRoot, abs)));
    const hostCliSet = new Set(hostCliFiles);
    const transpiledByFile = new Map<string, string>();
    const transpilePromise = Promise.all([...textByFile.entries()].map(async ([file, source]) => {
      const loader = loaderForFile(file);
      const clean = stripShebangLine(source);
      try {
        const js = await TRANSPILERS[loader].transform(clean);
        if (coreSet.has(file) || hostCliSet.has(file)) transpiledByFile.set(file, js);
      } catch (error) {
        const diag = extractTranspileDiagnostic(error);
        if (!/^Cannot assign to .+ because it is a constant$/u.test(diag.message)) {
          violations.push(stateBoundaryViolation(
            'TYPESCRIPT_SYNTAX_ERROR',
            file,
            `TypeScript AST parse failed: ${diag.message}`,
            diag.line,
            diag.column,
          ));
        }
      }
    }));

    // Fast zero-token scan across all files while Bun.Transpiler validates syntax.
    const fastScans = new Map<string, FastScanResult>();
    const astCache = new Map<string, AstSourceFile>();
    const getOrParseAst = (file: string, withParentLinks = true): AstSourceFile | undefined => {
      const cached = astCache.get(file);
      if (cached) return cached;
      let text = textByFile.get(file);
      if (text === undefined) {
        const abs = resolve(repoRoot, file);
        if (!existsSync(abs) || !lstatSync(abs).isFile()) return undefined;
        text = readFileSync(abs, 'utf8');
        textByFile.set(file, text);
      }
      const parsed = parseSourceAst(file, text, file.endsWith('.tsx') || file.endsWith('.jsx'), withParentLinks);
      astCache.set(file, parsed);
      return parsed;
    };

    const HOST_TYPE_PROVENANCE_RE = /\b(?:ReturnType|NonNullable|SharedPiTarget|resolvePiPathTarget|resolvePiLaunchTarget|piExecutable|resolveWindowsPathCommand|resolveWindowsLaunchTarget)\b|\bimport\s+type\b/;
    const alwaysAstFiles = new Set([CAPABILITY_SCRIPT, STATE_SNAPSHOT_ADAPTER, BOSS_WRITE_RUN_SOURCE, BOSS_ADVISOR_ROUTE_SOURCE]);
    const deferredTsAstFiles: string[] = [];
    const deferredHostJsFiles: string[] = [];
    const needsAstFiles: string[] = [];
    for (const [file, text] of textByFile) {
      const scan = scanSourceFast(file, text);
      fastScans.set(file, scan);
      if (scan.needsAst) {
        needsAstFiles.push(file);
        getOrParseAst(file, true);
      } else if (scan.needsCanonicalAst || alwaysAstFiles.has(file)) {
        deferredTsAstFiles.push(file);
      } else if (scan.needsHostCliAst) {
        if (HOST_TYPE_PROVENANCE_RE.test(text)) deferredTsAstFiles.push(file);
        else deferredHostJsFiles.push(file);
      }
    }
    const tp2 = performance.now();

    const refsByFile = new Map<string, { readonly resolved: readonly FastModuleRef[]; readonly unresolved: readonly { line: number; column: number; start: number; end: number }[] }>();
    for (const [file, scan] of fastScans) {
      const ast = astCache.get(file);
      if (ast) {
        const astRefs = collectAstModuleReferences(ast);
        refsByFile.set(file, {
          resolved: astRefs.resolved.map((r) => ({ specifier: r.specifier, kind: r.kind, line: r.node.line, column: r.node.column })),
          unresolved: astRefs.unresolvedLoads.map((n) => ({ line: n.line, column: n.column, start: n.start, end: n.end })),
        });
      } else {
        refsByFile.set(file, { resolved: scan.refs, unresolved: [] });
      }
    }

    // Collect tier edges and launch `archctx resolve` BEFORE parsing canonical/host-CLI ASTs so it overlaps with CPU work.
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
        if (to && to !== from) tierEdges.push({ from, to, specifier: ref.specifier, line: ref.line, column: ref.column });
      }
    }
    const tierEndpoints = [...new Set(tierEdges.flatMap((e) => [e.from, e.to]))].sort();
    const effectiveAuthority = tierAuthority ?? defaultTierCheckAuthority;
    const tierPromise = tierEndpoints.length === 0
      ? Promise.resolve({ ok: true as const, value: null })
      : effectiveAuthority
        ? effectiveAuthority(repoRoot, tierEndpoints).then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        )
        : Promise.resolve({ ok: false as const, error: new Error('tier check authority is not configured') });

    const tp3 = performance.now();
    for (const file of deferredTsAstFiles) getOrParseAst(file, Boolean(fastScans.get(file)?.needsHostCliAst));
    await transpilePromise;
    const hostJsAstCache = new Map<string, AstSourceFile>();
    const getHostAst = (file: string): AstSourceFile | undefined => {
      const tsAst = astCache.get(file);
      if (tsAst) return tsAst;
      const jsAst = hostJsAstCache.get(file);
      if (jsAst) return jsAst;
      const js = transpiledByFile.get(file);
      if (js !== undefined && !HOST_TYPE_PROVENANCE_RE.test(textByFile.get(file) ?? '')) {
        const parsed = parseSourceAst(file, js, false, true);
        hostJsAstCache.set(file, parsed);
        return parsed;
      }
      return getOrParseAst(file, true);
    };
    for (const file of deferredHostJsFiles) getHostAst(file);
    const tp4 = performance.now();
    const tp5 = tp4;

    // Evaluate shared CodeBoundaries invariants (layers, cycles, process sinks, retired paths).
    const dirEntriesCache = new Map<string, Set<string> | null>();
    const symlinkedDirs = new Set<string>();
    const dirHasNonSymlinkFile = (repoRel: string): boolean => {
      if (textByFile.has(repoRel)) return true;
      const slash = repoRel.lastIndexOf('/');
      const dirRel = slash >= 0 ? repoRel.slice(0, slash) : '.';
      const base = slash >= 0 ? repoRel.slice(slash + 1) : repoRel;
      let entries = dirEntriesCache.get(dirRel);
      if (entries === undefined) {
        const dirKind = inspectPathWithinRepo(repoRoot, dirRel);
        if (dirKind !== 'directory') {
          if (dirKind === 'symlink_leaf' || dirKind === 'symlink_ancestor') symlinkedDirs.add(dirRel);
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
    void symlinkedDirs;
    const checkoutFs: RelativeImportResolverFs = {
      isFile: dirHasNonSymlinkFile,
      readFile: (path: string): string | null => {
        const cached = textByFile.get(path);
        if (cached !== undefined) return cached;
        return dirHasNonSymlinkFile(path) ? readFileSync(resolve(repoRoot, path), 'utf8') : null;
      },
    };
    const sharedEdges: CodeBoundariesImportEdge[] = [];
    const edgeColumnByKey = new Map<string, number>();
    const pureRootProcessCalls: CodeBoundariesProcessCall[] = [];
    for (const file of layerFileList) {
      const refs = refsByFile.get(file);
      if (!refs) continue;
      for (const ref of refs.resolved) {
        const resolvedPath = resolveRelativeImportPath(file, ref.specifier, checkoutFs, ref.kind)
          ?? (ref.specifier.startsWith('.') ? resolvePosixLexical(file, ref.specifier) : null);
        sharedEdges.push({ file, specifier: ref.specifier, resolved_path: resolvedPath, line: ref.line });
        edgeColumnByKey.set(`${file}\0${ref.line}\0${ref.specifier}`, ref.column);
      }
      if (coreSet.has(file) && fastScans.get(file)?.needsProcessCheck) {
        const js = transpiledByFile.get(file);
        const sourceText = textByFile.get(file);
        if (js !== undefined && sourceText !== undefined) {
          const analyzed = analyzeTranspiledJs(js, true, file);
          if (analyzed.processCalls.length > 0) {
            const { lineHints } = extractSourceImportsAndLineHints(tokenizeJs(sourceText, file.endsWith('.tsx')));
            const cursors = new Map<string, number>();
            for (const call of analyzed.processCalls) {
              const key = lineHints.has(call.hintKey) ? call.hintKey : call.hintKey.startsWith('call:') && lineHints.has(call.hintKey.slice(5)) ? call.hintKey.slice(5) : call.hintKey;
              const candidates = lineHints.get(key);
              let line: number | null = null;
              if (candidates?.length) {
                if (call.rank >= 0 && call.total > 0 && candidates.length === call.total) line = candidates[call.rank]!;
                else {
                  const cursor = cursors.get(key) ?? 0;
                  line = cursor >= candidates.length ? candidates[candidates.length - 1]! : candidates[cursor]!;
                  cursors.set(key, cursor + 1);
                }
              }
              pureRootProcessCalls.push({ file, sink: call.sink, line });
            }
          }
        }
      }
    }

    const cycleConfig = {
      ...REPO_HARNESS_CODE_BOUNDARIES_CONFIG,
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
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.line, ref.column));
        }
        const forbidden = forbiddenCoreModule(ref.specifier);
        if (forbidden) {
          violations.push(stateBoundaryViolation(
            'CORE_FORBIDDEN_IMPORT',
            file,
            `pure core cannot import ${ref.specifier} (forbidden runtime authority: ${forbidden})`,
            ref.line,
            ref.column,
          ));
        }
        for (const rev of ['src/cli', 'src/effects']) {
          if (target === rev || target.startsWith(`${rev}/`)) {
            violations.push(stateBoundaryViolation(
              'CORE_REVERSE_IMPORT',
              file,
              `pure core cannot depend on adapter/effect layer ${rev}: ${ref.specifier}`,
              ref.line,
              ref.column,
            ));
          }
        }
      }
      for (const unres of refs.unresolved) {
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
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.line, ref.column));
        }
        if (target === 'src/cli' || target.startsWith('src/cli/')) {
          violations.push(stateBoundaryViolation('EFFECTS_REVERSE_IMPORT', file, `effect modules cannot depend on CLI adapters: ${ref.specifier}`, ref.line, ref.column));
        }
      }
      for (const unres of refs.unresolved) {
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
          violations.push(stateBoundaryViolation('SRC_SCRIPT_IMPORT', file, `src cannot import scripts/: ${ref.specifier}`, ref.line, ref.column));
        }
      }
    }

    const tp6 = performance.now();
    // Host CLI direct spawns, canonical symbols, capability script, snapshot adapter, helper projection, boss atomicity
    const hostCandidates = hostCliFiles.filter((file) => fastScans.get(file)?.needsHostCliAst);
    const hostViolations: StateBoundaryViolation[] = [];
    checkHostCliDirectSpawns(repoRoot, hostCandidates, getHostAst, hostViolations);
    const tsRevalidateFiles = [...new Set(hostViolations.filter((v) => !astCache.has(v.file)).map((v) => v.file))];
    if (tsRevalidateFiles.length > 0) {
      const revalidateSet = new Set(tsRevalidateFiles);
      for (const v of hostViolations) if (!revalidateSet.has(v.file)) violations.push(v);
      checkHostCliDirectSpawns(repoRoot, tsRevalidateFiles, (f) => getOrParseAst(f, true), violations);
    } else {
      violations.push(...hostViolations);
    }
    const tp7 = performance.now();
    const deferredAstFiles = [...deferredTsAstFiles, ...deferredHostJsFiles];

    const canonicalAsts = layerFileList
      .filter((file) => fastScans.get(file)?.needsCanonicalAst)
      .map((file) => astCache.get(file))
      .filter((ast): ast is AstSourceFile => ast !== undefined);
    checkCanonicalDeclarations(canonicalAsts, violations);
    checkCapabilityScript(astCache.get(CAPABILITY_SCRIPT), violations);
    checkStateSnapshotAdapter(astCache.get(STATE_SNAPSHOT_ADAPTER), violations);
    checkGeneratedCapabilityProjection(repoRoot, violations);
    checkBossCommandAtomicity(astCache.get(BOSS_WRITE_RUN_SOURCE), astCache.get(BOSS_ADVISOR_ROUTE_SOURCE), violations);
    const tp8 = performance.now();

    // Core/plugin/composition tier check
    const tierResolved = await tierPromise;
    const tp9 = performance.now();
    if (prof) {
      console.error(JSON.stringify({
        collectReadMs: Math.round(tp1 - tp0),
        scanFastAndNeedsAstMs: Math.round(tp2 - tp1),
        needsAstFiles: needsAstFiles.length,
        needsAstSample: needsAstFiles.slice(0, 10),
        deferredAstFiles: deferredAstFiles.length,
        deferredAstMs: Math.round(tp4 - tp3),
        awaitTranspileMs: Math.round(tp5 - tp4),
        evalLayerMs: Math.round(tp6 - tp5),
        hostCliMs: Math.round(tp7 - tp6),
        hostCandidates: hostCandidates.length,
        canonAndBossMs: Math.round(tp8 - tp7),
        awaitTierMs: Math.round(tp9 - tp8),
        totalMs: Math.round(tp9 - tp0),
      }));
    }
    if (tierEndpoints.length > 0) {
      if (!tierResolved.ok) {
        const err = tierResolved.error;
        violations.push(stateBoundaryViolation(
          'HARNESS_TIER_AUTHORITY_UNAVAILABLE',
          '.archcontext/model/nodes',
          `core/plugin tiers need the ArchContext model: ${err instanceof Error ? err.message : String(err)}${existsSync(join(repoRoot, 'node_modules')) ? '' : '; node_modules is missing, run `bun install` first'}`,
        ));
      } else if (tierResolved.value) {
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

    void edgeColumnByKey;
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
  readonly tierAuthority?: TierCheckAuthority;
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
  const check = await checkStateBoundaries(repoRoot, input.allowances ?? INTRA_LAYER_CYCLE_ALLOWANCES, input.tierAuthority);
  return finish(toStateBoundariesResult(check));
}
