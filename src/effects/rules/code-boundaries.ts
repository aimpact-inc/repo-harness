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

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']);
const JSX_SYNTHETIC_RUNTIME_SPECIFIERS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime']);
const BARE_PROCESS_EXECUTION_SINKS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']);
const BUN_SINK_EXPORTS: Readonly<Record<string, string>> = { spawn: 'Bun.spawn', spawnSync: 'Bun.spawnSync', $: 'Bun.$' };
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const EXPR_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default',
]);
const BINARY_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=',
  '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==', '<', '>', '<=', '>=',
  '<<', '>>', '>>>', '+', '-', '*', '/', '%', '**', 'in', 'instanceof',
]);
const MULTI_CHAR_PUNCTS = [
  '>>>=', '===', '!==', '<<=', '>>=', '&&=', '||=', '??=', '**=', '>>>', '...',
  '?.', '=>', '++', '--', '&&', '||', '??', '==', '!=', '<=', '>=', '<<', '>>', '**',
  '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|=',
] as const;

type TranspilerLoader = 'ts' | 'tsx' | 'jsx';
const makeTranspiler = (loader: TranspilerLoader) => new Bun.Transpiler({ loader, trimUnusedImports: false, deadCodeElimination: false });
const TRANSPILERS: Record<TranspilerLoader, Bun.Transpiler> = { ts: makeTranspiler('ts'), tsx: makeTranspiler('tsx'), jsx: makeTranspiler('jsx') };

type TokenKind = 'ident' | 'string' | 'template' | 'template_head' | 'template_middle' | 'template_tail' | 'number' | 'regex' | 'jsx' | 'punct';
interface Token { readonly kind: TokenKind; readonly value: string; readonly line: number; }
interface ScannedSourceImport { readonly specifier: string; readonly kind: ImportReferenceKind; readonly line: number; }
interface DetectedSinkCall { readonly sinks: readonly string[]; readonly hintKey: string; }
interface RuntimeImportCall { readonly specifier: string; readonly kind: ImportReferenceKind; readonly hintKey?: string; }
type BindingSet = ReadonlySet<string>;
interface Scope { readonly bindings: Map<string, BindingSet>; readonly parent: Scope | null; readonly captured?: ReadonlyMap<string, BindingSet>; }
type PathInspection = 'missing' | 'symlink_ancestor' | 'symlink_leaf' | 'file' | 'directory' | 'other';

const EMPTY_BINDING: BindingSet = new Set();
const BIND_BUN: BindingSet = new Set(['ns:bun']), BIND_DENO: BindingSet = new Set(['ns:deno']);
const BIND_CHILD_PROCESS: BindingSet = new Set(['ns:child_process']), BIND_MODULE: BindingSet = new Set(['ns:module']);
const BIND_CREATE_REQUIRE: BindingSet = new Set(['fn:createRequire']), BIND_REQUIRE: BindingSet = new Set(['fn:require']);
const GLOBAL_BINDINGS: Readonly<Record<string, BindingSet>> = {
  Bun: BIND_BUN, Deno: BIND_DENO, globalThis: new Set(['ns:global']), require: BIND_REQUIRE,
  ...Object.fromEntries([...BARE_PROCESS_EXECUTION_SINKS].map((name) => [name, new Set([`sink:${name}`])])),
};

const firstErrorLine = (error: unknown): string => error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);
const normalizePosixRelative = (repoRoot: string, absolutePath: string): string => relative(repoRoot, absolutePath).replaceAll('\\', '/');
const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const hasExcludedSegment = (path: string): boolean => path.split('/').some((seg) => IGNORED_DIRECTORY_NAMES.has(seg));
const loaderForFile = (path: string): TranspilerLoader => path.endsWith('.tsx') ? 'tsx' : /\.(?:[cm]?ts)$/u.test(path) ? 'ts' : 'jsx';

function inspectPathWithinRepo(repoRoot: string, repoRelativePath: string): PathInspection {
  const segments = repoRelativePath.split('/').filter(Boolean);
  let current = repoRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = resolve(current, segments[i]!);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
      throw error;
    }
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
  const stack = [resolve(repoRoot, relativeRoot)];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absoluteEntry = resolve(current, entry.name);
      if (entry.isDirectory()) { if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) stack.push(absoluteEntry); }
      else if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) collected.add(normalizePosixRelative(repoRoot, absoluteEntry));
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
  return files.filter((file) => !ignored.has(file));
}

function createCheckoutResolverFs(repoRoot: string): RelativeImportResolverFs {
  const fileCache = new Map<string, boolean>(), textCache = new Map<string, string | null>();
  const isFile = (path: string): boolean => { let ok = fileCache.get(path); if (ok === undefined) fileCache.set(path, ok = inspectPathWithinRepo(repoRoot, path) === 'file'); return ok; };
  const readFile = (path: string): string | null => { let text = textCache.get(path); if (text === undefined) textCache.set(path, text = isFile(path) ? readFileSync(resolve(repoRoot, path), 'utf8') : null); return text; };
  return { isFile, readFile };
}

const UNICODE_ID_START = /^[$_\p{ID_Start}]/u;
const UNICODE_ID_PART = /^[$\u200C\u200D\p{ID_Continue}]/u;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' };

function readIdentAt(source: string, start: number): number {
  const firstCp = source.codePointAt(start);
  if (firstCp === undefined) return start;
  const first = String.fromCodePoint(firstCp);
  if (!UNICODE_ID_START.test(first)) return start;
  let i = start + first.length;
  while (i < source.length) { const ch = String.fromCodePoint(source.codePointAt(i)!); if (!UNICODE_ID_PART.test(ch)) break; i += ch.length; }
  return i;
}

const canStartExprLiteral = (prev: Token | undefined, prevWasControl: boolean): boolean =>
  prev === undefined ? true : prev.kind === 'ident' ? EXPR_PRECEDING_KEYWORDS.has(prev.value)
    : prev.kind === 'punct' && (prev.value === ')' ? prevWasControl : prev.value !== ']' && prev.value !== '++' && prev.value !== '--');

function tokenizeJs(source: string, allowJsx: boolean): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let index = 0, line = 1, braceDepth = 0, jsxTagDepth = 0, lastParenWasControl = false;
  const parenControlStack: boolean[] = [];
  const braceExitStack: Array<{ depth: number; mode: 'template' | 'jsx_child' | 'jsx_attr'; savedJsxDepth: number }> = [];
  if (source.startsWith('#!')) { const nl = source.indexOf('\n'); index = nl < 0 ? length : nl + 1; if (nl >= 0) line += 1; }

  const readJsEscape = (): string => {
    index += 1;
    if (index >= length) return '';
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
    return SIMPLE_ESCAPES[ch] ?? ch;
  };

  const readTemplateChunk = (isHead: boolean): void => {
    const startLine = line;
    let value = '';
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\\') { value += readJsEscape(); continue; }
      if (ch === '`') { index += 1; tokens.push({ kind: isHead ? 'template' : 'template_tail', value, line: startLine }); return; }
      if (ch === '$' && source[index + 1] === '{') {
        index += 2;
        tokens.push({ kind: isHead ? 'template_head' : 'template_middle', value, line: startLine });
        braceExitStack.push({ depth: braceDepth, mode: 'template', savedJsxDepth: jsxTagDepth });
        jsxTagDepth = 0; return;
      }
      if (ch === '\n') line += 1;
      value += ch; index += 1;
    }
  };

  const skipWs = (p: number): number => {
    while (p < length) {
      if (/\s/.test(source[p]!)) p += 1;
      else if (source.startsWith('//', p)) { const nl = source.indexOf('\n', p + 2); p = nl < 0 ? length : nl + 1; }
      else if (source.startsWith('/*', p)) { const e = source.indexOf('*/', p + 2); p = e < 0 ? length : e + 2; }
      else break;
    }
    return p;
  };

  const skipBalanced = (p: number, open: string, close: string): number => {
    let depth = 1;
    for (p += 1; p < length && depth > 0; ) {
      const c = source[p]!;
      if (c === '\'' || c === '"' || c === '`') { p += 1; while (p < length && source[p] !== c) p += source[p] === '\\' ? 2 : 1; p += 1; }
      else if (source.startsWith('//', p)) { const nl = source.indexOf('\n', p + 2); p = nl < 0 ? length : nl + 1; }
      else if (source.startsWith('/*', p)) { const e = source.indexOf('*/', p + 2); p = e < 0 ? length : e + 2; }
      else if (open === '<' && source.startsWith('=>', p)) p += 2;
      else { if (c === open) depth += 1; else if (c === close) depth -= 1; p += 1; }
    }
    return depth === 0 ? p : -1;
  };

  const readJsxTagNameEnd = (start: number): number => {
    let scan = readIdentAt(source, start);
    if (scan === start) return start;
    while (scan < length) {
      const ch = String.fromCodePoint(source.codePointAt(scan)!);
      if (!('.:-'.includes(ch) || UNICODE_ID_PART.test(ch))) break;
      scan += ch.length;
    }
    return scan;
  };

  const hasUnmatchedCloseTag = (startPos: number, tag: string): boolean => {
    if (tag.length === 0) return false;
    let depth = 0;
    for (let p = startPos; p < length; p += 1) {
      if (source[p] !== '<') continue;
      if (source[p + 1] === '/') {
        const ns = skipWs(p + 2), ne = readJsxTagNameEnd(ns), gt = skipWs(ne);
        if (source[gt] === '>' && source.slice(ns, ne) === tag) { if (depth === 0) return true; depth -= 1; p = gt; }
      } else {
        const ne = readJsxTagNameEnd(p + 1), after = source[ne] ?? '';
        if (source.slice(p + 1, ne) === tag && (after === '>' || after === '/' || after === '<' || /\s/.test(after))) {
          const end = skipBalanced(p, '<', '>');
          if (end > p && !source.startsWith('/>', end - 2)) depth += 1;
          if (end > p) p = end - 1;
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
      if ((w === 'const' || w === 'in' || w === 'out') && e < length && /\s/.test(source[e]!)) { tp = skipWs(e); continue; }
      break;
    }
    const idEnd = readIdentAt(source, tp), afterId = skipWs(idEnd), chAfter = source[afterId];
    if (idEnd === tp || !(chAfter === '>' || chAfter === ',' || chAfter === '=' || (afterId > idEnd && source.slice(afterId, readIdentAt(source, afterId)) === 'extends'))) return false;
    const afterGt = skipBalanced(pos, '<', '>'), openParen = afterGt >= 0 ? skipWs(afterGt) : -1;
    const afterParen = openParen >= 0 && source[openParen] === '(' ? skipBalanced(openParen, '(', ')') : -1;
    if (afterParen < 0) return false;
    const afterSig = skipWs(afterParen), tagEnd = readJsxTagNameEnd(pos + 1);
    return (source.startsWith('=>', afterSig) || source[afterSig] === ':')
      && !hasUnmatchedCloseTag(afterSig, source.slice(pos + 1, tagEnd));
  };

  const peekJsxTagStart = (pos: number): boolean => {
    if (source[pos + 1] === '>') return true;
    let scan = readJsxTagNameEnd(pos + 1);
    if (scan === pos + 1) return false;
    if (source[scan] === '<') { scan = skipBalanced(scan, '<', '>'); if (scan < 0) return false; }
    if (source[scan] === '>' || source.startsWith('/>', scan)) return true;
    if (!/\s/.test(source[scan] ?? '')) return false;
    while (scan < length && /\s/.test(source[scan]!)) scan += 1;
    if (source[scan] === '>' || source.startsWith('/>', scan) || source[scan] === '{') return true;
    const attrEnd = readIdentAt(source, scan);
    return attrEnd > scan && source.slice(scan, attrEnd) !== 'extends';
  };

  const continueJsxOpenTag = (): 'self_closing' | 'opened' | 'in_attr_expr' => {
    let angle = 0;
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; continue; }
      if (ch === '\'' || ch === '"') {
        for (index += 1; index < length && source[index] !== ch; index += 1) if (source[index] === '\n') line += 1;
        if (index < length) index += 1;
        continue;
      }
      if (angle === 0 && ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_attr', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return 'in_attr_expr'; }
      if (source.startsWith('=>', index)) { index += 2; continue; }
      if (ch === '<') { angle += 1; index += 1; continue; }
      if (angle > 0 && ch === '>') { angle -= 1; index += 1; continue; }
      if (source.startsWith('/>', index)) { index += 2; return 'self_closing'; }
      if (ch === '>') { index += 1; jsxTagDepth += 1; return 'opened'; }
      index += 1;
    }
    return 'self_closing';
  };

  const openJsxTag = (): 'self_closing' | 'opened' | 'in_attr_expr' =>
    source[index] === '>' ? (index += 1, jsxTagDepth += 1, 'opened') : continueJsxOpenTag();

  const consumeJsxChildren = (): void => {
    while (index < length && jsxTagDepth > 0) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; continue; }
      if (ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_child', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return; }
      if (ch === '<' && source[index + 1] === '/') {
        for (index += 2; index < length && source[index] !== '>'; index += 1) if (source[index] === '\n') line += 1;
        if (index < length) index += 1;
        if (--jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line });
        continue;
      }
      if (ch === '<' && peekJsxTagStart(index)) { index += 1; if (openJsxTag() === 'in_attr_expr') return; continue; }
      index += 1;
    }
  };

  while (index < length) {
    const ch = source[index]!;
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') { line += 1; index += 1; continue; }
    if (/\s/.test(ch) || ch === '\uFEFF') { index += 1; continue; }
    if (source.startsWith('//', index)) { index += 2; while (index < length && source[index] !== '\n') index += 1; continue; }
    if (source.startsWith('/*', index)) {
      for (index += 2; index < length && !source.startsWith('*/', index); index += 1) if (source[index] === '\n') line += 1;
      index = Math.min(index + 2, length); continue;
    }
    const prevWasControl = lastParenWasControl; lastParenWasControl = false;

    if (ch === '\'' || ch === '"') {
      const startLine = line; index += 1; let value = '';
      while (index < length) {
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
      if (out === 'self_closing') tokens.push({ kind: 'jsx', value: '', line: startLine });
      else if (out === 'opened') consumeJsxChildren();
      continue;
    }
    if (ch === '/' && canStartExprLiteral(tokens[tokens.length - 1], prevWasControl)) {
      let scan = index + 1, inClass = false, closed = false;
      while (scan < length) {
        const c = source[scan]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { scan += 2; continue; }
        if (c === '[') inClass = true; else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; for (scan += 1; scan < length && /[A-Za-z]/.test(source[scan]!); scan += 1) { /* flags */ } break; }
        scan += 1;
      }
      if (closed) { tokens.push({ kind: 'regex', value: source.slice(index, scan), line }); index = scan; continue; }
    }
    if (ch >= '0' && ch <= '9') { const start = index; for (index += 1; index < length && /[0-9A-Za-z_.]/.test(source[index]!); index += 1) { /* num */ } tokens.push({ kind: 'number', value: source.slice(start, index), line }); continue; }
    const identEnd = readIdentAt(source, index);
    if (identEnd > index) { tokens.push({ kind: 'ident', value: source.slice(index, identEnd), line }); index = identEnd; continue; }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1], prevPrev = tokens.length >= 2 ? tokens[tokens.length - 2] : undefined;
      parenControlStack.push(prev?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(prev.value) && !isMemberPunct(prevPrev));
      tokens.push({ kind: 'punct', value: '(', line }); index += 1; continue;
    }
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
    if (multi !== undefined) { tokens.push({ kind: 'punct', value: multi, line }); index += multi.length; continue; }
    const cpStr = String.fromCodePoint(source.codePointAt(index)!);
    tokens.push({ kind: 'punct', value: cpStr, line }); index += cpStr.length;
  }
  return tokens;
}

const isMemberPunct = (tok: Token | undefined): boolean => tok?.kind === 'punct' && (tok.value === '.' || tok.value === '?.');

function isCallSite(tokens: readonly Token[], idx: number): boolean {
  let j = idx + 1;
  while (j < tokens.length && tokens[j]!.kind === 'punct') {
    const v = tokens[j]!.value;
    if (v === '!' || v === '?.' || v === ')') { j += 1; continue; }
    if (v !== '<') break;
    let depth = 1;
    for (j += 1; j < tokens.length && depth > 0; j += 1) {
      if (tokens[j]!.kind === 'punct' && tokens[j]!.value === '<') depth += 1;
      else if (tokens[j]!.kind === 'punct' && tokens[j]!.value === '>') depth -= 1;
    }
  }
  const target = tokens[j];
  if (target?.kind === 'template' || target?.kind === 'template_head') return true;
  if (target?.kind !== 'punct' || target.value !== '(') return false;
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  return !(prev?.kind === 'ident' && prev.value === 'function') && !(prev?.kind === 'punct' && prev.value === '*' && tokens[idx - 2]?.value === 'function');
}

function extractSourceImportsAndLineHints(tokens: readonly Token[]): { readonly imports: readonly ScannedSourceImport[]; readonly lineHints: ReadonlyMap<string, number[]> } {
  const imports: ScannedSourceImport[] = [];
  const lineHints = new Map<string, number[]>();
  const skipIndices = new Set<number>();
  const pushHint = (key: string, lineNo: number): void => { const b = lineHints.get(key); if (b) b.push(lineNo); else lineHints.set(key, [lineNo]); };
  const recvBefore = (startIdx: number, allowOpt: boolean): string => {
    let r = startIdx;
    if (allowOpt && r >= 0 && tokens[r]!.kind === 'punct' && tokens[r]!.value === '?.') r -= 1;
    while (r >= 0 && tokens[r]!.kind === 'punct' && tokens[r]!.value === '!') r -= 1;
    return r >= 0 && tokens[r]!.kind === 'ident' ? tokens[r]!.value : '';
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!, prev = i > 0 ? tokens[i - 1] : undefined, isMember = isMemberPunct(prev);
    if (tok.kind === 'ident' && tok.value === 'import' && !isMember) {
      const next = tokens[i + 1];
      if (next?.kind === 'string') imports.push({ specifier: next.value, kind: 'import-statement', line: tok.line });
      else if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2], after = tokens[i + 3];
        if ((arg?.kind === 'string' || arg?.kind === 'template') && after?.kind === 'punct' && (after.value === ')' || after.value === ',')) imports.push({ specifier: arg.value, kind: 'dynamic-import', line: tok.line });
      } else {
        const isTypeOnly = next?.kind === 'ident' && next.value === 'type' && tokens[i + 2]?.value !== 'from' && tokens[i + 2]?.value !== ',';
        let brace = 0;
        for (let j = i + 1; j < tokens.length; j += 1) {
          const cur = tokens[j]!;
          skipIndices.add(j);
          if (cur.kind === 'ident' && cur.value === 'from' && brace === 0 && tokens[j + 1]?.kind === 'string') { imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line }); break; }
          if (cur.kind === 'punct' && cur.value === '{') brace += 1;
          else if (cur.kind === 'punct' && cur.value === '}') { if (brace === 0) break; brace -= 1; }
          else if (!(cur.kind === 'ident' || (cur.kind === 'punct' && (cur.value === ',' || cur.value === '*')) || (brace > 0 && cur.kind === 'string'))) break;
        }
      }
    } else if (tok.kind === 'ident' && tok.value === 'export' && !isMember) {
      let j = i + 1;
      const isTypeOnly = tokens[j]?.kind === 'ident' && tokens[j]!.value === 'type';
      if (isTypeOnly) j += 1;
      if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '*') {
        j += 1;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'as' && (tokens[j + 1]?.kind === 'ident' || tokens[j + 1]?.kind === 'string')) j += 2;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
      } else if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '{') {
        let valid = true;
        for (j += 1; j < tokens.length; j += 1) {
          const cur = tokens[j]!;
          if (cur.kind === 'punct' && cur.value === '}') { j += 1; break; }
          if (!(cur.kind === 'ident' || cur.kind === 'string' || (cur.kind === 'punct' && cur.value === ','))) { valid = false; break; }
        }
        if (valid && tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
      }
    } else if (tok.kind === 'ident' && tok.value === 'require' && !isMember && prev?.value !== 'function') {
      const open = tokens[i + 1], arg = tokens[i + 2], close = tokens[i + 3];
      if (open?.kind === 'punct' && open.value === '(' && (arg?.kind === 'string' || arg?.kind === 'template') && close?.kind === 'punct' && close.value === ')') imports.push({ specifier: arg.value, kind: 'require-call', line: tok.line });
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

function memberBinding(base: BindingSet, prop: string): BindingSet {
  if (base.size === 0) return EMPTY_BINDING;
  let out: Set<string> | null = null;
  const add = (tag: string): void => { (out ??= new Set()).add(tag); };
  for (const tag of base) {
    if (tag === 'ns:bun') { const s = BUN_SINK_EXPORTS[prop]; if (s) add(`sink:${s}`); }
    else if (tag === 'ns:deno') { if (prop === 'Command') add('sink:Deno.Command'); }
    else if (tag === 'ns:child_process') { if (BARE_PROCESS_EXECUTION_SINKS.has(prop)) add(`sink:${prop}`); }
    else if (tag === 'ns:module') { if (prop === 'createRequire') add('fn:createRequire'); }
    else if (tag === 'ns:global') { if (prop === 'Bun') add('ns:bun'); else if (prop === 'Deno') add('ns:deno'); else if (BARE_PROCESS_EXECUTION_SINKS.has(prop)) add(`sink:${prop}`); }
  }
  return out ?? EMPTY_BINDING;
}

const moduleNamespaceBinding = (specifier: string): BindingSet =>
  specifier === 'bun' ? BIND_BUN : specifier === 'child_process' || specifier === 'node:child_process' ? BIND_CHILD_PROCESS
    : specifier === 'module' || specifier === 'node:module' ? BIND_MODULE : EMPTY_BINDING;

function lookupScope(scope: Scope, name: string): BindingSet {
  let extra: BindingSet = EMPTY_BINDING;
  for (let c: Scope | null = scope; c !== null; c = c.parent) {
    const f = c.bindings.get(name);
    if (f !== undefined) return mergeBinding(f, extra);
    const cap = c.captured?.get(name);
    if (cap !== undefined) extra = mergeBinding(extra, cap);
  }
  const g = GLOBAL_BINDINGS[name];
  return g !== undefined ? mergeBinding(g, extra) : extra;
}

function captureBindings(scope: Scope): ReadonlyMap<string, BindingSet> | undefined {
  const seen = new Set<string>();
  let captured: Map<string, BindingSet> | undefined;
  for (let c: Scope | null = scope; c !== null; c = c.parent) {
    for (const [k, v] of c.bindings) { if (!seen.has(k)) { seen.add(k); if (v.size > 0) (captured ??= new Map()).set(k, v); } }
    if (c.captured) for (const [k, v] of c.captured) if (!seen.has(k) && v.size > 0) (captured ??= new Map()).set(k, mergeBinding(captured?.get(k) ?? EMPTY_BINDING, v));
  }
  return captured;
}

/** Syntax-directed scope & expression analyzer over clean ES JS from `Bun.Transpiler#transformSync`. */
function analyzeTranspiledJs(
  jsCode: string,
  collectProcessCalls: boolean,
): { readonly runtimeImports: readonly RuntimeImportCall[]; readonly processCalls: readonly DetectedSinkCall[] } {
  const tokens = tokenizeJs(jsCode, false);
  const runtimeImports: RuntimeImportCall[] = [];
  const processCalls: DetectedSinkCall[] = [];
  const deferredBodies: Array<{ readonly scope: Scope; readonly start: number; readonly end: number }> = [];
  let pos = 0, limit = tokens.length, weakDepth = 0;
  let activeRootScope: Scope | null = null;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const isPunct = (value: string, offset = 0): boolean => peek(offset)?.kind === 'punct' && peek(offset)!.value === value;
  const isIdent = (value: string, offset = 0): boolean => peek(offset)?.kind === 'ident' && peek(offset)!.value === value;
  const matchClose = (openVal: string, closeVal: string, start = pos): number => {
    let depth = 0;
    for (let i = start; i < limit; i += 1) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && t.value === openVal) depth += 1;
      else if (t.kind === 'punct' && t.value === closeVal && --depth === 0) return i;
    }
    return limit;
  };
  const withBound = <T>(bound: number, fn: () => T): T => { const prev = limit; limit = bound; try { return fn(); } finally { limit = prev; } };
  const inDelimited = (open: string, close: string, fn: () => void): void => { const c = matchClose(open, close); pos += 1; withBound(c, fn); pos = Math.min(c + 1, limit); };

  type ScopeSnapshot = Map<Scope, Map<string, BindingSet>>;
  const snapshotScopes = (scope: Scope): ScopeSnapshot => { const s: ScopeSnapshot = new Map(); for (let c: Scope | null = scope; c !== null; c = c.parent) s.set(c, new Map(c.bindings)); return s; };
  const restoreScopes = (snap: ScopeSnapshot): void => { for (const [s, saved] of snap) { s.bindings.clear(); for (const [k, v] of saved) s.bindings.set(k, v); } };
  const mergeScopes = (snap: ScopeSnapshot): void => { for (const [s, saved] of snap) for (const [k, v] of saved) { const cur = s.bindings.get(k); s.bindings.set(k, cur !== undefined ? mergeBinding(cur, v) : v); } };
  const isInsideActiveRoot = (target: Scope): boolean => { if (activeRootScope === null) return true; for (let c: Scope | null = target; c !== null; c = c.parent) if (c === activeRootScope) return true; return false; };
  const updateScopeBinding = (scope: Scope, name: string, binding: BindingSet, weak = false): void => {
    for (let c: Scope | null = scope; c !== null; c = c.parent) {
      const prev = c.bindings.get(name);
      if (prev !== undefined) { c.bindings.set(name, weak || weakDepth > 0 || !isInsideActiveRoot(c) ? mergeBinding(prev, binding) : binding); return; }
    }
  };
  const emitSinkCalls = (binding: BindingSet, hintKey: string): void => {
    if (!collectProcessCalls || binding.size === 0) return;
    const sinks: string[] = [];
    for (const tag of binding) if (tag.startsWith('sink:')) sinks.push(tag.slice(5));
    if (sinks.length > 0) processCalls.push({ sinks, hintKey });
  };
  const parseFunctionBody = (fnScope: Scope): void => {
    if (isPunct('{')) { const c = matchClose('{', '}'); deferredBodies.push({ scope: fnScope, start: pos + 1, end: c }); pos = Math.min(c + 1, limit); }
    else { const prevRoot = activeRootScope; activeRootScope = fnScope; try { parseExpression(fnScope, false); } finally { activeRootScope = prevRoot; } }
  };

  type ExprVal = { readonly binding: BindingSet; readonly hintKey: string; readonly recv: string; readonly identName?: string };
  const NONE: ExprVal = { binding: EMPTY_BINDING, hintKey: '', recv: '' };
  const scanExprSpan = (scope: Scope): void => { while (pos < limit) { const b = pos; parseExpression(scope, true); if (pos === b) pos += 1; } };
  const scanCommaExprs = (scope: Scope): void => { while (pos < limit) { const b = pos; if (isPunct(',')) { pos += 1; continue; } if (isPunct('...')) pos += 1; parseExpression(scope, false); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; } };

  const bindPattern = (scope: Scope, sourceBinding: BindingSet): void => {
    if (isPunct('...')) pos += 1;
    const tok = peek();
    if (!tok || pos >= limit) return;
    if (tok.kind === 'ident') { scope.bindings.set(tok.value, sourceBinding); pos += 1; }
    else if (isPunct('{')) {
      inDelimited('{', '}', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct('...')) { pos += 1; bindPattern(scope, EMPTY_BINDING); }
          else {
            let propName: string | null = null;
            if (isPunct('[')) {
              const cb = matchClose('[', ']');
              if (cb === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template')) propName = tokens[pos + 1]!.value;
              inDelimited('[', ']', () => scanExprSpan(scope));
            } else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') { propName = peek()!.value; pos += 1; }
            else { pos += 1; continue; }
            const member = propName !== null ? memberBinding(sourceBinding, propName) : EMPTY_BINDING;
            if (isPunct(':')) { pos += 1; bindPattern(scope, member); }
            else if (propName !== null) scope.bindings.set(propName, member);
          }
          if (isPunct('=')) { pos += 1; parseExpression(scope, false); }
          if (isPunct(',')) pos += 1;
          if (pos === b) pos += 1;
        }
      });
    } else if (isPunct('[')) {
      inDelimited('[', ']', () => {
        while (pos < limit) { const b = pos; if (isPunct(',')) { pos += 1; continue; } bindPattern(scope, EMPTY_BINDING); if (isPunct('=')) { pos += 1; parseExpression(scope, false); } if (isPunct(',')) pos += 1; if (pos === b) pos += 1; }
      });
    }
    if (pos < limit && isPunct('=')) { pos += 1; parseExpression(scope, false); }
  };

  const deferFunction = (parentScope: Scope, bindName?: string): void => {
    const fnScope: Scope = { bindings: new Map(), parent: parentScope, captured: captureBindings(parentScope) };
    if (bindName) fnScope.bindings.set(bindName, EMPTY_BINDING);
    if (isPunct('(')) inDelimited('(', ')', () => { while (pos < limit) { const b = pos; bindPattern(fnScope, EMPTY_BINDING); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; } });
    if (isPunct('=>')) pos += 1;
    parseFunctionBody(fnScope);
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
    if (isIdent('extends')) { pos += 1; parseExpression(parentScope, false); }
    if (!isPunct('{')) return;
    inDelimited('{', '}', () => {
      while (pos < limit) {
        const b = pos;
        if (isPunct(';')) { pos += 1; continue; }
        if (isIdent('static') && isPunct('{', 1)) {
          pos += 1; const sb = matchClose('{', '}');
          deferredBodies.push({ scope: { bindings: new Map(), parent: parentScope, captured: captureBindings(parentScope) }, start: pos + 1, end: sb });
          pos = Math.min(sb + 1, limit); continue;
        }
        skipMemberModifiers(true);
        if (isPunct('[')) inDelimited('[', ']', () => scanExprSpan(parentScope));
        else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number' || isPunct('#')) { if (isPunct('#')) pos += 1; if (pos < limit) pos += 1; }
        else { pos += 1; continue; }
        if (isPunct('(')) deferFunction(parentScope);
        else if (isPunct('=')) { pos += 1; parseExpression(parentScope, false); }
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
    const tok = peek();
    if (!tok || pos >= limit) return NONE;
    if (isArrowStart()) {
      if (isIdent('async')) pos += 1;
      if (peek()?.kind === 'ident' && isPunct('=>', 1)) {
        const fnScope: Scope = { bindings: new Map([[peek()!.value, EMPTY_BINDING]]), parent: scope, captured: captureBindings(scope) };
        pos += 2; parseFunctionBody(fnScope); return NONE;
      }
      deferFunction(scope); return NONE;
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      if (isIdent('async')) pos += 1;
      pos += 1; if (isPunct('*')) pos += 1;
      const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined;
      deferFunction(scope, fnName); return NONE;
    }
    if (isIdent('class')) {
      pos += 1; const classScope: Scope = { bindings: new Map(), parent: scope };
      if (peek()?.kind === 'ident' && !isIdent('extends')) { classScope.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; }
      parseClassBody(classScope); return NONE;
    }
    if (isIdent('new')) {
      if (isPunct('.', 1)) { pos += 3; return NONE; }
      pos += 1; const ctor = parseMemberChain(scope, false);
      emitSinkCalls(ctor.binding, ctor.hintKey);
      if (isPunct('(')) inDelimited('(', ')', () => scanCommaExprs(scope));
      return NONE;
    }
    if (isIdent('await') || isIdent('typeof') || isIdent('void') || isIdent('delete') || isIdent('yield')) {
      const keep = isIdent('await'); pos += 1; if (isPunct('*')) pos += 1;
      const inner = parseUnaryAndPostfix(scope); return keep ? inner : NONE;
    }
    if (isPunct('(')) {
      let last: ExprVal = NONE;
      inDelimited('(', ')', () => { while (pos < limit) { const b = pos; last = parseExpression(scope, false); if (isPunct(',')) pos += 1; if (pos === b) pos += 1; } });
      return { binding: last.binding, hintKey: last.hintKey, recv: '' };
    }
    if (isPunct('[')) { inDelimited('[', ']', () => scanCommaExprs(scope)); return NONE; }
    if (isPunct('{')) {
      inDelimited('{', '}', () => {
        while (pos < limit) {
          const b = pos;
          if (isPunct('...')) { pos += 1; parseExpression(scope, false); }
          else {
            skipMemberModifiers(false);
            if (isPunct('[')) inDelimited('[', ']', () => scanExprSpan(scope));
            else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') pos += 1;
            else { pos += 1; continue; }
            if (isPunct('(')) deferFunction(scope);
            else if (isPunct(':')) { pos += 1; parseExpression(scope, false); }
          }
          if (isPunct(',')) pos += 1;
          if (pos === b) pos += 1;
        }
      });
      return NONE;
    }
    if (tok.kind === 'template_head') { pos += 1; parseTemplateRest(scope); return NONE; }
    if (tok.kind === 'ident') { pos += 1; return { binding: lookupScope(scope, tok.value), hintKey: `id:${tok.value}`, recv: tok.value, identName: tok.value }; }
    pos += 1; return NONE;
  };

  const parseMemberChain = (scope: Scope, allowCalls: boolean): ExprVal => {
    const startToken = peek();
    let current = parsePrimary(scope), isBareImport = startToken?.kind === 'ident' && startToken.value === 'import';
    while (pos < limit) {
      if ((isPunct('.') || isPunct('?.')) && peek(1)?.kind === 'ident') {
        const prop = peek(1)!.value; pos += 2;
        current = { binding: memberBinding(current.binding, prop), hintKey: `mem:${current.recv}.${prop}`, recv: prop };
      } else if (isPunct('[') || (isPunct('?.') && isPunct('[', 1))) {
        if (isPunct('?.')) pos += 1;
        const close = matchClose('[', ']');
        const lit = close === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template') ? tokens[pos + 1]!.value : null;
        inDelimited('[', ']', () => scanExprSpan(scope));
        current = { binding: lit !== null ? memberBinding(current.binding, lit) : EMPTY_BINDING, hintKey: lit !== null ? `key:${current.recv}.${lit}` : current.hintKey, recv: '' };
      } else if (allowCalls && (isPunct('(') || (isPunct('?.') && isPunct('(', 1)))) {
        if (isPunct('?.')) pos += 1;
        const close = matchClose('(', ')'), firstArg = tokens[pos + 1];
        const firstArgLit = (firstArg?.kind === 'string' || firstArg?.kind === 'template')
          && (pos + 2 === close || (tokens[pos + 2]?.kind === 'punct' && tokens[pos + 2]!.value === ',')) ? firstArg.value : null;
        let callBinding: BindingSet = EMPTY_BINDING, nextHint = '';
        if (isBareImport && firstArgLit !== null) { runtimeImports.push({ specifier: firstArgLit, kind: 'dynamic-import' }); callBinding = mergeBinding(callBinding, moduleNamespaceBinding(firstArgLit)); }
        if (current.binding.has('fn:require') && firstArgLit !== null) { runtimeImports.push({ specifier: firstArgLit, kind: 'require-call', hintKey: current.hintKey }); callBinding = mergeBinding(callBinding, moduleNamespaceBinding(firstArgLit)); }
        if (current.binding.has('fn:createRequire')) { callBinding = mergeBinding(callBinding, BIND_REQUIRE); nextHint = current.hintKey; }
        emitSinkCalls(current.binding, current.hintKey);
        inDelimited('(', ')', () => scanCommaExprs(scope));
        current = { binding: callBinding, hintKey: nextHint, recv: '' };
      } else if (allowCalls && (peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
        emitSinkCalls(current.binding, current.hintKey);
        const isHead = peek()!.kind === 'template_head'; pos += 1;
        if (isHead) parseTemplateRest(scope);
        current = NONE;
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
        restoreScopes(pre);
        const whenFalse = isPunct(':') ? (pos += 1, parseExpression(scope, false)) : NONE;
        mergeScopes(afterTrue);
        result = { binding: mergeBinding(whenTrue.binding, whenFalse.binding), hintKey: whenTrue.binding.size > 0 ? whenTrue.hintKey : whenFalse.hintKey, recv: '' };
        continue;
      }
      if (tok.kind === 'punct' && (tok.value === '=' || tok.value === '&&=' || tok.value === '||=' || tok.value === '??=')) {
        const isCond = tok.value !== '='; pos += 1;
        const pre = isCond ? snapshotScopes(scope) : null, rhs = parseExpression(scope, false);
        if (pre !== null) mergeScopes(pre);
        if (result.identName) updateScopeBinding(scope, result.identName, rhs.binding, isCond);
        result = isCond ? { binding: mergeBinding(result.binding, rhs.binding), hintKey: rhs.binding.size > 0 ? rhs.hintKey : result.hintKey, recv: '' } : rhs;
        continue;
      }
      if (tok.kind === 'punct' && (tok.value === '&&' || tok.value === '||' || tok.value === '??')) {
        pos += 1; const pre = snapshotScopes(scope), rhs = parseUnaryAndPostfix(scope);
        mergeScopes(pre);
        result = { binding: mergeBinding(result.binding, rhs.binding), hintKey: rhs.binding.size > 0 ? rhs.hintKey : result.hintKey, recv: '' };
        continue;
      }
      if ((tok.kind === 'punct' || tok.kind === 'ident') && BINARY_OPS.has(tok.value)) { pos += 1; parseUnaryAndPostfix(scope); result = NONE; continue; }
      break;
    }
    return result;
  };

  const parseImportStatement = (scope: Scope): void => {
    pos += 1;
    if (peek()?.kind === 'string') { runtimeImports.push({ specifier: peek()!.value, kind: 'import-statement' }); pos += 1; return; }
    let defaultLocal: string | null = null, nsLocal: string | null = null;
    const named: Array<{ imported: string; local: string }> = [];
    while (pos < limit && !isPunct(';')) {
      if (isIdent('from') && peek(1)?.kind === 'string') {
        const spec = peek(1)!.value; pos += 2; runtimeImports.push({ specifier: spec, kind: 'import-statement' });
        const nsBinding = moduleNamespaceBinding(spec);
        if (defaultLocal) scope.bindings.set(defaultLocal, nsBinding);
        if (nsLocal) scope.bindings.set(nsLocal, nsBinding);
        for (const item of named) scope.bindings.set(item.local, memberBinding(nsBinding, item.imported));
        return;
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
  };

  const parseOneStatement = (scope: Scope): void => {
    if (isPunct(';')) { pos += 1; return; }
    if (isIdent('import') && !isPunct('(', 1) && !isPunct('.', 1)) { parseImportStatement(scope); return; }
    if (isIdent('export')) {
      pos += 1;
      if (isIdent('default')) {
        pos += 1; if ((isIdent('async') && isIdent('function', 1)) || isIdent('function') || isIdent('class')) return;
        parseExpression(scope, true);
      } else if (isPunct('*')) {
        pos += 1; if (isIdent('as') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) pos += 2;
        if (isIdent('from') && peek(1)?.kind === 'string') { runtimeImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; }
      } else if (isPunct('{')) {
        pos = Math.min(matchClose('{', '}') + 1, limit);
        if (isIdent('from') && peek(1)?.kind === 'string') { runtimeImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; }
      }
      return;
    }
    if (isIdent('const') || isIdent('let') || isIdent('var')) {
      pos += 1;
      while (pos < limit && !isPunct(';')) {
        const patStart = pos;
        if (peek()?.kind === 'ident' && isPunct('=', 1)) { const name = peek()!.value; pos += 2; scope.bindings.set(name, parseExpression(scope, false).binding); }
        else if (isPunct('{') || isPunct('[')) {
          const close = matchClose(peek()!.value, isPunct('{') ? '}' : ']');
          if (tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') {
            const saved = pos; pos = close + 2; const initBinding = parseExpression(scope, false).binding, afterInit = pos;
            pos = saved; bindPattern(scope, initBinding); pos = afterInit;
          } else bindPattern(scope, EMPTY_BINDING);
        } else bindPattern(scope, EMPTY_BINDING);
        if (pos === patStart) pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
      if (isPunct(';')) pos += 1;
      return;
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      if (isIdent('async')) pos += 1;
      pos += 1; if (isPunct('*')) pos += 1;
      if (peek()?.kind === 'ident') { scope.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; }
      deferFunction(scope); return;
    }
    if (isIdent('class')) { pos += 1; if (peek()?.kind === 'ident' && !isIdent('extends')) { scope.bindings.set(peek()!.value, EMPTY_BINDING); pos += 1; } parseClassBody(scope); return; }
    if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList({ bindings: new Map(), parent: scope }, pos + 1, c); pos = Math.min(c + 1, limit); return; }
    if (isIdent('for') || isIdent('catch')) {
      const isCatch = isIdent('catch'); pos += 1; if (!isCatch && isIdent('await')) pos += 1;
      const pre = isCatch ? null : snapshotScopes(scope), inner: Scope = { bindings: new Map(), parent: scope };
      if (isPunct('(')) {
        if (isCatch) inDelimited('(', ')', () => { while (pos < limit) { const b = pos; bindPattern(inner, EMPTY_BINDING); if (pos === b) pos += 1; } });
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
        const pre = snapshotScopes(scope);
        if (pos < limit) parseOneStatement(scope);
        if (isIdent('else')) { const afterThen = snapshotScopes(scope); restoreScopes(pre); pos += 1; if (pos < limit) parseOneStatement(scope); mergeScopes(afterThen); }
        else mergeScopes(pre);
      } else if (kw === 'switch') { weakDepth += 1; try { if (pos < limit) parseOneStatement(scope); } finally { weakDepth -= 1; } }
      else { const pre = kw === 'while' ? snapshotScopes(scope) : null; if (pos < limit) parseOneStatement(scope); if (pre !== null) mergeScopes(pre); }
      return;
    }
    if (isIdent('try')) {
      pos += 1; const pre = snapshotScopes(scope);
      if (isPunct('{')) { const c = matchClose('{', '}'); parseStatementList({ bindings: new Map(), parent: scope }, pos + 1, c); pos = Math.min(c + 1, limit); }
      if (isIdent('catch')) { const afterTry = snapshotScopes(scope); mergeScopes(pre); parseOneStatement(scope); mergeScopes(afterTry); } else mergeScopes(pre);
      if (isIdent('finally')) { pos += 1; if (pos < limit) parseOneStatement(scope); }
      return;
    }
    if (isIdent('do')) {
      pos += 1; if (pos < limit) parseOneStatement(scope);
      if (isIdent('while')) { pos += 1; if (isPunct('(')) inDelimited('(', ')', () => scanExprSpan(scope)); }
      if (isPunct(';')) pos += 1;
      return;
    }
    if (isIdent('else') || isIdent('finally') || isIdent('default') || isIdent('debugger') || isIdent('break') || isIdent('continue') || isIdent('case') || isIdent('return') || isIdent('throw')) {
      const takesExpr = isIdent('case') || isIdent('return') || isIdent('throw'), takesLabel = isIdent('break') || isIdent('continue');
      pos += 1;
      if (takesExpr && !isPunct(';') && !isPunct('}') && !isPunct(':')) parseExpression(scope, true);
      else if (takesLabel && peek()?.kind === 'ident') pos += 1;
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
        return prev === undefined || (prev.kind === 'punct' && (prev.value === ';' || prev.value === '}'));
      };
      for (let scan = start; scan < limit; scan += 1) {
        const t = tokens[scan]!;
        if (t.kind === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
          scan = matchClose(t.value, t.value === '{' ? '}' : t.value === '(' ? ')' : ']', scan);
        } else if (t.kind === 'ident' && t.value === 'function' && isDeclStart(scan, true)) {
          const nIdx = tokens[scan + 1]?.value === '*' ? scan + 2 : scan + 1;
          if (tokens[nIdx]?.kind === 'ident') scope.bindings.set(tokens[nIdx]!.value, EMPTY_BINDING);
        } else if (t.kind === 'ident' && t.value === 'class' && isDeclStart(scan, false) && tokens[scan + 1]?.kind === 'ident' && tokens[scan + 1]!.value !== 'extends') {
          scope.bindings.set(tokens[scan + 1]!.value, EMPTY_BINDING);
        }
      }
      pos = start;
      while (pos < limit) { const b = pos; parseOneStatement(scope); if (pos === b) pos += 1; }
    });
    pos = savedPos;
  };

  parseStatementList({ bindings: new Map(), parent: null }, 0, tokens.length);
  for (let i = 0; i < deferredBodies.length; i += 1) {
    const body = deferredBodies[i]!;
    activeRootScope = body.scope;
    parseStatementList(body.scope, body.start, body.end);
  }
  activeRootScope = null;
  return { runtimeImports, processCalls };
}

const mapTranspilerKind = (kind: string): ImportReferenceKind =>
  kind === 'require-call' ? 'require-call' : kind === 'dynamic-import' ? 'dynamic-import' : 'import-statement';

/**
 * Run the declarative `CodeBoundaries` rule against a repository checkout.
 * Reads `.ai/harness/policy.json` via `readWorkflowPolicyFile`, applies Git ignore
 * rules and path-component exclusions, scans TS/JS files with `Bun.Transpiler`,
 * checks retired paths, and delegates evaluation to `evaluateCodeBoundaries`.
 */
export function runCodeBoundariesCheck(input: { readonly cwd: string }): { readonly result: CodeBoundariesResult; readonly lines: readonly string[] } {
  const finish = (result: CodeBoundariesResult) => ({ result, lines: describeCodeBoundaries(result) });
  const repoRoot = resolve(input.cwd);
  try {
    if (!statSync(repoRoot).isDirectory()) return finish(codeBoundariesError(`repository path is not a directory: ${input.cwd}`, 'repository_unavailable'));
  } catch (error) { return finish(codeBoundariesError(`repository path is unavailable: ${input.cwd} (${firstErrorLine(error)})`, 'repository_unavailable')); }

  let policy;
  try { policy = readWorkflowPolicyFile(repoRoot); } catch (error) {
    const message = firstErrorLine(error);
    return finish(codeBoundariesError(message, message.startsWith('invalid workflow policy JSON') ? 'policy_invalid' : 'policy_unreadable'));
  }

  const configRead = readCodeBoundariesConfig(policy);
  if (configRead.status === 'absent') return finish(codeBoundariesSkipped('no rules.CodeBoundaries configuration in .ai/harness/policy.json'));
  if (configRead.status === 'invalid') return finish(codeBoundariesError(configRead.message, configRead.code));
  const { config } = configRead;
  if (!config.enabled) return finish(codeBoundariesSkipped('rules.CodeBoundaries.enabled is false in .ai/harness/policy.json'));

  try {
    const scanRoots = new Set<string>([...config.pure_roots, ...config.forbid_imports.map((rule) => rule.from), ...config.no_intra_layer_cycles]);
    const scannedFileSet = new Set<string>();
    for (const root of scanRoots) collectSourceFilesUnderRoot(repoRoot, root, scannedFileSet);
    const files = filterGitIgnoredFiles(repoRoot, [...scannedFileSet].sort(compareStrings));
    const checkoutFs = createCheckoutResolverFs(repoRoot);
    const imports: CodeBoundariesImportEdge[] = [];
    const processCalls: CodeBoundariesProcessCall[] = [];

    for (const file of files) {
      const source = readFileSync(resolve(repoRoot, file), 'utf8'), loader = loaderForFile(file), transpiler = TRANSPILERS[loader];
      let scannedByTranspiler, transpiledJs: string;
      try { scannedByTranspiler = transpiler.scanImports(source); transpiledJs = transpiler.transformSync(source); }
      catch (error) { return finish(codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed')); }

      const inPureRoot = config.pure_roots.some((root) => pathMatchesPrefix(file, root));
      const analyzed = analyzeTranspiledJs(transpiledJs, inPureRoot);
      const { imports: sourceImports, lineHints } = extractSourceImportsAndLineHints(tokenizeJs(source, loader !== 'ts'));
      const sourceBuckets = new Map<string, number[]>(), runtimeCounts = new Map<string, number>(), runtimeRequireIdx = new Map<string, number[]>();
      sourceImports.forEach((entry, idx) => { const b = sourceBuckets.get(entry.specifier); if (b) b.push(idx); else sourceBuckets.set(entry.specifier, [idx]); });
      analyzed.runtimeImports.forEach((entry, idx) => {
        runtimeCounts.set(entry.specifier, (runtimeCounts.get(entry.specifier) ?? 0) + 1);
        if (entry.kind === 'require-call') { const q = runtimeRequireIdx.get(entry.specifier); if (q) q.push(idx); else runtimeRequireIdx.set(entry.specifier, [idx]); }
      });

      const hintCursors = new Map<string, number>(), consumed = new Set<number>(), consumedRuntime = new Set<number>();
      const nextHintLine = (hintKey: string): number | null => {
        if (!hintKey) return null;
        const key = lineHints.has(`call:${hintKey}`) ? `call:${hintKey}` : hintKey;
        const candidates = lineHints.get(key), cursor = hintCursors.get(key) ?? 0;
        if (!candidates || cursor >= candidates.length) return null;
        hintCursors.set(key, cursor + 1);
        return candidates[cursor]!;
      };
      const consumeRequire = (specifier: string): boolean => {
        const reqQueue = runtimeRequireIdx.get(specifier);
        if (!reqQueue || reqQueue.length === 0) return false;
        consumedRuntime.add(reqQueue.shift()!);
        return true;
      };
      const pushImport = (specifier: string, refKind: ImportReferenceKind, line: number | null): void => {
        imports.push({ file, specifier, resolved_path: resolveRelativeImportPath(file, specifier, checkoutFs, refKind), line });
      };

      for (const entry of scannedByTranspiler) {
        const refKind = mapTranspilerKind(entry.kind), remainingRuntime = runtimeCounts.get(entry.path) ?? 0;
        if (refKind === 'require-call') { if (!consumeRequire(entry.path)) continue; }
        else if (JSX_SYNTHETIC_RUNTIME_SPECIFIERS.has(entry.path) && !(sourceBuckets.get(entry.path)?.length) && remainingRuntime <= 0) continue;
        if (remainingRuntime > 0) runtimeCounts.set(entry.path, remainingRuntime - 1);
        const bucket = sourceBuckets.get(entry.path), matchedIdx = bucket && bucket.length > 0 ? bucket.shift()! : -1;
        pushImport(entry.path, refKind, matchedIdx >= 0 ? (consumed.add(matchedIdx), sourceImports[matchedIdx]!.line) : null);
      }
      sourceImports.forEach((entry, idx) => {
        if (!consumed.has(idx) && (entry.kind !== 'require-call' || consumeRequire(entry.specifier))) pushImport(entry.specifier, entry.kind, entry.line);
      });
      analyzed.runtimeImports.forEach((entry, idx) => {
        if (entry.kind === 'require-call' && !consumedRuntime.has(idx)) pushImport(entry.specifier, 'require-call', nextHintLine(entry.hintKey ?? ''));
      });
      if (inPureRoot) for (const call of analyzed.processCalls) { const line = nextHintLine(call.hintKey); for (const sink of call.sinks) processCalls.push({ file, sink, line }); }
    }

    const existingRetiredPaths = config.retired_paths.filter((retiredPath) => {
      const kind = inspectPathWithinRepo(repoRoot, retiredPath);
      return kind === 'file' || kind === 'directory' || kind === 'symlink_leaf' || kind === 'other';
    });
    return finish(evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths }));
  } catch (error) { return finish(codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed')); }
}
