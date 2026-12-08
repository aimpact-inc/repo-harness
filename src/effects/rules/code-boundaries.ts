import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { codeBoundariesError, codeBoundariesSkipped, describeCodeBoundaries, evaluateCodeBoundaries, pathMatchesPrefix, readCodeBoundariesConfig, resolveRelativeImportPath, type CodeBoundariesImportEdge, type CodeBoundariesProcessCall, type CodeBoundariesResult, type ImportReferenceKind, type RelativeImportResolverFs } from '../../core/ci/code-boundaries';
import { gitSpawnSync } from '../git/runner';
import { readWorkflowPolicyFile } from '../state/policy-file';

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u, UNICODE_ID_START = /^[$_\p{ID_Start}]/u, UNICODE_ID_PART = /^[$\u200C\u200D\p{ID_Continue}]/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']), CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const JSX_SYNTHETIC_RUNTIME_SPECIFIERS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']), VAR_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const BARE_PROCESS_EXECUTION_SINKS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork', '$']);
const BUN_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['spawn', 'Bun.spawn'], ['spawnSync', 'Bun.spawnSync'], ['$', 'Bun.$']]);
const DENO_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['Command', 'Deno.Command']]);
const PROCESS_SINK_MEMBERS: ReadonlyMap<string, string> = new Map([['abort', 'process.abort'], ['chdir', 'process.chdir'], ['exit', 'process.exit'], ['kill', 'process.kill']]);
const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'global', 'self']), SIMPLE_ESCAPES = new Map([['n', '\n'], ['r', '\r'], ['t', '\t'], ['b', '\b'], ['f', '\f'], ['v', '\v']]);
const EXPR_PRECEDING_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default']);
const CONTINUATION_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=', '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>', '+', '-', '*', '/', '%', '**', 'in', 'instanceof', '?']);
const MULTI_CHAR_PUNCTS = ['>>>=', '===', '!==', '<<=', '>>=', '&&=', '||=', '??=', '**=', '>>>', '...', '?.', '=>', '++', '--', '&&', '||', '??', '==', '!=', '<=', '>=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|='] as const;
const OBJ_EXPR_BRACE_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of']);

type TranspilerLoader = 'ts' | 'tsx' | 'jsx';
// Bun runtime accepts `macro: false` to block macro execution during transformSync; bun-types 1.4.4 omits `| false`.
const makeTranspiler = (loader: TranspilerLoader) => new Bun.Transpiler({ loader, trimUnusedImports: false, deadCodeElimination: false, macro: false as unknown as Bun.TranspilerOptions['macro'] });
const TRANSPILERS: Record<TranspilerLoader, Bun.Transpiler> = { ts: makeTranspiler('ts'), tsx: makeTranspiler('tsx'), jsx: makeTranspiler('jsx') };

type TokenKind = 'ident' | 'string' | 'template' | 'template_head' | 'template_middle' | 'template_tail' | 'number' | 'regex' | 'jsx' | 'punct';
interface Token { readonly kind: TokenKind; readonly value: string; readonly line: number; }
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
const isLineTerm = (ch: string): boolean => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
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
function readIdentAt(source: string, start: number): number {
  const firstCp = source.codePointAt(start); if (firstCp === undefined) return start;
  const first = String.fromCodePoint(firstCp); if (!UNICODE_ID_START.test(first)) return start;
  let i = start + first.length;
  for (let ch; i < source.length && UNICODE_ID_PART.test(ch = String.fromCodePoint(source.codePointAt(i)!)); ) i += ch.length;
  return i;
}
function tokenizeJs(source: string, allowJsx: boolean): Token[] {
  const tokens: Token[] = [], length = source.length, parenControlStack: Array<'none' | 'ctrl' | 'for'> = [], braceStack: Array<'obj' | 'expr_block' | 'stmt'> = [], delimStack: Array<'(' | '[' | '{'> = [], ternaryStack: number[] = [0];
  const pendingExprBrace: Array<{ readonly brace: number; readonly paren: number; readonly bracket: number }> = [];
  const braceExitStack: Array<{ depth: number; mode: 'template' | 'jsx_child' | 'jsx_attr'; savedJsxDepth: number }> = [];
  let index = 0, line = 1, braceDepth = 0, parenDepth = 0, bracketDepth = 0, jsxTagDepth = 0, lastParenWasControl = false, lastBraceWasExpr = false, lastColonWasExpr = false, asyncColonExpr = false;
  const advanceLine = (): void => { line += 1; index += source[index] === '\r' && source[index + 1] === '\n' ? 2 : 1; };
  const pushBraceExit = (mode: 'template' | 'jsx_child' | 'jsx_attr'): void => { braceExitStack.push({ depth: braceDepth, mode, savedJsxDepth: jsxTagDepth }); braceStack.push('stmt'); delimStack.push('{'); ternaryStack.push(0); jsxTagDepth = 0; };
  const isForOfKw = (prevPrev: Token | undefined): boolean =>
    parenControlStack[parenControlStack.length - 1] === 'for' && prevPrev !== undefined && (prevPrev.kind === 'ident' || (prevPrev.kind === 'punct' && (prevPrev.value === ']' || prevPrev.value === '}' || prevPrev.value === ')')));
  if (source.startsWith('#!')) { while (index < length && !isLineTerm(source[index]!)) index += 1; if (index < length) advanceLine(); }
  const isExprPred = (p: Token | undefined, pp: Token | undefined, curLine: number, colonExpr: boolean, allowExportDefault: boolean, allowArrow: boolean, commaInObj: boolean): boolean => {
    if (p === undefined) return false;
    if (p.kind === 'template_head' || p.kind === 'template_middle') return true;
    if (p.kind === 'ident') {
      if (isMemberPunct(pp) || (pp?.kind === 'punct' && pp.value === '#')) return false;
      if (OBJ_EXPR_BRACE_KEYWORDS.has(p.value)) return !((p.value === 'return' || p.value === 'yield') && p.line !== curLine) && (p.value !== 'of' || isForOfKw(pp));
      return allowExportDefault && p.value === 'default' && pp?.kind === 'ident' && pp.value === 'export';
    }
    return p.kind === 'punct' && (p.value === '(' || p.value === '[' || (p.value === ',' && !commaInObj) || p.value === '...' || (p.value === ':' && colonExpr) || p.value === '!' || p.value === '~' || (allowArrow && p.value === '=>') || CONTINUATION_OPS.has(p.value));
  };
  const canStartExprLiteral = (prevWasControl: boolean, prevBraceWasExpr: boolean): boolean => {
    const prev = tokens[tokens.length - 1], prevPrev = tokens[tokens.length - 2], prev3 = tokens[tokens.length - 3];
    if (prev === undefined) return true;
    if (prev.kind === 'ident') {
      if (isMemberPunct(prevPrev) || (prevPrev?.kind === 'punct' && prevPrev.value === '#')) return false;
      if (prev.value === 'of') return isForOfKw(prevPrev);
      if (EXPR_PRECEDING_KEYWORDS.has(prev.value) || prev.value === 'break' || prev.value === 'continue' || prev.value === 'debugger') return true;
      return prev.line !== line && prevPrev?.kind === 'ident' && (prevPrev.value === 'break' || prevPrev.value === 'continue') && prevPrev.line === prev.line && !isMemberPunct(prev3) && prev3?.value !== '#';
    }
    if (prev.kind === 'string') return prev.line !== line && prevPrev?.kind === 'ident' && (prevPrev.value === 'import' || prevPrev.value === 'from') && !isMemberPunct(prev3);
    return prev.kind === 'punct' && (prev.value === ')' ? prevWasControl : prev.value === '}' ? !prevBraceWasExpr : prev.value !== ']' && prev.value !== '++' && prev.value !== '--');
  };
  const readJsEscape = (): string => {
    if (++index >= length) return '';
    const ch = source[index]!;
    if (isLineTerm(ch)) { advanceLine(); return ''; }
    const rest = source.slice(index), hex = /^x([0-9A-Fa-f]{2})/.exec(rest) ?? /^u([0-9A-Fa-f]{4})/.exec(rest);
    if (hex) { index += hex[0].length; return String.fromCharCode(parseInt(hex[1]!, 16)); }
    const cp = /^u\{([0-9A-Fa-f]+)\}/.exec(rest);
    if (cp && parseInt(cp[1]!, 16) <= 0x10ffff) { index += cp[0].length; return String.fromCodePoint(parseInt(cp[1]!, 16)); }
    const oct = /^([0-3][0-7]{1,2}|[0-7]{1,2})/.exec(rest);
    if (oct) { index += oct[0].length; return String.fromCharCode(parseInt(oct[1]!, 8)); }
    index += 1; return SIMPLE_ESCAPES.get(ch) ?? ch;
  };
  const readTemplateChunk = (isHead: boolean): void => {
    const startLine = line;
    for (let value = ''; index < length; ) {
      const ch = source[index]!;
      if (ch === '\\') { value += readJsEscape(); continue; }
      if (ch === '`') { index += 1; tokens.push({ kind: isHead ? 'template' : 'template_tail', value, line: startLine }); return; }
      if (ch === '$' && source[index + 1] === '{') { index += 2; tokens.push({ kind: isHead ? 'template_head' : 'template_middle', value, line: startLine }); pushBraceExit('template'); return; }
      if (isLineTerm(ch)) { value += ch === '\r' && source[index + 1] === '\n' ? '\n' : ch; advanceLine(); continue; }
      value += ch; index += 1;
    }
  };
  const skipCommentAt = (p: number): number => {
    if (source.startsWith('//', p)) { for (let e = p + 2; e < length; e += 1) if (isLineTerm(source[e]!)) return e; return length; }
    return source.startsWith('/*', p) ? (source.indexOf('*/', p + 2) < 0 ? length : source.indexOf('*/', p + 2) + 2) : p;
  };
  const skipWs = (p: number): number => { for (let n; p < length; ) if (/\s/.test(source[p]!)) p += 1; else if ((n = skipCommentAt(p)) !== p) p = n; else break; return p; };
  const skipBalanced = (p: number, open: string, close: string): number => {
    let depth = 1;
    for (p += 1; p < length && depth > 0; ) {
      const c = source[p]!;
      if (c === '\'' || c === '"' || c === '`') { p += 1; while (p < length && source[p] !== c) p += source[p] === '\\' ? 2 : 1; p += 1; }
      else if (source.startsWith('//', p) || source.startsWith('/*', p)) p = skipCommentAt(p);
      else if (open === '<' && source.startsWith('=>', p)) p += 2;
      else { if (c === open) depth += 1; else if (c === close) depth -= 1; p += 1; }
    }
    return depth === 0 ? p : -1;
  };
  const readJsxTagNameEnd = (start: number): number => {
    let scan = readIdentAt(source, start); if (scan === start) return start;
    for (let ch; scan < length && ('.:-'.includes(ch = String.fromCodePoint(source.codePointAt(scan)!)) || UNICODE_ID_PART.test(ch)); ) scan += ch.length;
    return scan;
  };
  const hasUnmatchedCloseTag = (startPos: number, tag: string): boolean => {
    if (!tag) return false;
    for (let p = startPos, depth = 0; p < length; p += 1) {
      if (source[p] !== '<') continue;
      if (source[p + 1] === '/') { const ns = skipWs(p + 2), ne = readJsxTagNameEnd(ns), gt = skipWs(ne); if (source[gt] === '>' && source.slice(ns, ne) === tag) { if (depth === 0) return true; depth -= 1; p = gt; } }
      else { const ne = readJsxTagNameEnd(p + 1), after = source[ne] ?? ''; if (source.slice(p + 1, ne) === tag && (after === '>' || after === '/' || after === '<' || /\s/.test(after))) { const end = skipBalanced(p, '<', '>'); if (end > p) { if (!source.startsWith('/>', end - 2)) depth += 1; p = end - 1; } } }
    }
    return false;
  };
  const isTsGenericFuncType = (pos: number): boolean => {
    if (source[pos + 1] === '>' || source[pos + 1] === '/') return false;
    let tp = skipWs(pos + 1);
    for (let m = 0; m < 3; m += 1) { const e = readIdentAt(source, tp), w = source.slice(tp, e); if ((w === 'const' || w === 'in' || w === 'out') && e < length && /\s/.test(source[e]!)) tp = skipWs(e); else break; }
    const idEnd = readIdentAt(source, tp), afterId = skipWs(idEnd), chAfter = source[afterId];
    if (idEnd === tp || !(chAfter === '>' || chAfter === ',' || chAfter === '=' || (afterId > idEnd && source.slice(afterId, readIdentAt(source, afterId)) === 'extends'))) return false;
    const afterGt = skipBalanced(pos, '<', '>'), openParen = afterGt >= 0 ? skipWs(afterGt) : -1, afterParen = openParen >= 0 && source[openParen] === '(' ? skipBalanced(openParen, '(', ')') : -1;
    if (afterParen < 0) return false;
    const afterSig = skipWs(afterParen);
    return (source.startsWith('=>', afterSig) || source[afterSig] === ':') && !hasUnmatchedCloseTag(afterSig, source.slice(pos + 1, readJsxTagNameEnd(pos + 1)));
  };
  const peekJsxTagStart = (pos: number): boolean => {
    if (source[pos + 1] === '>') return true;
    let scan = readJsxTagNameEnd(pos + 1);
    if (scan === pos + 1 || (source[scan] === '<' && (scan = skipBalanced(scan, '<', '>')) < 0)) return false;
    if (source[scan] === '>' || source.startsWith('/>', scan)) return true;
    if (!/\s/.test(source[scan] ?? '')) return false;
    while (scan < length && /\s/.test(source[scan]!)) scan += 1;
    if (source[scan] === '>' || source.startsWith('/>', scan) || source[scan] === '{') return true;
    const attrEnd = readIdentAt(source, scan); return attrEnd > scan && source.slice(scan, attrEnd) !== 'extends';
  };
  const continueJsxOpenTag = (): 'self_closing' | 'opened' | 'in_attr_expr' => {
    for (let angle = 0; index < length; ) {
      const ch = source[index]!;
      if (isLineTerm(ch)) advanceLine();
      else if (ch === '\'' || ch === '"') { for (index += 1; index < length && source[index] !== ch; ) if (isLineTerm(source[index]!)) advanceLine(); else index += 1; if (index < length) index += 1; }
      else if (angle === 0 && ch === '{') { index += 1; pushBraceExit('jsx_attr'); return 'in_attr_expr'; }
      else if (source.startsWith('=>', index)) index += 2;
      else if (ch === '<') { angle += 1; index += 1; } else if (angle > 0 && ch === '>') { angle -= 1; index += 1; }
      else if (source.startsWith('/>', index)) { index += 2; return 'self_closing'; } else if (ch === '>') { index += 1; jsxTagDepth += 1; return 'opened'; }
      else index += 1;
    }
    return 'self_closing';
  };
  const openJsxTag = () => source[index] === '>' ? (index += 1, jsxTagDepth += 1, 'opened' as const) : continueJsxOpenTag();
  const consumeJsxChildren = (): void => {
    while (index < length && jsxTagDepth > 0) {
      const ch = source[index]!;
      if (isLineTerm(ch)) advanceLine();
      else if (ch === '{') { index += 1; pushBraceExit('jsx_child'); return; }
      else if (ch === '<' && source[index + 1] === '/') { for (index += 2; index < length && source[index] !== '>'; ) if (isLineTerm(source[index]!)) advanceLine(); else index += 1; if (index < length) index += 1; if (--jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line }); }
      else if (ch === '<' && peekJsxTagStart(index)) { index += 1; if (openJsxTag() === 'in_attr_expr') return; }
      else index += 1;
    }
  };
  while (index < length) {
    const ch = source[index]!;
    if (isLineTerm(ch)) { advanceLine(); continue; }
    if (/\s/.test(ch) || ch === '\uFEFF') { index += 1; continue; }
    if (source.startsWith('//', index)) { index += 2; while (index < length && !isLineTerm(source[index]!)) index += 1; continue; }
    if (source.startsWith('/*', index)) { for (index += 2; index < length && !source.startsWith('*/', index); ) if (isLineTerm(source[index]!)) advanceLine(); else index += 1; index = Math.min(index + 2, length); continue; }
    const prevWasControl = lastParenWasControl, prevBraceWasExpr = lastBraceWasExpr, prevColonWasExpr = lastColonWasExpr; lastParenWasControl = false; lastBraceWasExpr = false; lastColonWasExpr = false;
    if (ch === '\'' || ch === '"') {
      const startLine = line; let value = '';
      for (index += 1; index < length; ) { const c = source[index]!; if (c === '\\') { value += readJsEscape(); continue; } if (c === ch) { index += 1; break; } if (c === '\n' || c === '\r') { advanceLine(); break; } if (c === '\u2028' || c === '\u2029') line += 1; value += c; index += 1; }
      tokens.push({ kind: 'string', value, line: startLine }); continue;
    }
    if (ch === '`') { index += 1; readTemplateChunk(true); continue; }
    if (allowJsx && ch === '<' && canStartExprLiteral(prevWasControl, prevBraceWasExpr) && !isTsGenericFuncType(index) && peekJsxTagStart(index)) {
      const startLine = line; index += 1; const out = openJsxTag();
      if (out === 'self_closing') tokens.push({ kind: 'jsx', value: '', line: startLine }); else if (out === 'opened') consumeJsxChildren();
      continue;
    }
    if (ch === '/' && canStartExprLiteral(prevWasControl, prevBraceWasExpr)) {
      let scan = index + 1, inClass = false, closed = false;
      for (; scan < length; scan += 1) { const c = source[scan]!; if (isLineTerm(c)) break; if (c === '\\') { scan += 1; continue; } if (c === '[') inClass = true; else if (c === ']') inClass = false; else if (c === '/' && !inClass) { closed = true; for (scan += 1; scan < length && /[A-Za-z]/.test(source[scan]!); scan += 1) { /* flags */ } break; } }
      if (closed) { tokens.push({ kind: 'regex', value: source.slice(index, scan), line }); index = scan; continue; }
    }
    if (ch >= '0' && ch <= '9') { const start = index; for (index += 1; index < length && /[0-9A-Za-z_.]/.test(source[index]!); index += 1) { /* num */ } tokens.push({ kind: 'number', value: source.slice(start, index), line }); continue; }
    const identEnd = readIdentAt(source, index);
    if (identEnd > index) {
      const word = source.slice(index, identEnd);
      if (word === 'async') asyncColonExpr = prevColonWasExpr;
      else if ((word === 'function' || word === 'class') && !isMemberPunct(tokens[tokens.length - 1]) && tokens[tokens.length - 1]?.value !== '#') {
        const useAsync = word === 'function' && tokens[tokens.length - 1]?.kind === 'ident' && tokens[tokens.length - 1]!.value === 'async' && tokens[tokens.length - 1]!.line === line && !isMemberPunct(tokens[tokens.length - 2]);
        const bIdx = tokens.length - 1 - (useAsync ? 1 : 0), commaInObj = delimStack[delimStack.length - 1] === '{' && braceStack[braceStack.length - 1] === 'obj';
        if (isExprPred(tokens[bIdx], tokens[bIdx - 1], line, useAsync ? asyncColonExpr : prevColonWasExpr, false, true, commaInObj)) pendingExprBrace.push({ brace: braceDepth, paren: parenDepth, bracket: bracketDepth });
      }
      tokens.push({ kind: 'ident', value: word, line }); index = identEnd; continue;
    }
    if (ch === '(') {
      const p = tokens[tokens.length - 1], pp = tokens[tokens.length - 2], ppp = tokens[tokens.length - 3];
      const isFor = p?.kind === 'ident' && ((p.value === 'for' && !isMemberPunct(pp) && pp?.value !== '#') || (p.value === 'await' && pp?.kind === 'ident' && pp.value === 'for' && !isMemberPunct(ppp) && ppp?.value !== '#'));
      const isCtrl = !isFor && p?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(p.value) && !isMemberPunct(pp) && pp?.value !== '#';
      parenControlStack.push(isFor ? 'for' : isCtrl ? 'ctrl' : 'none'); delimStack.push('('); parenDepth += 1; ternaryStack.push(0); tokens.push({ kind: 'punct', value: '(', line }); index += 1; continue;
    }
    if (ch === ')') {
      lastParenWasControl = (parenControlStack.pop() ?? 'none') !== 'none'; if (delimStack[delimStack.length - 1] === '(') delimStack.pop(); if (parenDepth > 0) parenDepth -= 1; if (ternaryStack.length > 1) ternaryStack.pop();
      while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.paren > parenDepth) pendingExprBrace.pop();
      tokens.push({ kind: 'punct', value: ')', line }); index += 1; continue;
    }
    if (ch === '{') {
      const p = tokens[tokens.length - 1], pp = tokens[tokens.length - 2], topPend = pendingExprBrace[pendingExprBrace.length - 1];
      const isObj = isExprPred(p, pp, line, prevColonWasExpr, true, false, false);
      const isExprBlk = !isObj && p?.value !== ':' && topPend !== undefined && topPend.brace === braceDepth && topPend.paren === parenDepth && topPend.bracket === bracketDepth;
      if (isExprBlk) pendingExprBrace.pop();
      braceStack.push(isExprBlk ? 'expr_block' : isObj ? 'obj' : 'stmt'); delimStack.push('{'); ternaryStack.push(0); braceDepth += 1; tokens.push({ kind: 'punct', value: '{', line }); index += 1; continue;
    }
    if (ch === '}') {
      const topExit = braceExitStack[braceExitStack.length - 1];
      if (topExit !== undefined && topExit.depth === braceDepth) {
        braceExitStack.pop(); braceStack.pop(); if (delimStack[delimStack.length - 1] === '{') delimStack.pop(); if (ternaryStack.length > 1) ternaryStack.pop(); jsxTagDepth = topExit.savedJsxDepth; index += 1;
        if (topExit.mode === 'template') readTemplateChunk(false); else if (topExit.mode === 'jsx_child') consumeJsxChildren();
        else { const out = continueJsxOpenTag(); if (out === 'self_closing') { if (jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line }); else consumeJsxChildren(); } else if (out === 'opened') consumeJsxChildren(); }
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.brace > braceDepth) pendingExprBrace.pop();
      lastBraceWasExpr = (braceStack.pop() ?? 'stmt') !== 'stmt'; if (delimStack[delimStack.length - 1] === '{') delimStack.pop(); if (ternaryStack.length > 1) ternaryStack.pop(); tokens.push({ kind: 'punct', value: '}', line }); index += 1; continue;
    }
    const multi = MULTI_CHAR_PUNCTS.find((op) => source.startsWith(op, index) && !(op === '?.' && index + 2 < length && source[index + 2]! >= '0' && source[index + 2]! <= '9'));
    const punct = multi ?? String.fromCodePoint(source.codePointAt(index)!);
    if (punct === '[') { delimStack.push('['); bracketDepth += 1; ternaryStack.push(0); }
    else if (punct === ']') { if (delimStack[delimStack.length - 1] === '[') delimStack.pop(); if (bracketDepth > 0) bracketDepth -= 1; if (ternaryStack.length > 1) ternaryStack.pop(); while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.bracket > bracketDepth) pendingExprBrace.pop(); }
    else if (punct === '?') ternaryStack[ternaryStack.length - 1]! += 1;
    else if (punct === ':') { const td = ternaryStack[ternaryStack.length - 1]!; if (td > 0) { ternaryStack[ternaryStack.length - 1] = td - 1; lastColonWasExpr = true; } else lastColonWasExpr = braceStack[braceStack.length - 1] === 'obj'; }
    else if (punct === ';') { if (braceStack[braceStack.length - 1] !== 'obj') ternaryStack[ternaryStack.length - 1] = 0; const topPend = pendingExprBrace[pendingExprBrace.length - 1]; if (topPend !== undefined && topPend.brace === braceDepth && topPend.paren === parenDepth && topPend.bracket === bracketDepth) pendingExprBrace.pop(); }
    tokens.push({ kind: 'punct', value: punct, line }); index += punct.length;
  }
  return tokens;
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
      const source = readFileSync(scannedFiles.get(file)!, 'utf8'), loader = loaderForFile(file), transpiler = TRANSPILERS[loader];
      let scannedByTranspiler, transpiledJs: string;
      try { scannedByTranspiler = transpiler.scanImports(source); transpiledJs = transpiler.transformSync(source); }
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
