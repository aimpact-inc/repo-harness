import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  codeBoundariesError, codeBoundariesSkipped, describeCodeBoundaries, evaluateCodeBoundaries,
  pathMatchesPrefix, readCodeBoundariesConfig, resolveRelativeImportPath,
  type CodeBoundariesImportEdge, type CodeBoundariesProcessCall, type CodeBoundariesResult,
  type ImportReferenceKind, type RelativeImportResolverFs,
} from '../../core/ci/code-boundaries';
import { gitSpawnSync } from '../git/runner';
import { readWorkflowPolicyFile } from '../state/policy-file';

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u, UNICODE_ID_START = /^[$_\p{ID_Start}]/u, UNICODE_ID_PART = /^[$\u200C\u200D\p{ID_Continue}]/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']), CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const JSX_SYNTHETIC_RUNTIME_SPECIFIERS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']), VAR_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const BARE_PROCESS_EXECUTION_SINKS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']);
const BUN_SINK_EXPORTS: ReadonlyMap<string, string> = new Map([['spawn', 'Bun.spawn'], ['spawnSync', 'Bun.spawnSync'], ['$', 'Bun.$']]);
const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([['n', '\n'], ['r', '\r'], ['t', '\t'], ['b', '\b'], ['f', '\f'], ['v', '\v']]);
const EXPR_PRECEDING_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default']);
const BINARY_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=', '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>', '+', '-', '*', '/', '%', '**', 'in', 'instanceof']);
const MULTI_CHAR_PUNCTS = ['>>>=', '===', '!==', '<<=', '>>=', '&&=', '||=', '??=', '**=', '>>>', '...', '?.', '=>', '++', '--', '&&', '||', '??', '==', '!=', '<=', '>=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|='] as const;

type TranspilerLoader = 'ts' | 'tsx' | 'jsx';
// Bun runtime accepts `macro: false` to block macro execution during transformSync; bun-types 1.4.4 omits `| false`.
const makeTranspiler = (loader: TranspilerLoader) =>
  new Bun.Transpiler({ loader, trimUnusedImports: false, deadCodeElimination: false, macro: false as unknown as Bun.TranspilerOptions['macro'] });
const TRANSPILERS: Record<TranspilerLoader, Bun.Transpiler> = { ts: makeTranspiler('ts'), tsx: makeTranspiler('tsx'), jsx: makeTranspiler('jsx') };

type TokenKind = 'ident' | 'string' | 'template' | 'template_head' | 'template_middle' | 'template_tail' | 'number' | 'regex' | 'jsx' | 'punct';
interface Token { readonly kind: TokenKind; readonly value: string; readonly line: number; }
interface ScannedSourceImport { readonly specifier: string; readonly kind: ImportReferenceKind; readonly line: number; }
interface DetectedSinkCall { readonly sinks: readonly string[]; readonly hintKey: string; readonly rank: number; readonly total: number; }
interface RuntimeImportCall { readonly specifier: string; readonly kind: ImportReferenceKind; readonly hintKey?: string; readonly rank?: number; readonly total?: number; }
type BindingSet = ReadonlySet<string>;
interface LocalFnInfo {
  readonly parentScope: Scope; readonly bindName?: string; readonly paramStart: number; readonly paramEnd: number;
  readonly singleParam?: string; readonly bodyStart: number; readonly bodyEnd: number; readonly isBlock: boolean;
  readonly isAsync?: boolean; readonly isGenerator?: boolean;
}
type FnCandidate = LocalFnInfo | null;
interface Scope {
  readonly bindings: Map<string, BindingSet>; readonly fns: Map<string, readonly FnCandidate[]>;
  readonly parent: Scope | null; readonly isVarScope?: boolean; readonly captured?: ReadonlyMap<string, BindingSet>; readonly catchParam?: string;
}
type PathInspection = 'missing' | 'symlink_ancestor' | 'symlink_leaf' | 'file' | 'directory' | 'other';

const EMPTY_BINDING: BindingSet = new Set(), BIND_BUN: BindingSet = new Set(['ns:bun']), BIND_DENO: BindingSet = new Set(['ns:deno']);
const BIND_CHILD_PROCESS: BindingSet = new Set(['ns:child_process']), BIND_MODULE: BindingSet = new Set(['ns:module']), BIND_REQUIRE: BindingSet = new Set(['fn:require']);
const GLOBAL_BINDINGS: ReadonlyMap<string, BindingSet> = new Map<string, BindingSet>([
  ['Bun', BIND_BUN], ['Deno', BIND_DENO], ['globalThis', new Set(['ns:global'])], ['require', BIND_REQUIRE],
  ...[...BARE_PROCESS_EXECUTION_SINKS].map((name): [string, BindingSet] => [name, new Set([`sink:${name}`])]),
]);
const firstErrorLine = (error: unknown): string => error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);
const normalizePosixRelative = (repoRoot: string, absolutePath: string): string => relative(repoRoot, absolutePath).replaceAll('\\', '/');
const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const hasExcludedSegment = (path: string): boolean => path.split('/').some((seg) => IGNORED_DIRECTORY_NAMES.has(seg));
const loaderForFile = (path: string): TranspilerLoader => path.endsWith('.tsx') ? 'tsx' : /\.(?:[cm]?ts)$/u.test(path) ? 'ts' : 'jsx';
const isMemberPunct = (tok: Token | undefined): boolean => tok?.kind === 'punct' && (tok.value === '.' || tok.value === '?.');

function inspectPathWithinRepo(repoRoot: string, repoRelativePath: string): PathInspection {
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
function collectSourceFilesUnderRoot(repoRoot: string, relativeRoot: string, collected: Set<string>): void {
  if (hasExcludedSegment(relativeRoot)) return;
  const kind = inspectPathWithinRepo(repoRoot, relativeRoot);
  if (kind === 'file') { if (SOURCE_FILE_PATTERN.test(relativeRoot)) collected.add(relativeRoot); return; }
  if (kind !== 'directory') return;
  for (const stack = [resolve(repoRoot, relativeRoot)]; stack.length > 0; ) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const abs = resolve(current, entry.name);
      if (entry.isDirectory()) { if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) stack.push(abs); }
      else if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) collected.add(normalizePosixRelative(repoRoot, abs));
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

const canStartExprLiteral = (prev: Token | undefined, prevWasControl: boolean): boolean =>
  prev === undefined ? true : prev.kind === 'ident' ? EXPR_PRECEDING_KEYWORDS.has(prev.value)
    : prev.kind === 'punct' && (prev.value === ')' ? prevWasControl : prev.value !== ']' && prev.value !== '++' && prev.value !== '--');

function tokenizeJs(source: string, allowJsx: boolean): Token[] {
  const tokens: Token[] = [], length = source.length, parenControlStack: boolean[] = [];
  const braceExitStack: Array<{ depth: number; mode: 'template' | 'jsx_child' | 'jsx_attr'; savedJsxDepth: number }> = [];
  let index = 0, line = 1, braceDepth = 0, jsxTagDepth = 0, lastParenWasControl = false;
  if (source.startsWith('#!')) { const nl = source.indexOf('\n'); index = nl < 0 ? length : nl + 1; if (nl >= 0) line += 1; }

  const readJsEscape = (): string => {
    if (++index >= length) return '';
    const ch = source[index]!;
    if (ch === '\r' && source[index + 1] === '\n') { index += 2; line += 1; return ''; }
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') { index += 1; line += 1; return ''; }
    const rest = source.slice(index);
    const hex = /^x([0-9A-Fa-f]{2})/.exec(rest) ?? /^u([0-9A-Fa-f]{4})/.exec(rest);
    if (hex) { index += hex[0].length; return String.fromCharCode(parseInt(hex[1]!, 16)); }
    const cp = /^u\{([0-9A-Fa-f]+)\}/.exec(rest);
    if (cp && parseInt(cp[1]!, 16) <= 0x10ffff) { index += cp[0].length; return String.fromCodePoint(parseInt(cp[1]!, 16)); }
    const oct = /^([0-3][0-7]{1,2}|[0-7]{1,2})/.exec(rest);
    if (oct) { index += oct[0].length; return String.fromCharCode(parseInt(oct[1]!, 8)); }
    index += 1;
    return SIMPLE_ESCAPES.get(ch) ?? ch;
  };

  const readTemplateChunk = (isHead: boolean): void => {
    const startLine = line;
    for (let value = ''; index < length; ) {
      const ch = source[index]!;
      if (ch === '\\') { value += readJsEscape(); continue; }
      if (ch === '`') { index += 1; tokens.push({ kind: isHead ? 'template' : 'template_tail', value, line: startLine }); return; }
      if (ch === '$' && source[index + 1] === '{') {
        index += 2; tokens.push({ kind: isHead ? 'template_head' : 'template_middle', value, line: startLine });
        braceExitStack.push({ depth: braceDepth, mode: 'template', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return;
      }
      if (ch === '\n') line += 1;
      value += ch; index += 1;
    }
  };

  const skipCommentAt = (p: number): number =>
    source.startsWith('//', p) ? (source.indexOf('\n', p + 2) < 0 ? length : source.indexOf('\n', p + 2) + 1)
      : source.startsWith('/*', p) ? (source.indexOf('*/', p + 2) < 0 ? length : source.indexOf('*/', p + 2) + 2) : p;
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
    let scan = readIdentAt(source, start);
    if (scan === start) return start;
    for (let ch; scan < length && ('.:-'.includes(ch = String.fromCodePoint(source.codePointAt(scan)!)) || UNICODE_ID_PART.test(ch)); ) scan += ch.length;
    return scan;
  };
  const hasUnmatchedCloseTag = (startPos: number, tag: string): boolean => {
    if (!tag) return false;
    for (let p = startPos, depth = 0; p < length; p += 1) {
      if (source[p] !== '<') continue;
      if (source[p + 1] === '/') {
        const ns = skipWs(p + 2), ne = readJsxTagNameEnd(ns), gt = skipWs(ne);
        if (source[gt] === '>' && source.slice(ns, ne) === tag) { if (depth === 0) return true; depth -= 1; p = gt; }
      } else {
        const ne = readJsxTagNameEnd(p + 1), after = source[ne] ?? '';
        if (source.slice(p + 1, ne) === tag && (after === '>' || after === '/' || after === '<' || /\s/.test(after))) {
          const end = skipBalanced(p, '<', '>');
          if (end > p) { if (!source.startsWith('/>', end - 2)) depth += 1; p = end - 1; }
        }
      }
    }
    return false;
  };

  const isTsGenericFuncType = (pos: number): boolean => {
    if (source[pos + 1] === '>' || source[pos + 1] === '/') return false;
    let tp = skipWs(pos + 1);
    for (let m = 0; m < 3; m += 1) {
      const e = readIdentAt(source, tp), w = source.slice(tp, e);
      if ((w === 'const' || w === 'in' || w === 'out') && e < length && /\s/.test(source[e]!)) tp = skipWs(e); else break;
    }
    const idEnd = readIdentAt(source, tp), afterId = skipWs(idEnd), chAfter = source[afterId];
    if (idEnd === tp || !(chAfter === '>' || chAfter === ',' || chAfter === '=' || (afterId > idEnd && source.slice(afterId, readIdentAt(source, afterId)) === 'extends'))) return false;
    const afterGt = skipBalanced(pos, '<', '>'), openParen = afterGt >= 0 ? skipWs(afterGt) : -1;
    const afterParen = openParen >= 0 && source[openParen] === '(' ? skipBalanced(openParen, '(', ')') : -1;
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
    const attrEnd = readIdentAt(source, scan);
    return attrEnd > scan && source.slice(scan, attrEnd) !== 'extends';
  };
  const continueJsxOpenTag = (): 'self_closing' | 'opened' | 'in_attr_expr' => {
    for (let angle = 0; index < length; ) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; }
      else if (ch === '\'' || ch === '"') { for (index += 1; index < length && source[index] !== ch; index += 1) if (source[index] === '\n') line += 1; if (index < length) index += 1; }
      else if (angle === 0 && ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_attr', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return 'in_attr_expr'; }
      else if (source.startsWith('=>', index)) index += 2;
      else if (ch === '<') { angle += 1; index += 1; }
      else if (angle > 0 && ch === '>') { angle -= 1; index += 1; }
      else if (source.startsWith('/>', index)) { index += 2; return 'self_closing'; }
      else if (ch === '>') { index += 1; jsxTagDepth += 1; return 'opened'; }
      else index += 1;
    }
    return 'self_closing';
  };
  const openJsxTag = () => source[index] === '>' ? (index += 1, jsxTagDepth += 1, 'opened' as const) : continueJsxOpenTag();

  const consumeJsxChildren = (): void => {
    while (index < length && jsxTagDepth > 0) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; }
      else if (ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_child', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return; }
      else if (ch === '<' && source[index + 1] === '/') {
        for (index += 2; index < length && source[index] !== '>'; index += 1) if (source[index] === '\n') line += 1;
        if (index < length) index += 1;
        if (--jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line });
      } else if (ch === '<' && peekJsxTagStart(index)) { index += 1; if (openJsxTag() === 'in_attr_expr') return; }
      else index += 1;
    }
  };

  while (index < length) {
    const ch = source[index]!;
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') { line += 1; index += 1; continue; }
    if (/\s/.test(ch) || ch === '\uFEFF') { index += 1; continue; }
    if (source.startsWith('//', index)) { index += 2; while (index < length && source[index] !== '\n') index += 1; continue; }
    if (source.startsWith('/*', index)) { for (index += 2; index < length && !source.startsWith('*/', index); index += 1) if (source[index] === '\n') line += 1; index = Math.min(index + 2, length); continue; }
    const prevWasControl = lastParenWasControl; lastParenWasControl = false;

    if (ch === '\'' || ch === '"') {
      const startLine = line; let value = '';
      for (index += 1; index < length; ) {
        const c = source[index]!;
        if (c === '\\') { value += readJsEscape(); continue; }
        if (c === ch) { index += 1; break; }
        if (c === '\n') { line += 1; index += 1; break; }
        value += c; index += 1;
      }
      tokens.push({ kind: 'string', value, line: startLine }); continue;
    }
    if (ch === '`') { index += 1; readTemplateChunk(true); continue; }
    if (allowJsx && ch === '<' && canStartExprLiteral(tokens[tokens.length - 1], prevWasControl) && !isTsGenericFuncType(index) && peekJsxTagStart(index)) {
      const startLine = line; index += 1; const out = openJsxTag();
      if (out === 'self_closing') tokens.push({ kind: 'jsx', value: '', line: startLine }); else if (out === 'opened') consumeJsxChildren();
      continue;
    }
    if (ch === '/' && canStartExprLiteral(tokens[tokens.length - 1], prevWasControl)) {
      let scan = index + 1, inClass = false, closed = false;
      for (; scan < length; scan += 1) {
        const c = source[scan]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { scan += 1; continue; }
        if (c === '[') inClass = true; else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; for (scan += 1; scan < length && /[A-Za-z]/.test(source[scan]!); scan += 1) { /* flags */ } break; }
      }
      if (closed) { tokens.push({ kind: 'regex', value: source.slice(index, scan), line }); index = scan; continue; }
    }
    if (ch >= '0' && ch <= '9') { const start = index; for (index += 1; index < length && /[0-9A-Za-z_.]/.test(source[index]!); index += 1) { /* num */ } tokens.push({ kind: 'number', value: source.slice(start, index), line }); continue; }
    const identEnd = readIdentAt(source, index);
    if (identEnd > index) { tokens.push({ kind: 'ident', value: source.slice(index, identEnd), line }); index = identEnd; continue; }
    if (ch === '(') { const p = tokens[tokens.length - 1]; parenControlStack.push(p?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(p.value) && !isMemberPunct(tokens[tokens.length - 2])); tokens.push({ kind: 'punct', value: '(', line }); index += 1; continue; }
    if (ch === ')') { lastParenWasControl = parenControlStack.pop() ?? false; tokens.push({ kind: 'punct', value: ')', line }); index += 1; continue; }
    if (ch === '{') { braceDepth += 1; tokens.push({ kind: 'punct', value: '{', line }); index += 1; continue; }
    if (ch === '}') {
      const topExit = braceExitStack[braceExitStack.length - 1];
      if (topExit !== undefined && topExit.depth === braceDepth) {
        braceExitStack.pop(); jsxTagDepth = topExit.savedJsxDepth; index += 1;
        if (topExit.mode === 'template') readTemplateChunk(false);
        else if (topExit.mode === 'jsx_child') consumeJsxChildren();
        else { const out = continueJsxOpenTag(); if (out === 'self_closing') { if (jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line }); else consumeJsxChildren(); } else if (out === 'opened') consumeJsxChildren(); }
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      tokens.push({ kind: 'punct', value: '}', line }); index += 1; continue;
    }
    const multi = MULTI_CHAR_PUNCTS.find((op) => source.startsWith(op, index) && !(op === '?.' && index + 2 < length && source[index + 2]! >= '0' && source[index + 2]! <= '9'));
    const punct = multi ?? String.fromCodePoint(source.codePointAt(index)!);
    tokens.push({ kind: 'punct', value: punct, line }); index += punct.length;
  }
  return tokens;
}

function isCallSite(tokens: readonly Token[], idx: number): boolean {
  let j = idx + 1;
  while (j < tokens.length && tokens[j]!.kind === 'punct') {
    const v = tokens[j]!.value;
    if (v === '!' || v === '?.' || v === ')') { j += 1; continue; }
    if (v !== '<') break;
    for (let d = 1; ++j < tokens.length && d > 0; ) if (tokens[j]!.kind === 'punct') { if (tokens[j]!.value === '<') d += 1; else if (tokens[j]!.value === '>') d -= 1; }
  }
  const target = tokens[j], prev = tokens[idx - 1];
  if (target?.kind === 'template' || target?.kind === 'template_head') return true;
  if (target?.kind !== 'punct' || target.value !== '(') return false;
  if ((prev?.kind === 'ident' && prev.value === 'function') || (prev?.kind === 'punct' && prev.value === '*' && tokens[idx - 2]?.value === 'function')) return false;
  let k = j + 1;
  for (let d = 1; k < tokens.length && d > 0; k += 1) if (tokens[k]!.kind === 'punct') { if (tokens[k]!.value === '(') d += 1; else if (tokens[k]!.value === ')') d -= 1; }
  return !(tokens[k]?.kind === 'punct' && tokens[k]!.value === '{');
}

function extractSourceImportsAndLineHints(tokens: readonly Token[]): { readonly imports: readonly ScannedSourceImport[]; readonly lineHints: ReadonlyMap<string, number[]> } {
  const imports: ScannedSourceImport[] = [], lineHints = new Map<string, number[]>(), skipIndices = new Set<number>();
  const pushHint = (key: string, lineNo: number): void => { const b = lineHints.get(key); if (b) b.push(lineNo); else lineHints.set(key, [lineNo]); };
  const recvBefore = (r: number, allowOpt: boolean): string => {
    if (allowOpt && tokens[r]?.kind === 'punct' && tokens[r]!.value === '?.') r -= 1;
    while (tokens[r]?.kind === 'punct' && tokens[r]!.value === '!') r -= 1;
    return tokens[r]?.kind === 'ident' ? tokens[r]!.value : '';
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!, prev = tokens[i - 1], isMember = isMemberPunct(prev);
    if (tok.kind === 'ident' && tok.value === 'import' && !isMember) {
      const next = tokens[i + 1];
      if (next?.kind === 'string') imports.push({ specifier: next.value, kind: 'import-statement', line: tok.line });
      else if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2], after = tokens[i + 3];
        if ((arg?.kind === 'string' || arg?.kind === 'template') && after?.kind === 'punct' && (after.value === ')' || after.value === ',')) imports.push({ specifier: arg.value, kind: 'dynamic-import', line: tok.line });
      } else {
        const isTypeOnly = next?.kind === 'ident' && next.value === 'type' && tokens[i + 2]?.value !== 'from' && tokens[i + 2]?.value !== ',';
        for (let j = i + 1, brace = 0; j < tokens.length; j += 1) {
          const cur = tokens[j]!; skipIndices.add(j);
          if (cur.kind === 'ident' && cur.value === 'from' && brace === 0 && tokens[j + 1]?.kind === 'string') { imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line }); break; }
          if (cur.kind === 'punct' && cur.value === '{') brace += 1;
          else if (cur.kind === 'punct' && cur.value === '}') { if (brace === 0) break; brace -= 1; }
          else if (!(cur.kind === 'ident' || (cur.kind === 'punct' && (cur.value === ',' || cur.value === '*')) || (brace > 0 && cur.kind === 'string'))) break;
        }
      }
    } else if (tok.kind === 'ident' && tok.value === 'export' && !isMember) {
      let j = i + 1; const isTypeOnly = tokens[j]?.kind === 'ident' && tokens[j]!.value === 'type'; if (isTypeOnly) j += 1;
      if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '*') {
        j += 1; if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'as' && (tokens[j + 1]?.kind === 'ident' || tokens[j + 1]?.kind === 'string')) j += 2;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
      } else if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '{') {
        let valid = true;
        for (j += 1; j < tokens.length; j += 1) { const c = tokens[j]!; if (c.kind === 'punct' && c.value === '}') { j += 1; break; } if (!(c.kind === 'ident' || c.kind === 'string' || (c.kind === 'punct' && c.value === ','))) { valid = false; break; } }
        if (valid && tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
      }
    }
    if (!skipIndices.has(i)) {
      const nextTok = tokens[i + 1];
      if (tok.kind === 'ident') {
        if (isMember) { const base = `mem:${recvBefore(i - 2, false)}.${tok.value}`; if (isCallSite(tokens, i)) pushHint(`call:${base}`, tok.line); pushHint(base, tok.line); }
        else {
          if (isCallSite(tokens, i)) pushHint(`call:id:${tok.value}`, tok.line);
          if (!(prev?.kind === 'ident' && (prev.value === 'function' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'class')) && !(nextTok?.kind === 'punct' && (nextTok.value === ':' || nextTok.value === '='))) pushHint(`id:${tok.value}`, tok.line);
        }
      } else if ((tok.kind === 'string' || tok.kind === 'template') && prev?.kind === 'punct' && prev.value === '[') {
        const base = `key:${recvBefore(i - 2, true)}.${tok.value}`;
        if (isCallSite(tokens, i + 1)) pushHint(`call:${base}`, tok.line);
        pushHint(base, tok.line);
      }
    }
  }
  return { imports, lineHints };
}

const mergeBinding = (a: BindingSet, b: BindingSet): BindingSet => a.size === 0 ? b : b.size === 0 ? a : a === b ? a : new Set([...a, ...b]);
const mergeFns = (a?: readonly FnCandidate[], b?: readonly FnCandidate[]): readonly FnCandidate[] | undefined =>
  !a?.length ? (b?.length ? b : undefined) : !b?.length ? a : [...a, ...b.filter((fn) => !a.some((x) => (x?.bodyStart ?? -1) === (fn?.bodyStart ?? -1)))];
const combineFns = (a?: readonly FnCandidate[], b?: readonly FnCandidate[]): readonly FnCandidate[] | undefined =>
  !a?.length && !b?.length ? undefined : mergeFns(a?.length ? a : [null], b?.length ? b : [null]);
const makeScope = (parent: Scope | null, isVarScope = false, captured?: ReadonlyMap<string, BindingSet>, catchParam?: string): Scope => ({ bindings: new Map(), fns: new Map(), parent, isVarScope, captured, catchParam });
const varTargetScope = (scope: Scope, name: string): Scope => { for (let c: Scope | null = scope; c !== null; c = c.parent) if (c.catchParam === name || c.isVarScope) return c; return scope; };
const moduleNamespaceBinding = (spec: string): BindingSet => spec === 'bun' ? BIND_BUN : spec === 'child_process' || spec === 'node:child_process' ? BIND_CHILD_PROCESS : spec === 'module' || spec === 'node:module' ? BIND_MODULE : EMPTY_BINDING;

function memberBinding(base: BindingSet, prop: string): BindingSet {
  if (base.size === 0) return EMPTY_BINDING;
  let out: Set<string> | null = null;
  const add = (tag: string): void => { (out ??= new Set()).add(tag); };
  for (const tag of base) {
    if (tag === 'ns:bun') { const s = BUN_SINK_EXPORTS.get(prop); if (s) add(`sink:${s}`); }
    else if (tag === 'ns:deno') { if (prop === 'Command') add('sink:Deno.Command'); }
    else if (tag === 'ns:child_process') { if (BARE_PROCESS_EXECUTION_SINKS.has(prop)) add(`sink:${prop}`); }
    else if (tag === 'ns:module') { if (prop === 'createRequire') add('fn:createRequire'); }
    else if (tag === 'ns:global') { if (prop === 'Bun') add('ns:bun'); else if (prop === 'Deno') add('ns:deno'); else if (BARE_PROCESS_EXECUTION_SINKS.has(prop)) add(`sink:${prop}`); }
  }
  return out ?? EMPTY_BINDING;
}
function lookupScope(scope: Scope, name: string): BindingSet {
  let extra: BindingSet = EMPTY_BINDING;
  for (let c: Scope | null = scope; c !== null; c = c.parent) {
    const f = c.bindings.get(name); if (f !== undefined) return mergeBinding(f, extra);
    const cap = c.captured?.get(name); if (cap !== undefined) extra = mergeBinding(extra, cap);
  }
  const g = GLOBAL_BINDINGS.get(name); return g !== undefined ? mergeBinding(g, extra) : extra;
}
function lookupFns(scope: Scope, name: string): readonly FnCandidate[] | undefined {
  for (let c: Scope | null = scope; c !== null; c = c.parent) { const f = c.fns.get(name); if (f !== undefined) return f; if (c.bindings.has(name)) return undefined; }
  return undefined;
}
function captureBindings(scope: Scope): ReadonlyMap<string, BindingSet> | undefined {
  const seen = new Set<string>(); let captured: Map<string, BindingSet> | undefined;
  for (let c: Scope | null = scope; c !== null; c = c.parent) {
    for (const [k, v] of c.bindings) if (!seen.has(k)) { seen.add(k); if (v.size > 0) (captured ??= new Map()).set(k, v); }
    if (c.captured) for (const [k, v] of c.captured) if (!seen.has(k) && v.size > 0) (captured ??= new Map()).set(k, mergeBinding(captured?.get(k) ?? EMPTY_BINDING, v));
  }
  return captured;
}

/** Syntax-directed scope & expression analyzer over clean ES JS from `Bun.Transpiler#transformSync`. */
function analyzeTranspiledJs(jsCode: string, collectProcessCalls: boolean): { readonly runtimeImports: readonly RuntimeImportCall[]; readonly processCalls: readonly DetectedSinkCall[] } {
  const tokens = tokenizeJs(jsCode, false);
  const staticImports: RuntimeImportCall[] = [];
  const runtimeCallByToken = new Map<number, { readonly specifier: string; readonly kind: ImportReferenceKind; readonly hintKey: string; readonly rankToken: number }>();
  const emittedSinks = new Map<number, { readonly sinks: Set<string>; readonly hintKey: string; readonly rankToken: number }>();
  const allCallTokens = new Map<string, Set<number>>(), preParsedImports = new Map<number, number>(), activeFns = new Set<number>();
  const deferredBodies: Array<{ readonly scope: Scope; readonly start: number; readonly end: number }> = [];
  let pos = 0, limit = tokens.length, weakDepth = 0, inlineCount = 0, awaitingTopCall = false, inUnawaitedAsync = false;
  let activeRootScope: Scope | null = null, currentReturn: ExprVal | null = null, bindMode: 'decl' | 'assign' | 'var' | 'param' = 'decl';
  let activeExitSnapshots: ScopeSnapshot[] | null = null, inlineSnapRoots: readonly (Scope | null | undefined)[] = [];

  type ExprVal = { readonly binding: BindingSet; readonly hintKey: string; readonly recv: string; readonly identName?: string; readonly elements?: readonly ExprVal[]; readonly fns?: readonly FnCandidate[]; readonly chainedToken?: number };
  const NONE: ExprVal = { binding: EMPTY_BINDING, hintKey: '', recv: '' }, UNSET_RETURN: ExprVal = { binding: EMPTY_BINDING, hintKey: '', recv: '' };
  type ScopeSnapshot = Map<Scope, { readonly b: Map<string, BindingSet>; readonly f: Map<string, readonly FnCandidate[]> }>;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const isPunct = (v: string, offset = 0): boolean => peek(offset)?.kind === 'punct' && peek(offset)!.value === v;
  const isIdent = (v: string, offset = 0): boolean => peek(offset)?.kind === 'ident' && peek(offset)!.value === v;
  const matchClose = (openVal: string, closeVal: string, start = pos): number => {
    for (let i = start, d = 0; i < limit; i += 1) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && t.value === openVal) d += 1;
      else if (t.kind === 'punct' && t.value === closeVal && --d === 0) return i;
    }
    return limit;
  };
  const withBound = <T>(bound: number, fn: () => T): T => { const prev = limit; limit = bound; try { return fn(); } finally { limit = prev; } };
  const withBindMode = <T>(mode: 'decl' | 'assign' | 'var' | 'param', fn: () => T): T => { const prev = bindMode; bindMode = mode; try { return fn(); } finally { bindMode = prev; } };
  const inDelimited = (open: string, close: string, fn: () => void): void => { const c = matchClose(open, close); pos += 1; withBound(c, fn); pos = Math.min(c + 1, limit); };
  const snapshotScopes = (...roots: Array<Scope | null | undefined>): ScopeSnapshot => {
    const s: ScopeSnapshot = new Map();
    for (const root of roots) for (let c: Scope | null = root ?? null; c !== null && !s.has(c); c = c.parent) s.set(c, { b: new Map(c.bindings), f: new Map(c.fns) });
    return s;
  };
  const restoreScopes = (snap: ScopeSnapshot): void => { for (const [s, sv] of snap) { s.bindings.clear(); for (const [k, v] of sv.b) s.bindings.set(k, v); s.fns.clear(); for (const [k, v] of sv.f) s.fns.set(k, v); } };
  const mergeScopes = (snap: ScopeSnapshot): void => {
    for (const [s, sv] of snap) {
      for (const k of new Set([...s.bindings.keys(), ...sv.b.keys()])) {
        const curB = s.bindings.get(k), snapB = sv.b.get(k);
        if (curB !== undefined && snapB !== undefined) s.bindings.set(k, mergeBinding(curB, snapB));
        else if (snapB !== undefined) s.bindings.set(k, snapB);
        const cf = combineFns(s.fns.get(k), sv.f.get(k));
        if (cf) s.fns.set(k, cf);
      }
    }
  };
  const isInsideActiveRoot = (target: Scope): boolean => { if (activeRootScope === null) return true; for (let c: Scope | null = target; c !== null; c = c.parent) if (c === activeRootScope) return true; return false; };
  const writeBinding = (target: Scope, name: string, binding: BindingSet, fns: readonly FnCandidate[] | undefined, weak: boolean): void => {
    const prev = target.bindings.get(name), isWeak = weak || weakDepth > 0 || !isInsideActiveRoot(target);
    target.bindings.set(name, isWeak && prev !== undefined ? mergeBinding(prev, binding) : binding);
    const nextFns = isWeak ? (prev !== undefined ? combineFns(target.fns.get(name), fns) : fns) : fns;
    if (nextFns?.length) target.fns.set(name, nextFns); else if (!isWeak) target.fns.delete(name);
  };
  const updateScopeBinding = (scope: Scope, name: string, binding: BindingSet, weak = false, fns?: readonly FnCandidate[]): void => {
    for (let c: Scope | null = scope; c !== null; c = c.parent) if (c.bindings.has(name)) { writeBinding(c, name, binding, fns, weak); return; }
  };
  const recordCallToken = (hintKey: string, tokIdx: number): void => { if (!hintKey) return; let s = allCallTokens.get(hintKey); if (!s) allCallTokens.set(hintKey, s = new Set()); s.add(tokIdx); };
  const emitSinkCalls = (binding: BindingSet, hintKey: string, tokIdx: number, rankToken = tokIdx): void => {
    if (!collectProcessCalls || binding.size === 0) return;
    let entry = emittedSinks.get(tokIdx);
    for (const tag of binding) if (tag.startsWith('sink:')) { if (!entry) emittedSinks.set(tokIdx, entry = { sinks: new Set(), hintKey, rankToken }); entry.sinks.add(tag.slice(5)); }
  };
  const scanExprSpan = (scope: Scope): void => { while (pos < limit) { const b = pos; parseExpression(scope, true); if (pos === b) pos += 1; } };
  const collectArgExprs = (scope: Scope): ExprVal[] => {
    const args: ExprVal[] = [];
    while (pos < limit) { const b = pos; if (isPunct(',')) { pos += 1; continue; } if (isPunct('...')) pos += 1; args.push(parseExpression(scope, false)); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; }
    return args;
  };
  const combineExpr = (a: ExprVal, b: ExprVal, preferB: boolean): ExprVal => ({
    binding: mergeBinding(a.binding, b.binding), hintKey: preferB ? (b.binding.size > 0 ? b.hintKey : a.hintKey) : (a.binding.size > 0 ? a.hintKey : b.hintKey), recv: '', fns: combineFns(a.fns, b.fns),
  });

  const bindPattern = (scope: Scope, src: ExprVal, nested = false): void => {
    const isRest = isPunct('...'); if (isRest) pos += 1;
    const tok = peek(); if (!tok || pos >= limit) return;
    const evalDef = (cond: boolean): ExprVal => {
      const pre = cond ? snapshotScopes(scope) : null;
      const v = withBindMode('decl', () => parseExpression(scope, false));
      if (pre !== null) mergeScopes(pre);
      return v;
    };
    const assignOrSet = (name: string, b: BindingSet, fns?: readonly FnCandidate[]): void => {
      if (bindMode === 'assign') updateScopeBinding(scope, name, b, false, fns);
      else if (bindMode === 'var') writeBinding(varTargetScope(scope, name), name, b, fns, false);
      else { scope.bindings.set(name, b); if (fns?.length) scope.fns.set(name, fns); else scope.fns.delete(name); }
    };
    if (tok.kind === 'ident') {
      if (bindMode === 'assign' && (isPunct('.', 1) || isPunct('[', 1))) { withBindMode('decl', () => { parseMemberChain(scope, false); if (pos < limit && isPunct('=')) { pos += 1; evalDef(true); } }); return; }
      pos += 1; let effB = src.binding, effFns = src.fns;
      if (pos < limit && isPunct('=')) { pos += 1; const isDef = nested || bindMode === 'param', def = evalDef(isDef); effB = mergeBinding(effB, def.binding); effFns = isDef ? combineFns(effFns, def.fns) : def.fns; }
      assignOrSet(tok.value, effB, effFns); return;
    }
    if (!isPunct('{') && !isPunct('[')) return;
    const isObj = isPunct('{'), close = matchClose(isObj ? '{' : '[', isObj ? '}' : ']');
    let effB = src.binding, effElems = src.elements, afterDef = -1;
    if (close + 1 < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') {
      const saved = pos; pos = close + 2; const def = evalDef(nested || bindMode === 'param'); afterDef = pos; pos = saved;
      effB = mergeBinding(effB, def.binding); effElems = def.elements ?? effElems;
    }
    if (isObj) {
      inDelimited('{', '}', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct('...')) { pos += 1; bindPattern(scope, NONE, true); }
          else {
            let propName: string | null = null;
            if (isPunct('[')) {
              const cb = matchClose('[', ']');
              if (cb === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template')) propName = tokens[pos + 1]!.value;
              inDelimited('[', ']', () => withBindMode('decl', () => scanExprSpan(scope)));
            } else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') { propName = peek()!.value; pos += 1; }
            else { pos += 1; continue; }
            const member = propName !== null ? memberBinding(effB, propName) : EMPTY_BINDING;
            if (isPunct(':')) { pos += 1; bindPattern(scope, { ...NONE, binding: member }, true); }
            else if (propName !== null) {
              let mb = member, mf: readonly FnCandidate[] | undefined;
              if (isPunct('=')) { pos += 1; const def = evalDef(true); mb = mergeBinding(mb, def.binding); mf = combineFns(undefined, def.fns); }
              assignOrSet(propName, mb, mf);
            }
          }
          if (isPunct('=')) { pos += 1; evalDef(true); }
          if (isPunct(',')) pos += 1;
          if (pos === b) pos += 1;
        }
      });
    } else {
      inDelimited('[', ']', () => {
        for (let elemIdx = 0; pos < limit; ) {
          const b = pos;
          if (isPunct(',')) { pos += 1; elemIdx += 1; continue; }
          bindPattern(scope, isRest ? NONE : (effElems?.[elemIdx] ?? NONE), true);
          elemIdx += 1;
          if (isPunct('=')) { pos += 1; evalDef(true); }
          if (isPunct(',')) pos += 1;
          if (pos === b) pos += 1;
        }
      });
    }
    if (afterDef >= 0) pos = afterDef;
  };

  const bindParams = (fnScope: Scope, fnInfo: LocalFnInfo, args?: readonly ExprVal[]): void => {
    if (fnInfo.bindName) fnScope.bindings.set(fnInfo.bindName, EMPTY_BINDING);
    if (fnInfo.singleParam !== undefined) { const a = args?.[0]; fnScope.bindings.set(fnInfo.singleParam, a?.binding ?? EMPTY_BINDING); if (a?.fns) fnScope.fns.set(fnInfo.singleParam, a.fns); return; }
    if (fnInfo.paramStart < 0) return;
    const savedPos = pos;
    withBound(fnInfo.paramEnd, () => withBindMode('param', () => {
      pos = fnInfo.paramStart;
      for (let argIdx = 0; pos < limit; argIdx += 1) { const b = pos; bindPattern(fnScope, args?.[argIdx] ?? NONE); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; }
    }));
    pos = savedPos;
  };

  const deferFunction = (parentScope: Scope, bindName?: string, singleParam?: string, isAsync = false, isGenerator = false): LocalFnInfo => {
    let paramStart = -1, paramEnd = -1;
    if (singleParam === undefined && isPunct('(')) { paramStart = pos + 1; paramEnd = matchClose('(', ')'); pos = Math.min(paramEnd + 1, limit); }
    if (isPunct('=>')) pos += 1;
    const isBlock = isPunct('{'), fnScope = makeScope(parentScope, true, captureBindings(parentScope));
    const snap = snapshotScopes(parentScope, ...inlineSnapRoots), prevRoot = activeRootScope, prevRet = currentReturn, prevExit = activeExitSnapshots, prevAsync = inUnawaitedAsync;
    activeRootScope = fnScope; currentReturn = null; activeExitSnapshots = null; inUnawaitedAsync = false;
    try {
      if (isBlock) {
        const close = matchClose('{', '}'), bodyStart = pos + 1; pos = Math.min(close + 1, limit);
        const info: LocalFnInfo = { parentScope, bindName, paramStart, paramEnd, singleParam, bodyStart, bodyEnd: close, isBlock: true, isAsync, isGenerator };
        bindParams(fnScope, info); deferredBodies.push({ scope: fnScope, start: bodyStart, end: close }); return info;
      }
      const bodyStart = pos, stub: LocalFnInfo = { parentScope, bindName, paramStart, paramEnd, singleParam, bodyStart, bodyEnd: pos, isBlock: false, isAsync, isGenerator };
      bindParams(fnScope, stub); parseExpression(fnScope, false);
      return { ...stub, bodyEnd: pos };
    } finally { restoreScopes(snap); activeRootScope = prevRoot; currentReturn = prevRet; activeExitSnapshots = prevExit; inUnawaitedAsync = prevAsync; }
  };

  const invokeLocalFn = (fnInfo: LocalFnInfo, args: readonly ExprVal[], callerScope: Scope, isAwaited: boolean): ExprVal => {
    if (fnInfo.isGenerator || activeFns.has(fnInfo.bodyStart) || activeFns.size >= 4 || inlineCount >= 64) return NONE;
    activeFns.add(fnInfo.bodyStart); inlineCount += 1;
    const savedPos = pos, prevRet = currentReturn, prevExit = activeExitSnapshots, prevRoots = inlineSnapRoots, prevAsync = inUnawaitedAsync;
    const callScope = makeScope(fnInfo.parentScope, true, captureBindings(fnInfo.parentScope)), exitSnaps: ScopeSnapshot[] = [];
    let ret: ExprVal = NONE;
    activeExitSnapshots = exitSnaps; inlineSnapRoots = [callerScope, fnInfo.parentScope]; inUnawaitedAsync = Boolean(fnInfo.isAsync && !isAwaited);
    try {
      bindParams(callScope, fnInfo, args);
      if (fnInfo.isBlock) { currentReturn = UNSET_RETURN; parseStatementList(callScope, fnInfo.bodyStart, fnInfo.bodyEnd); ret = currentReturn === UNSET_RETURN ? NONE : currentReturn; }
      else { currentReturn = null; withBound(fnInfo.bodyEnd, () => { pos = fnInfo.bodyStart; ret = parseExpression(callScope, false); }); }
      for (const snap of exitSnaps) mergeScopes(snap);
    } finally { pos = savedPos; currentReturn = prevRet; activeExitSnapshots = prevExit; inlineSnapRoots = prevRoots; inUnawaitedAsync = prevAsync; activeFns.delete(fnInfo.bodyStart); }
    return fnInfo.isAsync && !isAwaited ? NONE : ret;
  };

  const skipMemberModifiers = (allowStatic: boolean): boolean => {
    let sawStatic = false;
    while (pos < limit) {
      if (isPunct('*')) { pos += 1; continue; }
      const isStatic = allowStatic && isIdent('static'), isMod = isStatic || isIdent('async') || isIdent('get') || isIdent('set');
      if (!isMod || isPunct('(', 1) || isPunct('=', 1) || isPunct(';', 1) || isPunct('}', 1) || isPunct(':', 1) || isPunct(',', 1)) break;
      if (isIdent('async') && peek(1) !== undefined && peek(1)!.line !== peek()!.line) break;
      if (isStatic) sawStatic = true;
      pos += 1;
    }
    return sawStatic;
  };

  const parseClassBody = (parentScope: Scope): void => {
    if (isIdent('extends')) { pos += 1; parseExpression(parentScope, false); }
    if (!isPunct('{')) return;
    inDelimited('{', '}', () => {
      while (pos < limit) {
        const b = pos; if (isPunct(';')) { pos += 1; continue; }
        if (isIdent('static') && isPunct('{', 1)) { pos += 1; const sb = matchClose('{', '}'); deferredBodies.push({ scope: makeScope(parentScope, true, captureBindings(parentScope)), start: pos + 1, end: sb }); pos = Math.min(sb + 1, limit); continue; }
        const isStatic = skipMemberModifiers(true);
        if (isPunct('[')) inDelimited('[', ']', () => scanExprSpan(parentScope));
        else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number' || isPunct('#')) { if (isPunct('#')) pos += 1; if (pos < limit) pos += 1; }
        else { pos += 1; continue; }
        if (isPunct('(')) deferFunction(parentScope);
        else if (isPunct('=')) { pos += 1; const snap = isStatic ? null : snapshotScopes(parentScope, ...inlineSnapRoots); try { parseExpression(parentScope, false); } finally { if (snap) restoreScopes(snap); } }
        if (pos === b) pos += 1;
      }
    });
  };

  const isArrowStart = (): boolean => {
    const off = isIdent('async') ? 1 : 0;
    if (peek(off)?.kind === 'ident' && isPunct('=>', off + 1)) return true;
    if (!isPunct('(', off)) return false;
    const close = matchClose('(', ')', pos + off);
    return close < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=>';
  };

  const parseTemplateRest = (scope: Scope): void => {
    while (pos < limit) { parseExpression(scope, true); if (peek()?.kind === 'template_middle') { pos += 1; continue; } if (peek()?.kind === 'template_tail') pos += 1; break; }
  };

  const parsePrimary = (scope: Scope): ExprVal => {
    const tok = peek(); if (!tok || pos >= limit) return NONE;
    if (isArrowStart()) {
      const isAsync = isIdent('async'); if (isAsync) pos += 1;
      if (peek()?.kind === 'ident' && isPunct('=>', 1)) { const p = peek()!.value; pos += 1; return { ...NONE, fns: [deferFunction(scope, undefined, p, isAsync)] }; }
      return { ...NONE, fns: [deferFunction(scope, undefined, undefined, isAsync)] };
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      const isAsync = isIdent('async'); if (isAsync) pos += 1;
      pos += 1; const isGen = isPunct('*'); if (isGen) pos += 1;
      const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined;
      return { ...NONE, fns: [deferFunction(scope, fnName, undefined, isAsync, isGen)] };
    }
    if (isIdent('class')) { pos += 1; const cs = makeScope(scope); if (peek()?.kind === 'ident' && !isIdent('extends')) { cs.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; } parseClassBody(cs); return NONE; }
    if (isIdent('new')) {
      if (isPunct('.', 1)) { pos += 3; return NONE; }
      pos += 1; const ctor = parseMemberChain(scope, false), callTok = pos;
      recordCallToken(ctor.hintKey, callTok); emitSinkCalls(ctor.binding, ctor.hintKey, callTok);
      if (isPunct('(')) inDelimited('(', ')', () => { collectArgExprs(scope); });
      return NONE;
    }
    if (isIdent('await') || isIdent('typeof') || isIdent('void') || isIdent('delete') || isIdent('yield')) {
      const isAwait = isIdent('await'); pos += 1; if (isPunct('*')) pos += 1;
      const prevAw = awaitingTopCall; awaitingTopCall = isAwait;
      let inner: ExprVal;
      try { inner = parseUnaryAndPostfix(scope); } finally { awaitingTopCall = prevAw; }
      if (isAwait && inUnawaitedAsync && activeExitSnapshots !== null) activeExitSnapshots.push(snapshotScopes(...inlineSnapRoots));
      return isAwait ? inner : NONE;
    }
    if (isPunct('(')) {
      let last: ExprVal = NONE;
      inDelimited('(', ')', () => { while (pos < limit) { const b = pos; last = parseExpression(scope, false); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; } });
      return { binding: last.binding, hintKey: last.hintKey, recv: '', elements: last.elements, fns: last.fns, chainedToken: last.chainedToken };
    }
    if (isPunct('[') || isPunct('{')) {
      const isObj = isPunct('{'), close = matchClose(isObj ? '{' : '[', isObj ? '}' : ']');
      if (close + 1 < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') {
        const patStart = pos; pos = close + 2; const rhs = parseExpression(scope, false), afterRhs = pos;
        pos = patStart; withBound(close + 1, () => withBindMode('assign', () => bindPattern(scope, rhs))); pos = afterRhs; return rhs;
      }
      if (!isObj) {
        const elems: ExprVal[] = [];
        inDelimited('[', ']', () => {
          let spread = false;
          while (pos < limit) {
            const b = pos; if (isPunct(',')) { pos += 1; if (!spread) elems.push(NONE); continue; }
            if (isPunct('...')) { pos += 1; spread = true; parseExpression(scope, false); }
            else { const e = parseExpression(scope, false); if (!spread) elems.push(e); }
            if (isPunct(',')) pos += 1; if (pos === b) pos += 1;
          }
        });
        return { ...NONE, elements: elems };
      }
      inDelimited('{', '}', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct('...')) { pos += 1; parseExpression(scope, false); }
          else {
            skipMemberModifiers(false);
            if (isPunct('[')) inDelimited('[', ']', () => scanExprSpan(scope));
            else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') pos += 1;
            else { pos += 1; continue; }
            if (isPunct('(')) deferFunction(scope); else if (isPunct(':')) { pos += 1; parseExpression(scope, false); }
          }
          if (isPunct(',')) pos += 1; if (pos === b) pos += 1;
        }
      });
      return NONE;
    }
    if (tok.kind === 'template_head') { pos += 1; parseTemplateRest(scope); return NONE; }
    if (tok.kind === 'ident') { pos += 1; return { binding: lookupScope(scope, tok.value), hintKey: `id:${tok.value}`, recv: tok.value, identName: tok.value, fns: lookupFns(scope, tok.value) }; }
    pos += 1; return NONE;
  };

  const parseMemberChain = (scope: Scope, allowCalls: boolean): ExprVal => {
    const startToken = peek(), awaitedChain = awaitingTopCall; awaitingTopCall = false;
    let current = parsePrimary(scope), isBareImport = startToken?.kind === 'ident' && startToken.value === 'import';
    while (pos < limit) {
      if ((isPunct('.') || isPunct('?.')) && peek(1)?.kind === 'ident') {
        const prop = peek(1)!.value; pos += 2;
        current = { binding: memberBinding(current.binding, prop), hintKey: `mem:${current.recv}.${prop}`, recv: prop };
      } else if (isPunct('[') || (isPunct('?.') && isPunct('[', 1))) {
        if (isPunct('?.')) pos += 1;
        const close = matchClose('[', ']'), lit = close === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template') ? tokens[pos + 1]!.value : null;
        inDelimited('[', ']', () => scanExprSpan(scope));
        current = { binding: lit !== null ? memberBinding(current.binding, lit) : EMPTY_BINDING, hintKey: lit !== null ? `key:${current.recv}.${lit}` : current.hintKey, recv: '' };
      } else if (allowCalls && (isPunct('(') || (isPunct('?.') && isPunct('(', 1)))) {
        if (isPunct('?.')) pos += 1;
        const callTok = pos, close = matchClose('(', ')'), firstArg = tokens[pos + 1], rankTok = current.chainedToken ?? callTok;
        const firstArgLit = (firstArg?.kind === 'string' || firstArg?.kind === 'template') && (pos + 2 === close || (tokens[pos + 2]?.kind === 'punct' && tokens[pos + 2]!.value === ',')) ? firstArg.value : null;
        if (current.chainedToken === undefined) recordCallToken(current.hintKey, callTok);
        let callBinding: BindingSet = EMPTY_BINDING, nextHint = '', nextChained: number | undefined, callFns: readonly FnCandidate[] | undefined, callElems: readonly ExprVal[] | undefined;
        if (isBareImport && firstArgLit !== null) { runtimeCallByToken.set(callTok, { specifier: firstArgLit, kind: 'dynamic-import', hintKey: '', rankToken: callTok }); callBinding = mergeBinding(callBinding, moduleNamespaceBinding(firstArgLit)); }
        if (current.binding.has('fn:require') && firstArgLit !== null) { runtimeCallByToken.set(callTok, { specifier: firstArgLit, kind: 'require-call', hintKey: current.hintKey, rankToken: rankTok }); callBinding = mergeBinding(callBinding, moduleNamespaceBinding(firstArgLit)); }
        if (current.binding.has('fn:createRequire')) { callBinding = mergeBinding(callBinding, BIND_REQUIRE); nextHint = current.hintKey; nextChained = rankTok; }
        emitSinkCalls(current.binding, current.hintKey, callTok, rankTok);
        let args: ExprVal[] = []; inDelimited('(', ')', () => { args = collectArgExprs(scope); });
        if (current.fns?.length) {
          const isAwaited = awaitedChain && !inUnawaitedAsync && !(isPunct('.') || isPunct('?.') || isPunct('[') || isPunct('(') || peek()?.kind === 'template' || peek()?.kind === 'template_head');
          const snapRoots = [scope, ...current.fns.map((f) => f?.parentScope)];
          const pre = current.fns.length > 1 ? snapshotScopes(...snapRoots) : null, postSnaps: ScopeSnapshot[] = [];
          let firstFn = true;
          for (const fnInfo of current.fns) {
            if (pre !== null) restoreScopes(pre);
            const rv = fnInfo !== null ? invokeLocalFn(fnInfo, args, scope, isAwaited) : NONE;
            callBinding = mergeBinding(callBinding, rv.binding); callFns = firstFn ? rv.fns : combineFns(callFns, rv.fns); firstFn = false;
            if (rv.elements) callElems = rv.elements;
            if (pre !== null) postSnaps.push(snapshotScopes(...snapRoots));
          }
          if (postSnaps.length > 0) { restoreScopes(postSnaps[0]!); for (let i = 1; i < postSnaps.length; i += 1) mergeScopes(postSnaps[i]!); }
        }
        current = { binding: callBinding, hintKey: nextHint, recv: '', elements: callElems, fns: callFns, chainedToken: nextChained };
      } else if (allowCalls && (peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
        const callTok = pos, rankTok = current.chainedToken ?? callTok, isHead = peek()!.kind === 'template_head';
        if (current.chainedToken === undefined) recordCallToken(current.hintKey, callTok);
        emitSinkCalls(current.binding, current.hintKey, callTok, rankTok);
        pos += 1; if (isHead) parseTemplateRest(scope); current = NONE;
      } else break;
      isBareImport = false;
    }
    return current;
  };

  const parseUnaryAndPostfix = (scope: Scope): ExprVal => {
    while (pos < limit && peek()?.kind === 'punct' && (peek()!.value === '!' || peek()!.value === '~' || peek()!.value === '+' || peek()!.value === '-' || peek()!.value === '++' || peek()!.value === '--')) pos += 1;
    const res = parseMemberChain(scope, true);
    if (pos < limit && (isPunct('++') || isPunct('--'))) pos += 1;
    return res;
  };

  const parseExpression = (scope: Scope, allowComma: boolean): ExprVal => {
    let result = parseUnaryAndPostfix(scope);
    while (pos < limit) {
      const tok = peek();
      if (!tok || tok.kind === 'template_middle' || tok.kind === 'template_tail') break;
      if (tok.kind === 'punct' && (tok.value === ';' || tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === ':')) break;
      if (tok.kind === 'punct' && tok.value === ',') { if (!allowComma) break; pos += 1; result = parseUnaryAndPostfix(scope); continue; }
      if (tok.kind === 'punct' && tok.value === '?') {
        pos += 1; const pre = snapshotScopes(scope), whenTrue = parseExpression(scope, true), afterTrue = snapshotScopes(scope);
        restoreScopes(pre); const whenFalse = isPunct(':') ? (pos += 1, parseExpression(scope, false)) : NONE;
        mergeScopes(afterTrue); result = combineExpr(whenTrue, whenFalse, false); continue;
      }
      if (tok.kind === 'punct' && (tok.value === '=' || tok.value === '&&=' || tok.value === '||=' || tok.value === '??=')) {
        const isCond = tok.value !== '='; pos += 1;
        const pre = isCond ? snapshotScopes(scope) : null, rhs = parseExpression(scope, false);
        if (pre !== null) mergeScopes(pre);
        if (result.identName) updateScopeBinding(scope, result.identName, rhs.binding, isCond, rhs.fns);
        result = isCond ? combineExpr(result, rhs, true) : rhs; continue;
      }
      if (tok.kind === 'punct' && (tok.value === '&&' || tok.value === '||' || tok.value === '??')) {
        pos += 1; const pre = snapshotScopes(scope), rhs = parseUnaryAndPostfix(scope);
        mergeScopes(pre); result = combineExpr(result, rhs, true); continue;
      }
      if ((tok.kind === 'punct' || tok.kind === 'ident') && BINARY_OPS.has(tok.value)) { pos += 1; parseUnaryAndPostfix(scope); result = NONE; continue; }
      break;
    }
    return result;
  };

  const parseImportStatement = (scope: Scope): void => {
    pos += 1;
    const finishImport = (): void => { if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; pos = Math.min(matchClose('{', '}') + 1, limit); } if (isPunct(';')) pos += 1; };
    if (peek()?.kind === 'string') { staticImports.push({ specifier: peek()!.value, kind: 'import-statement' }); pos += 1; finishImport(); return; }
    let defaultLocal: string | null = null, nsLocal: string | null = null;
    const named: Array<{ imported: string; local: string }> = [];
    while (pos < limit && !isPunct(';')) {
      if (isIdent('from') && peek(1)?.kind === 'string') {
        const spec = peek(1)!.value; pos += 2; staticImports.push({ specifier: spec, kind: 'import-statement' });
        const nsBinding = moduleNamespaceBinding(spec);
        if (defaultLocal) scope.bindings.set(defaultLocal, nsBinding);
        if (nsLocal) scope.bindings.set(nsLocal, nsBinding);
        for (const item of named) scope.bindings.set(item.local, memberBinding(nsBinding, item.imported));
        finishImport(); return;
      }
      if (isPunct('*') && isIdent('as', 1) && peek(2)?.kind === 'ident') { nsLocal = peek(2)!.value; pos += 3; }
      else if (isPunct('{')) {
        for (pos += 1; pos < limit && !isPunct('}'); ) {
          const impTok = peek();
          if (impTok?.kind === 'ident' || impTok?.kind === 'string') { pos += 1; named.push({ imported: impTok.value, local: isIdent('as') && peek(1)?.kind === 'ident' ? (pos += 2, tokens[pos - 1]!.value) : impTok.value }); }
          else pos += 1;
          if (isPunct(',')) pos += 1;
        }
        if (isPunct('}')) pos += 1;
      } else if (peek()?.kind === 'ident' && defaultLocal === null) { defaultLocal = peek()!.value; pos += 1; }
      else pos += 1;
    }
    if (isPunct(';')) pos += 1;
  };

  const hoistVars = (scope: Scope, start: number, end: number): void => {
    const addVar = (name: string): void => { if (!scope.bindings.has(name)) scope.bindings.set(name, EMPTY_BINDING); };
    const skipInit = (i: number): number => {
      for (let d = 0; i < end; i += 1) {
        const t = tokens[i]!;
        if (t.kind === 'punct') { if (t.value === '(' || t.value === '[' || t.value === '{') d += 1; else if (t.value === ')' || t.value === ']' || t.value === '}') { if (d === 0) break; d -= 1; } else if (d === 0 && (t.value === ',' || t.value === ';')) break; }
        else if (d === 0 && t.kind === 'ident' && (t.value === 'in' || t.value === 'of')) break;
      }
      return i;
    };
    const scanPat = (i: number): number => {
      if (i < end && tokens[i]!.kind === 'punct' && tokens[i]!.value === '...') i += 1;
      const t = tokens[i]; if (!t || i >= end) return i;
      if (t.kind === 'ident') { addVar(t.value); return i + 1; }
      if (t.kind !== 'punct' || (t.value !== '{' && t.value !== '[')) return i + 1;
      const isObj = t.value === '{', close = matchClose(t.value, isObj ? '}' : ']', i);
      for (let j = i + 1; j < close; ) {
        const b = j, cur = tokens[j]!;
        if (cur.kind === 'punct' && cur.value === ',') { j += 1; continue; }
        if (cur.kind === 'punct' && cur.value === '...') j = scanPat(j + 1);
        else if (isObj) { j = cur.kind === 'punct' && cur.value === '[' ? Math.min(matchClose('[', ']', j) + 1, close) : j + 1; if (j < close && tokens[j]!.kind === 'punct' && tokens[j]!.value === ':') j = scanPat(j + 1); else if (cur.kind === 'ident') addVar(cur.value); }
        else j = scanPat(j);
        if (j < close && tokens[j]!.kind === 'punct' && tokens[j]!.value === '=') j = skipInit(j + 1);
        if (j < close && tokens[j]!.kind === 'punct' && tokens[j]!.value === ',') j += 1;
        if (j === b) j += 1;
      }
      return Math.min(close + 1, end);
    };
    for (let i = start; i < end; i += 1) {
      const t = tokens[i]!, prev = tokens[i - 1];
      if (t.kind === 'ident' && t.value === 'function' && !isMemberPunct(prev)) {
        let j = i + 1; if (tokens[j]?.value === '*') j += 1; if (tokens[j]?.kind === 'ident') j += 1;
        if (tokens[j]?.value === '(') j = matchClose('(', ')', j) + 1;
        if (tokens[j]?.value === '{') i = matchClose('{', '}', j);
      } else if (t.kind === 'ident' && t.value === 'class' && !isMemberPunct(prev)) { let j = i + 1; while (j < end && tokens[j]!.value !== '{') j += 1; if (j < end) i = matchClose('{', '}', j); }
      else if (t.kind === 'punct' && t.value === '=>' && tokens[i + 1]?.value === '{') i = matchClose('{', '}', i + 1);
      else if (t.kind === 'punct' && t.value === '(' && (prev?.kind === 'ident' ? !VAR_HEADER_KEYWORDS.has(prev.value) : prev?.value === ']')) { const c = matchClose('(', ')', i); if (tokens[c + 1]?.value === '{' && tokens[c + 1]!.line === tokens[c]?.line) i = matchClose('{', '}', c + 1); }
      else if (t.kind === 'ident' && t.value === 'var' && !isMemberPunct(prev)) { let j = i + 1; while (j < end) { const b = j; j = scanPat(j); if (j < end && tokens[j]!.value === '=') j = skipInit(j + 1); if (j < end && tokens[j]!.value === ',') { j += 1; continue; } if (j === b) j += 1; break; } i = j - 1; }
    }
  };

  const parseOneStatement = (scope: Scope): void => {
    if (isPunct(';')) { pos += 1; return; }
    const preEnd = preParsedImports.get(pos); if (preEnd !== undefined) { pos = preEnd; return; }
    if (isIdent('import') && !isPunct('(', 1) && !isPunct('.', 1)) { parseImportStatement(scope); return; }
    if (isIdent('export')) {
      pos += 1;
      if (isIdent('default')) { pos += 1; if ((isIdent('async') && isIdent('function', 1)) || isIdent('function') || isIdent('class')) return; parseExpression(scope, true); }
      else if (isPunct('*')) { pos += 1; if (isIdent('as') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) pos += 2; if (isIdent('from') && peek(1)?.kind === 'string') { staticImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; } }
      else if (isPunct('{')) { pos = Math.min(matchClose('{', '}') + 1, limit); if (isIdent('from') && peek(1)?.kind === 'string') { staticImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; } }
      return;
    }
    if (isIdent('const') || isIdent('let') || isIdent('var')) {
      const isVar = isIdent('var'); pos += 1;
      while (pos < limit && !isPunct(';')) {
        const patStart = pos;
        if (isVar && peek()?.kind === 'ident' && !isPunct('=', 1)) { const t = varTargetScope(scope, peek()!.value); if (!t.bindings.has(peek()!.value)) t.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; }
        else withBindMode(isVar ? 'var' : 'decl', () => bindPattern(scope, NONE));
        if (pos === patStart) pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
      if (isPunct(';')) pos += 1;
      return;
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      const isAsync = isIdent('async'); if (isAsync) pos += 1;
      pos += 1; const isGen = isPunct('*'); if (isGen) pos += 1;
      const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined, info = deferFunction(scope, undefined, undefined, isAsync, isGen);
      if (fnName) { scope.bindings.set(fnName, EMPTY_BINDING); scope.fns.set(fnName, [info]); }
      return;
    }
    if (isIdent('class')) { pos += 1; if (peek()?.kind === 'ident' && !isIdent('extends')) { scope.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; } parseClassBody(scope); return; }
    if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList(makeScope(scope), pos + 1, c); pos = Math.min(c + 1, limit); return; }
    if (isIdent('for') || isIdent('catch')) {
      const isCatch = isIdent('catch'); pos += 1;
      if (!isCatch && isIdent('await')) { pos += 1; if (inUnawaitedAsync && activeExitSnapshots !== null) activeExitSnapshots.push(snapshotScopes(...inlineSnapRoots)); }
      const pre = isCatch ? null : snapshotScopes(scope);
      const catchParam = isCatch && isPunct('(') && peek(1)?.kind === 'ident' && isPunct(')', 2) ? peek(1)!.value : undefined;
      const inner = makeScope(scope, false, undefined, catchParam);
      if (isPunct('(')) {
        if (isCatch) inDelimited('(', ')', () => { while (pos < limit) { const b = pos; withBindMode('decl', () => bindPattern(inner, NONE)); if (pos === b) pos += 1; } });
        else { const c = matchClose('(', ')'); parseStatementList(inner, pos + 1, c); pos = Math.min(c + 1, limit); }
      }
      if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList(inner, pos + 1, c); pos = Math.min(c + 1, limit); }
      else if (!isCatch && pos < limit) parseOneStatement(inner);
      if (pre !== null) mergeScopes(pre);
      return;
    }
    if (isIdent('if') || isIdent('while') || isIdent('with') || isIdent('switch')) {
      const kw = peek()!.value; pos += 1;
      if (isPunct('(')) inDelimited('(', ')', () => scanExprSpan(scope));
      if (kw === 'if') {
        const pre = snapshotScopes(scope); if (pos < limit) parseOneStatement(scope);
        if (isIdent('else')) { const afterThen = snapshotScopes(scope); restoreScopes(pre); pos += 1; if (pos < limit) parseOneStatement(scope); mergeScopes(afterThen); }
        else mergeScopes(pre);
      } else if (kw === 'switch') { weakDepth += 1; try { if (pos < limit) parseOneStatement(scope); } finally { weakDepth -= 1; } }
      else { const pre = kw === 'while' ? snapshotScopes(scope) : null; if (pos < limit) parseOneStatement(scope); if (pre !== null) mergeScopes(pre); }
      return;
    }
    if (isIdent('try')) {
      pos += 1; const pre = snapshotScopes(scope);
      if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList(makeScope(scope), pos + 1, c); pos = Math.min(c + 1, limit); }
      if (isIdent('catch')) { const afterTry = snapshotScopes(scope); mergeScopes(pre); parseOneStatement(scope); mergeScopes(afterTry); } else mergeScopes(pre);
      if (isIdent('finally')) { pos += 1; if (pos < limit) parseOneStatement(scope); }
      return;
    }
    if (isIdent('do')) { pos += 1; if (pos < limit) parseOneStatement(scope); if (isIdent('while')) { pos += 1; if (isPunct('(')) inDelimited('(', ')', () => scanExprSpan(scope)); } if (isPunct(';')) pos += 1; return; }
    if (isIdent('else') || isIdent('finally') || isIdent('default') || isIdent('debugger') || isIdent('break') || isIdent('continue') || isIdent('case') || isIdent('return') || isIdent('throw')) {
      const kwLine = peek()!.line, isRet = isIdent('return'), isThrow = isIdent('throw'), takesExpr = isRet || isThrow || isIdent('case'), takesLabel = isIdent('break') || isIdent('continue');
      pos += 1;
      let val: ExprVal = NONE;
      if (takesExpr && !isPunct(';') && !isPunct('}') && !isPunct(':') && (!(isRet || isThrow) || peek()?.line === kwLine)) val = parseExpression(scope, true);
      else if (takesLabel && peek()?.kind === 'ident' && peek()!.line === kwLine) pos += 1;
      if (isRet && currentReturn !== null) currentReturn = currentReturn === UNSET_RETURN ? val : combineExpr(currentReturn, val, true);
      if ((isRet || isThrow) && activeExitSnapshots !== null) activeExitSnapshots.push(snapshotScopes(...inlineSnapRoots));
      if (isPunct(':') || isPunct(';')) pos += 1;
      return;
    }
    if (peek()?.kind === 'ident' && isPunct(':', 1)) { pos += 2; return; }
    const before = pos; parseExpression(scope, true); if (pos === before) pos += 1; if (isPunct(';')) pos += 1;
  };

  const parseStatementList = (scope: Scope, start: number, end: number): void => {
    const savedPos = pos;
    withBound(end, () => {
      const isDeclStart = (kwIdx: number, allowAsync: boolean): boolean => {
        let head = kwIdx;
        if (allowAsync && head > start && tokens[head - 1]?.kind === 'ident' && tokens[head - 1]!.value === 'async' && tokens[head - 1]!.line === tokens[kwIdx]!.line) head -= 1;
        if (head > start + 1 && tokens[head - 1]?.kind === 'ident' && tokens[head - 1]!.value === 'default' && tokens[head - 2]?.kind === 'ident' && tokens[head - 2]!.value === 'export') head -= 2;
        else if (head > start && tokens[head - 1]?.kind === 'ident' && tokens[head - 1]!.value === 'export') head -= 1;
        const prev = head > start ? tokens[head - 1] : undefined;
        if (prev === undefined || (prev.kind === 'punct' && (prev.value === ';' || prev.value === '}'))) return true;
        return prev.line !== tokens[head]!.line && !(prev.kind === 'punct' && (prev.value === '=' || prev.value === '(' || prev.value === '[' || prev.value === ',' || prev.value === ':' || prev.value === '?' || BINARY_OPS.has(prev.value))) && !(prev.kind === 'ident' && EXPR_PRECEDING_KEYWORDS.has(prev.value));
      };
      for (let scan = start; scan < limit; scan += 1) {
        const t = tokens[scan]!;
        if (t.kind === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) scan = matchClose(t.value, t.value === '{' ? '}' : t.value === '(' ? ')' : ']', scan);
        else if (scope.parent === null && t.kind === 'ident' && t.value === 'import' && !isMemberPunct(tokens[scan - 1]) && tokens[scan + 1]?.value !== '(' && tokens[scan + 1]?.value !== '.') {
          pos = scan; parseImportStatement(scope); preParsedImports.set(scan, pos); scan = Math.max(scan, pos - 1);
        } else if (t.kind === 'ident' && t.value === 'function' && isDeclStart(scan, true)) {
          const isAsync = scan > start && tokens[scan - 1]?.kind === 'ident' && tokens[scan - 1]!.value === 'async' && tokens[scan - 1]!.line === t.line;
          const isGenerator = tokens[scan + 1]?.kind === 'punct' && tokens[scan + 1]!.value === '*', nIdx = isGenerator ? scan + 2 : scan + 1;
          if (tokens[nIdx]?.kind === 'ident') {
            const name = tokens[nIdx]!.value, pOpen = nIdx + 1; scope.bindings.set(name, EMPTY_BINDING);
            if (tokens[pOpen]?.value === '(') {
              const pEnd = matchClose('(', ')', pOpen), bOpen = pEnd + 1;
              if (tokens[bOpen]?.value === '{') scope.fns.set(name, [{ parentScope: scope, paramStart: pOpen + 1, paramEnd: pEnd, bodyStart: bOpen + 1, bodyEnd: matchClose('{', '}', bOpen), isBlock: true, isAsync, isGenerator }]);
            }
          }
        } else if (t.kind === 'ident' && t.value === 'class' && isDeclStart(scan, false) && tokens[scan + 1]?.kind === 'ident' && tokens[scan + 1]!.value !== 'extends') {
          scope.bindings.set(tokens[scan + 1]!.value, EMPTY_BINDING);
        }
      }
      if (scope.isVarScope) hoistVars(scope, start, limit);
      pos = start;
      while (pos < limit) { const b = pos; parseOneStatement(scope); if (pos === b) pos += 1; }
    });
    pos = savedPos;
  };

  parseStatementList(makeScope(null, true), 0, tokens.length);
  for (let i = 0; i < deferredBodies.length; i += 1) {
    const body = deferredBodies[i]!; activeRootScope = body.scope;
    parseStatementList(body.scope, body.start, body.end);
  }
  activeRootScope = null;

  const sortedCallTokens = new Map<string, readonly number[]>();
  const rankOf = (hintKey: string, tokIdx: number) => {
    if (!hintKey) return { rank: -1, total: 0 };
    let arr = sortedCallTokens.get(hintKey);
    if (!arr) sortedCallTokens.set(hintKey, arr = [...(allCallTokens.get(hintKey) ?? [])].sort((a, b) => a - b));
    return { rank: arr.indexOf(tokIdx), total: arr.length };
  };
  const runtimeImports: RuntimeImportCall[] = [...staticImports, ...[...runtimeCallByToken.keys()].sort((a, b) => a - b).map((k) => { const e = runtimeCallByToken.get(k)!; return { specifier: e.specifier, kind: e.kind, hintKey: e.hintKey, ...rankOf(e.hintKey, e.rankToken) }; })];
  const processCalls: DetectedSinkCall[] = [...emittedSinks.keys()].sort((a, b) => a - b).map((k) => { const e = emittedSinks.get(k)!; return { sinks: [...e.sinks], hintKey: e.hintKey, ...rankOf(e.hintKey, e.rankToken) }; });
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
    const scanRoots = new Set<string>([...config.pure_roots, ...config.forbid_imports.map((r) => r.from), ...config.no_intra_layer_cycles]), scannedFileSet = new Set<string>();
    for (const root of scanRoots) collectSourceFilesUnderRoot(repoRoot, root, scannedFileSet);
    const files = filterGitIgnoredFiles(repoRoot, [...scannedFileSet].sort(compareStrings)), checkoutFs = createCheckoutResolverFs(repoRoot);
    const imports: CodeBoundariesImportEdge[] = [], processCalls: CodeBoundariesProcessCall[] = [];
    for (const file of files) {
      const source = readFileSync(resolve(repoRoot, file), 'utf8'), loader = loaderForFile(file), transpiler = TRANSPILERS[loader];
      let scannedByTranspiler, transpiledJs: string;
      try { scannedByTranspiler = transpiler.scanImports(source); transpiledJs = transpiler.transformSync(source); }
      catch (error) { return finish(codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed')); }
      const inPureRoot = config.pure_roots.some((root) => pathMatchesPrefix(file, root)), analyzed = analyzeTranspiledJs(transpiledJs, inPureRoot);
      const { imports: sourceImports, lineHints } = extractSourceImportsAndLineHints(tokenizeJs(source, loader !== 'ts'));
      const sourceBuckets = new Map<string, number[]>(), runtimeCounts = new Map<string, number>(), hintCursors = new Map<string, number>(), consumed = new Set<number>();
      sourceImports.forEach((entry, idx) => { const b = sourceBuckets.get(entry.specifier); if (b) b.push(idx); else sourceBuckets.set(entry.specifier, [idx]); });
      for (const entry of analyzed.runtimeImports) if (entry.kind !== 'require-call') runtimeCounts.set(entry.specifier, (runtimeCounts.get(entry.specifier) ?? 0) + 1);
      const nextHintLine = (hintKey: string, rank = -1, total = 0): number | null => {
        if (!hintKey) return null;
        const key = lineHints.has(`call:${hintKey}`) ? `call:${hintKey}` : hintKey, candidates = lineHints.get(key);
        if (!candidates?.length) return null;
        if (rank >= 0 && total > 0 && candidates.length === total) return candidates[rank]!;
        const cursor = hintCursors.get(key) ?? 0;
        if (cursor >= candidates.length) return candidates[rank >= 0 && rank < candidates.length ? rank : candidates.length - 1]!;
        hintCursors.set(key, cursor + 1); return candidates[cursor]!;
      };
      const pushImport = (specifier: string, refKind: ImportReferenceKind, line: number | null): void => { imports.push({ file, specifier, resolved_path: resolveRelativeImportPath(file, specifier, checkoutFs, refKind), line }); };
      for (const entry of scannedByTranspiler) {
        const refKind = mapTranspilerKind(entry.kind), remainingRuntime = runtimeCounts.get(entry.path) ?? 0;
        if (refKind === 'require-call' || (JSX_SYNTHETIC_RUNTIME_SPECIFIERS.has(entry.path) && !(sourceBuckets.get(entry.path)?.length) && remainingRuntime <= 0)) continue;
        if (remainingRuntime > 0) runtimeCounts.set(entry.path, remainingRuntime - 1);
        const bucket = sourceBuckets.get(entry.path), matchedIdx = bucket?.length ? bucket.shift()! : -1;
        pushImport(entry.path, refKind, matchedIdx >= 0 ? (consumed.add(matchedIdx), sourceImports[matchedIdx]!.line) : null);
      }
      sourceImports.forEach((entry, idx) => { if (!consumed.has(idx)) pushImport(entry.specifier, entry.kind, entry.line); });
      for (const entry of analyzed.runtimeImports) if (entry.kind === 'require-call') pushImport(entry.specifier, 'require-call', nextHintLine(entry.hintKey ?? '', entry.rank, entry.total));
      if (inPureRoot) for (const call of analyzed.processCalls) { const line = nextHintLine(call.hintKey, call.rank, call.total); for (const sink of call.sinks) processCalls.push({ file, sink, line }); }
    }
    const existingRetiredPaths = config.retired_paths.filter((p) => { const k = inspectPathWithinRepo(repoRoot, p); return k === 'file' || k === 'directory' || k === 'symlink_leaf' || k === 'other'; });
    return finish(evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths }));
  } catch (error) { return finish(codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed')); }
}
