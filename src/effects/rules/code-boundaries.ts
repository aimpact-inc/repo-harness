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
interface DetectedSinkCall { readonly sink: string; readonly hintKey: string; }
type SinkBinding =
  | { readonly kind: 'bun_namespace' | 'deno_namespace' | 'child_process_namespace' | 'global_object' | 'local' }
  | { readonly kind: 'sink'; readonly name: string };
interface Scope { readonly bindings: Map<string, SinkBinding>; readonly parent: Scope | null; }
type PathInspection = 'missing' | 'symlink_ancestor' | 'symlink_leaf' | 'file' | 'directory' | 'other';

const firstErrorLine = (error: unknown): string =>
  error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);
const normalizePosixRelative = (repoRoot: string, absolutePath: string): string =>
  relative(repoRoot, absolutePath).replaceAll('\\', '/');
const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const hasExcludedSegment = (path: string): boolean => path.split('/').some((seg) => IGNORED_DIRECTORY_NAMES.has(seg));
const loaderForFile = (path: string): TranspilerLoader =>
  path.endsWith('.tsx') ? 'tsx' : /\.(?:[cm]?ts)$/u.test(path) ? 'ts' : 'jsx';

function inspectPathWithinRepo(repoRoot: string, repoRelativePath: string): PathInspection {
  const segments = repoRelativePath.split('/').filter(Boolean);
  if (segments.length === 0) return 'missing';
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
  if (inside.status !== 0) {
    if (/not a git repository/i.test(inside.stderr ?? '')) return files;
    throw new Error(`git rev-parse exited ${inside.status}: ${(inside.stderr ?? '').trim()}`);
  }
  if (inside.stdout.trim() !== 'true') return files;
  const check = gitSpawnSync(['-C', repoRoot, 'check-ignore', '-z', '--stdin'], {
    input: `${files.join('\0')}\0`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  if (check.error) throw new Error(`git check-ignore failed: ${check.error.message}`);
  if (check.status === 1) return files;
  if (check.status !== 0) throw new Error(`git check-ignore exited ${check.status}: ${(check.stderr ?? '').trim()}`);
  const ignored = new Set(check.stdout.split('\0').filter(Boolean));
  return files.filter((file) => !ignored.has(file));
}

function createCheckoutResolverFs(repoRoot: string): RelativeImportResolverFs {
  const fileCache = new Map<string, boolean>();
  const textCache = new Map<string, string | null>();
  const isFile = (path: string): boolean => {
    const cached = fileCache.get(path);
    if (cached !== undefined) return cached;
    const ok = inspectPathWithinRepo(repoRoot, path) === 'file';
    fileCache.set(path, ok);
    return ok;
  };
  const readFile = (path: string): string | null => {
    const cached = textCache.get(path);
    if (cached !== undefined) return cached;
    const text = isFile(path) ? readFileSync(resolve(repoRoot, path), 'utf8') : null;
    textCache.set(path, text);
    return text;
  };
  return { isFile, readFile };
}

const isIdentStart = (ch: string): boolean => { const c = ch.charCodeAt(0); return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36; };
const isIdentPart = (ch: string): boolean => { const c = ch.charCodeAt(0); return isIdentStart(ch) || (c >= 48 && c <= 57); };
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v' };

function canStartExprLiteral(prev: Token | undefined, prevWasControl: boolean): boolean {
  if (prev === undefined) return true;
  if (prev.kind === 'ident') return EXPR_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind !== 'punct') return false;
  return prev.value === ')' ? prevWasControl : prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
}

function tokenizeJs(source: string, allowJsx: boolean): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let index = 0;
  let line = 1;
  let braceDepth = 0;
  let lastParenWasControl = false;
  const parenControlStack: boolean[] = [];
  const braceExitStack: Array<{ depth: number; mode: 'template' | 'jsx_child' | 'jsx_attr'; savedJsxDepth: number }> = [];
  let jsxTagDepth = 0;

  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    index = nl < 0 ? length : nl + 1;
    if (nl >= 0) line += 1;
  }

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
        jsxTagDepth = 0;
        return;
      }
      if (ch === '\n') line += 1;
      value += ch;
      index += 1;
    }
  };

  const peekJsxTagStart = (pos: number): boolean => {
    if (source[pos + 1] === '>') return true;
    if (!isIdentStart(source[pos + 1] ?? '')) return false;
    let scan = pos + 2;
    while (scan < length && (isIdentPart(source[scan]!) || '.:-'.includes(source[scan]!))) scan += 1;
    if (source[scan] === '<') {
      let depth = 1;
      for (scan += 1; scan < length && depth > 0; scan += 1) {
        if (source[scan] === '<') depth += 1;
        else if (source[scan] === '>') depth -= 1;
        else if (source[scan] === '\n' || source[scan] === ';') return false;
      }
    }
    if (source[scan] === '>' || source.startsWith('/>', scan)) return true;
    if (!/\s/.test(source[scan] ?? '')) return false;
    while (scan < length && /\s/.test(source[scan]!)) scan += 1;
    const next = source[scan];
    if (next === '>' || source.startsWith('/>', scan) || next === '{') return true;
    if (next !== undefined && isIdentStart(next)) {
      const start = scan;
      while (scan < length && isIdentPart(source[scan]!)) scan += 1;
      return source.slice(start, scan) !== 'extends';
    }
    return false;
  };

  const continueJsxOpenTag = (): 'self_closing' | 'opened' | 'in_attr_expr' => {
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; continue; }
      if (ch === '\'' || ch === '"') {
        index += 1;
        while (index < length && source[index] !== ch) { if (source[index] === '\n') line += 1; index += 1; }
        if (index < length) index += 1;
        continue;
      }
      if (ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_attr', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return 'in_attr_expr'; }
      if (source.startsWith('/>', index)) { index += 2; return 'self_closing'; }
      if (ch === '>') { index += 1; jsxTagDepth += 1; return 'opened'; }
      index += 1;
    }
    return 'self_closing';
  };

  const consumeJsxChildren = (): void => {
    while (index < length && jsxTagDepth > 0) {
      const ch = source[index]!;
      if (ch === '\n') { line += 1; index += 1; continue; }
      if (ch === '{') { index += 1; braceExitStack.push({ depth: braceDepth, mode: 'jsx_child', savedJsxDepth: jsxTagDepth }); jsxTagDepth = 0; return; }
      if (ch === '<') {
        if (source[index + 1] === '/') {
          index += 2;
          while (index < length && source[index] !== '>') { if (source[index] === '\n') line += 1; index += 1; }
          if (index < length) index += 1;
          jsxTagDepth -= 1;
          if (jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line });
          continue;
        }
        if (peekJsxTagStart(index)) {
          index += 1;
          const out = source[index] === '>' ? (index += 1, jsxTagDepth += 1, 'opened' as const) : continueJsxOpenTag();
          if (out === 'in_attr_expr') return;
          continue;
        }
      }
      index += 1;
    }
  };

  while (index < length) {
    const ch = source[index]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\uFEFF') { index += 1; continue; }
    if (ch === '\n') { line += 1; index += 1; continue; }
    if (source.startsWith('//', index)) { index += 2; while (index < length && source[index] !== '\n') index += 1; continue; }
    if (source.startsWith('/*', index)) {
      index += 2;
      while (index < length && !source.startsWith('*/', index)) { if (source[index] === '\n') line += 1; index += 1; }
      index = Math.min(index + 2, length);
      continue;
    }

    const prevWasControl = lastParenWasControl;
    lastParenWasControl = false;

    if (ch === '\'' || ch === '"') {
      const startLine = line;
      index += 1;
      let value = '';
      while (index < length) {
        const c = source[index]!;
        if (c === '\\') { value += readJsEscape(); continue; }
        if (c === ch) { index += 1; break; }
        if (c === '\n') { line += 1; index += 1; break; }
        value += c;
        index += 1;
      }
      tokens.push({ kind: 'string', value, line: startLine });
      continue;
    }
    if (ch === '`') { index += 1; readTemplateChunk(true); continue; }
    if (allowJsx && ch === '<' && canStartExprLiteral(tokens[tokens.length - 1], prevWasControl) && peekJsxTagStart(index)) {
      const startLine = line;
      index += 1;
      const out = source[index] === '>' ? (index += 1, jsxTagDepth += 1, 'opened' as const) : continueJsxOpenTag();
      if (out === 'self_closing') tokens.push({ kind: 'jsx', value: '', line: startLine });
      else if (out === 'opened') consumeJsxChildren();
      continue;
    }
    if (ch === '/' && canStartExprLiteral(tokens[tokens.length - 1], prevWasControl)) {
      let scan = index + 1;
      let inClass = false;
      let closed = false;
      while (scan < length) {
        const c = source[scan]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\') { scan += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; scan += 1; while (scan < length && /[A-Za-z]/.test(source[scan]!)) scan += 1; break; }
        scan += 1;
      }
      if (closed) { tokens.push({ kind: 'regex', value: source.slice(index, scan), line }); index = scan; continue; }
    }
    if (ch >= '0' && ch <= '9') {
      const start = index;
      for (index += 1; index < length && /[0-9A-Za-z_.]/.test(source[index]!); index += 1) { /* scan */ }
      tokens.push({ kind: 'number', value: source.slice(start, index), line });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = index;
      for (index += 1; index < length && isIdentPart(source[index]!); index += 1) { /* scan */ }
      tokens.push({ kind: 'ident', value: source.slice(start, index), line });
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens.length >= 2 ? tokens[tokens.length - 2] : undefined;
      parenControlStack.push(
        prev?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(prev.value)
        && !(prevPrev?.kind === 'punct' && (prevPrev.value === '.' || prevPrev.value === '?.')),
      );
      tokens.push({ kind: 'punct', value: '(', line });
      index += 1;
      continue;
    }
    if (ch === ')') { lastParenWasControl = parenControlStack.pop() ?? false; tokens.push({ kind: 'punct', value: ')', line }); index += 1; continue; }
    if (ch === '{') { braceDepth += 1; tokens.push({ kind: 'punct', value: '{', line }); index += 1; continue; }
    if (ch === '}') {
      const topExit = braceExitStack[braceExitStack.length - 1];
      if (topExit !== undefined && topExit.depth === braceDepth) {
        braceExitStack.pop();
        jsxTagDepth = topExit.savedJsxDepth;
        index += 1;
        if (topExit.mode === 'template') readTemplateChunk(false);
        else if (topExit.mode === 'jsx_child') consumeJsxChildren();
        else {
          const out = continueJsxOpenTag();
          if (out === 'self_closing') { if (jsxTagDepth === 0) tokens.push({ kind: 'jsx', value: '', line }); else consumeJsxChildren(); }
          else if (out === 'opened') consumeJsxChildren();
        }
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      tokens.push({ kind: 'punct', value: '}', line });
      index += 1;
      continue;
    }
    const multi = MULTI_CHAR_PUNCTS.find((op) => source.startsWith(op, index) && !(op === '?.' && index + 2 < length && source[index + 2]! >= '0' && source[index + 2]! <= '9'));
    if (multi !== undefined) { tokens.push({ kind: 'punct', value: multi, line }); index += multi.length; continue; }
    tokens.push({ kind: 'punct', value: ch, line });
    index += 1;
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

function extractSourceImportsAndLineHints(tokens: readonly Token[]): {
  readonly imports: readonly ScannedSourceImport[];
  readonly lineHints: ReadonlyMap<string, number[]>;
} {
  const imports: ScannedSourceImport[] = [];
  const lineHints = new Map<string, number[]>();
  const skipIndices = new Set<number>();
  const pushHint = (key: string, lineNo: number): void => {
    const bucket = lineHints.get(key);
    if (bucket) bucket.push(lineNo);
    else lineHints.set(key, [lineNo]);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const isMember = isMemberPunct(prev);

    if (tok.kind === 'ident' && tok.value === 'import' && !isMember) {
      const next = tokens[i + 1];
      if (next?.kind === 'string') imports.push({ specifier: next.value, kind: 'import-statement', line: tok.line });
      else if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const after = tokens[i + 3];
        if ((arg?.kind === 'string' || arg?.kind === 'template') && after?.kind === 'punct' && (after.value === ')' || after.value === ',')) {
          imports.push({ specifier: arg.value, kind: 'dynamic-import', line: tok.line });
        }
      } else {
        const isTypeOnly = next?.kind === 'ident' && next.value === 'type' && tokens[i + 2]?.value !== 'from' && tokens[i + 2]?.value !== ',';
        let brace = 0;
        for (let j = i + 1; j < tokens.length; j += 1) {
          const cur = tokens[j]!;
          skipIndices.add(j);
          if (cur.kind === 'ident' && cur.value === 'from' && brace === 0 && tokens[j + 1]?.kind === 'string') {
            imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
            break;
          }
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
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
        }
      } else if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '{') {
        let valid = true;
        for (j += 1; j < tokens.length; j += 1) {
          const cur = tokens[j]!;
          if (cur.kind === 'punct' && cur.value === '}') { j += 1; break; }
          if (!(cur.kind === 'ident' || cur.kind === 'string' || (cur.kind === 'punct' && cur.value === ','))) { valid = false; break; }
        }
        if (valid && tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1]!.value, kind: isTypeOnly ? 'type-import' : 'import-statement', line: tok.line });
        }
      }
    } else if (tok.kind === 'ident' && tok.value === 'require' && !isMember && prev?.value !== 'function') {
      const open = tokens[i + 1];
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (open?.kind === 'punct' && open.value === '(' && (arg?.kind === 'string' || arg?.kind === 'template') && close?.kind === 'punct' && close.value === ')') {
        imports.push({ specifier: arg.value, kind: 'require-call', line: tok.line });
      }
    }

    if (!skipIndices.has(i)) {
      const nextTok = tokens[i + 1];
      if (tok.kind === 'ident') {
        if (isCallSite(tokens, i)) pushHint(`call:id:${tok.value}`, tok.line);
        if (!(prev?.kind === 'ident' && (prev.value === 'function' || prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'class')) && !(nextTok?.kind === 'punct' && (nextTok.value === ':' || nextTok.value === '='))) {
          pushHint(`id:${tok.value}`, tok.line);
        }
      } else if ((tok.kind === 'string' || tok.kind === 'template') && prev?.kind === 'punct' && prev.value === '[') {
        if (isCallSite(tokens, i + 1)) pushHint(`call:key:${tok.value}`, tok.line);
        pushHint(`key:${tok.value}`, tok.line);
      }
    }
  }
  return { imports, lineHints };
}

function resolveMemberBinding(base: SinkBinding | null, prop: string): SinkBinding | null {
  if (base === null) return null;
  if (base.kind === 'bun_namespace') return BUN_SINK_EXPORTS[prop] ? { kind: 'sink', name: BUN_SINK_EXPORTS[prop]! } : null;
  if (base.kind === 'deno_namespace') return prop === 'Command' ? { kind: 'sink', name: 'Deno.Command' } : null;
  if (base.kind === 'child_process_namespace') return BARE_PROCESS_EXECUTION_SINKS.has(prop) ? { kind: 'sink', name: prop } : null;
  if (base.kind === 'global_object') {
    if (prop === 'Bun') return { kind: 'bun_namespace' };
    if (prop === 'Deno') return { kind: 'deno_namespace' };
    if (BARE_PROCESS_EXECUTION_SINKS.has(prop)) return { kind: 'sink', name: prop };
  }
  return null;
}

const moduleNamespaceBinding = (specifier: string): SinkBinding | null =>
  specifier === 'bun' ? { kind: 'bun_namespace' }
    : specifier === 'child_process' || specifier === 'node:child_process' ? { kind: 'child_process_namespace' } : null;

function lookupScope(scope: Scope, name: string): SinkBinding | null {
  for (let current: Scope | null = scope; current !== null; current = current.parent) {
    const found = current.bindings.get(name);
    if (found !== undefined) return found;
  }
  if (name === 'Bun') return { kind: 'bun_namespace' };
  if (name === 'Deno') return { kind: 'deno_namespace' };
  if (name === 'globalThis') return { kind: 'global_object' };
  return BARE_PROCESS_EXECUTION_SINKS.has(name) ? { kind: 'sink', name } : null;
}

function hasLocalBinding(scope: Scope, name: string): boolean {
  for (let current: Scope | null = scope; current !== null; current = current.parent) if (current.bindings.has(name)) return true;
  return false;
}

/** Syntax-directed scope & expression analyzer over clean ES JS from `Bun.Transpiler#transformSync`. */
function analyzeTranspiledJs(
  jsCode: string,
  collectProcessCalls: boolean,
): { readonly runtimeImports: readonly { readonly specifier: string; readonly kind: ImportReferenceKind }[]; readonly processCalls: readonly DetectedSinkCall[] } {
  const tokens = tokenizeJs(jsCode, false);
  const runtimeImports: { readonly specifier: string; readonly kind: ImportReferenceKind }[] = [];
  const processCalls: DetectedSinkCall[] = [];
  const deferredBodies: Array<{ readonly scope: Scope; readonly start: number; readonly end: number }> = [];
  let pos = 0;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const isPunct = (value: string, offset = 0): boolean => peek(offset)?.kind === 'punct' && peek(offset)!.value === value;
  const isIdent = (value: string, offset = 0): boolean => peek(offset)?.kind === 'ident' && peek(offset)!.value === value;

  const findMatching = (openPos: number, openVal: string, closeVal: string): number => {
    let depth = 0;
    for (let i = openPos; i < tokens.length; i += 1) {
      const t = tokens[i]!;
      if (t.kind === 'punct' && t.value === openVal) depth += 1;
      else if (t.kind === 'punct' && t.value === closeVal && --depth === 0) return i;
    }
    return tokens.length;
  };

  type ExprVal = { readonly binding: SinkBinding | null; readonly hintKey: string };
  const NONE: ExprVal = { binding: null, hintKey: '' };

  const scanCommaExprs = (scope: Scope, close: number): void => {
    while (pos < close) { if (isPunct(',')) { pos += 1; continue; } if (isPunct('...')) pos += 1; parseExpression(scope, close, false); if (isPunct(',')) pos += 1; }
  };

  const bindPattern = (scope: Scope, sourceBinding: SinkBinding | null): void => {
    if (isPunct('...')) pos += 1;
    const tok = peek();
    if (!tok) return;
    if (tok.kind === 'ident') { scope.bindings.set(tok.value, sourceBinding ?? { kind: 'local' }); pos += 1; }
    else if (isPunct('{')) {
      pos += 1;
      while (pos < tokens.length && !isPunct('}')) {
        if (isPunct('...')) { pos += 1; bindPattern(scope, null); }
        else {
          let propName: string | null = null;
          if (isPunct('[')) {
            const cb = findMatching(pos, '[', ']');
            if (cb === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template')) propName = tokens[pos + 1]!.value;
            pos += 1;
            while (pos < cb) parseExpression(scope, cb, true);
            pos = Math.min(cb + 1, tokens.length);
          } else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') { propName = peek()!.value; pos += 1; }
          else { pos += 1; continue; }
          const member = propName !== null ? resolveMemberBinding(sourceBinding, propName) : null;
          if (isPunct(':')) { pos += 1; bindPattern(scope, member); }
          else if (propName !== null) scope.bindings.set(propName, member ?? { kind: 'local' });
        }
        if (isPunct('=')) { pos += 1; parseExpression(scope, tokens.length, false); }
        if (isPunct(',')) pos += 1;
      }
      if (isPunct('}')) pos += 1;
    } else if (isPunct('[')) {
      pos += 1;
      while (pos < tokens.length && !isPunct(']')) {
        if (isPunct(',')) { pos += 1; continue; }
        bindPattern(scope, null);
        if (isPunct('=')) { pos += 1; parseExpression(scope, tokens.length, false); }
        if (isPunct(',')) pos += 1;
      }
      if (isPunct(']')) pos += 1;
    }
    if (isPunct('=')) { pos += 1; parseExpression(scope, tokens.length, false); }
  };

  const deferFunction = (parentScope: Scope, limit: number, bindName?: string): void => {
    const fnScope: Scope = { bindings: new Map(), parent: parentScope };
    if (bindName) fnScope.bindings.set(bindName, { kind: 'local' });
    if (isPunct('(')) {
      const close = findMatching(pos, '(', ')');
      pos += 1;
      while (pos < close) { bindPattern(fnScope, null); if (isPunct(',')) pos += 1; }
      pos = Math.min(close + 1, limit);
    }
    if (isPunct('=>')) pos += 1;
    if (isPunct('{')) {
      const close = Math.min(findMatching(pos, '{', '}'), limit);
      deferredBodies.push({ scope: fnScope, start: pos + 1, end: close });
      pos = Math.min(close + 1, limit);
    } else parseExpression(fnScope, limit, false);
  };

  const parseClassBody = (parentScope: Scope, limit: number): void => {
    if (isIdent('extends')) { pos += 1; parseExpression(parentScope, limit, false); }
    if (!isPunct('{')) return;
    const close = Math.min(findMatching(pos, '{', '}'), limit);
    pos += 1;
    while (pos < close) {
      if (isPunct(';')) { pos += 1; continue; }
      if (isIdent('static') && isPunct('{', 1)) {
        pos += 1;
        const sb = Math.min(findMatching(pos, '{', '}'), close);
        deferredBodies.push({ scope: { bindings: new Map(), parent: parentScope }, start: pos + 1, end: sb });
        pos = Math.min(sb + 1, close);
        continue;
      }
      while (isIdent('static') || isIdent('async') || isIdent('get') || isIdent('set') || isPunct('*')) pos += 1;
      if (isPunct('[')) { const cb = Math.min(findMatching(pos, '[', ']'), close); pos += 1; while (pos < cb) parseExpression(parentScope, cb, true); pos = Math.min(cb + 1, close); }
      else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number' || isPunct('#')) { if (isPunct('#')) pos += 1; if (pos < close) pos += 1; }
      else { pos += 1; continue; }
      if (isPunct('(')) deferFunction(parentScope, close);
      else if (isPunct('=')) { pos += 1; parseExpression(parentScope, close, false); }
    }
    pos = Math.min(close + 1, limit);
  };

  const isArrowStart = (limit: number): boolean => {
    const off = isIdent('async') ? 1 : 0;
    if (peek(off)?.kind === 'ident' && isPunct('=>', off + 1)) return true;
    if (!isPunct('(', off)) return false;
    const close = findMatching(pos + off, '(', ')');
    return close < limit && tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=>';
  };

  const parseTemplateRest = (scope: Scope, limit: number): void => {
    while (pos < limit) {
      parseExpression(scope, limit, true);
      if (peek()?.kind === 'template_middle') { pos += 1; continue; }
      if (peek()?.kind === 'template_tail') pos += 1;
      break;
    }
  };

  const parsePrimary = (scope: Scope, limit: number): ExprVal => {
    const tok = peek();
    if (!tok || pos >= limit) return NONE;
    if (isArrowStart(limit)) {
      if (isIdent('async')) pos += 1;
      if (peek()?.kind === 'ident' && isPunct('=>', 1)) {
        const fnScope: Scope = { bindings: new Map([[peek()!.value, { kind: 'local' }]]), parent: scope };
        pos += 2;
        if (isPunct('{')) { const c = Math.min(findMatching(pos, '{', '}'), limit); deferredBodies.push({ scope: fnScope, start: pos + 1, end: c }); pos = Math.min(c + 1, limit); }
        else parseExpression(fnScope, limit, false);
        return NONE;
      }
      deferFunction(scope, limit);
      return NONE;
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      if (isIdent('async')) pos += 1;
      pos += 1;
      if (isPunct('*')) pos += 1;
      const fnName = peek()?.kind === 'ident' ? (pos += 1, tokens[pos - 1]!.value) : undefined;
      deferFunction(scope, limit, fnName);
      return NONE;
    }
    if (isIdent('class')) {
      pos += 1;
      const classScope: Scope = { bindings: new Map(), parent: scope };
      if (peek()?.kind === 'ident' && !isIdent('extends')) { classScope.bindings.set(peek()!.value, { kind: 'local' }); pos += 1; }
      parseClassBody(classScope, limit);
      return NONE;
    }
    if (isIdent('new')) {
      if (isPunct('.', 1)) { pos += 3; return NONE; }
      pos += 1;
      const ctor = parseMemberChain(scope, limit, false);
      if (collectProcessCalls && ctor.binding?.kind === 'sink') processCalls.push({ sink: ctor.binding.name, hintKey: ctor.hintKey });
      if (isPunct('(')) { const c = Math.min(findMatching(pos, '(', ')'), limit); pos += 1; scanCommaExprs(scope, c); pos = Math.min(c + 1, limit); }
      return NONE;
    }
    if (isIdent('await') || isIdent('typeof') || isIdent('void') || isIdent('delete') || isIdent('yield')) {
      const keep = isIdent('await');
      pos += 1;
      if (isPunct('*')) pos += 1;
      const inner = parseUnaryAndPostfix(scope, limit);
      return keep ? inner : NONE;
    }
    if (isPunct('(')) {
      const close = Math.min(findMatching(pos, '(', ')'), limit);
      pos += 1;
      let last: ExprVal = NONE;
      while (pos < close) { last = parseExpression(scope, close, false); if (isPunct(',')) pos += 1; }
      pos = Math.min(close + 1, limit);
      return last;
    }
    if (isPunct('[')) { const c = Math.min(findMatching(pos, '[', ']'), limit); pos += 1; scanCommaExprs(scope, c); pos = Math.min(c + 1, limit); return NONE; }
    if (isPunct('{')) {
      const close = Math.min(findMatching(pos, '{', '}'), limit);
      pos += 1;
      while (pos < close) {
        if (isPunct('...')) { pos += 1; parseExpression(scope, close, false); }
        else {
          while ((isIdent('async') || isIdent('get') || isIdent('set') || isPunct('*')) && !isPunct(':', 1) && !isPunct(',', 1) && !isPunct('}', 1)) pos += 1;
          if (isPunct('[')) { const cb = Math.min(findMatching(pos, '[', ']'), close); pos += 1; while (pos < cb) parseExpression(scope, cb, true); pos = Math.min(cb + 1, close); }
          else if (peek()?.kind === 'ident' || peek()?.kind === 'string' || peek()?.kind === 'number') pos += 1;
          else { pos += 1; continue; }
          if (isPunct('(')) deferFunction(scope, close);
          else if (isPunct(':')) { pos += 1; parseExpression(scope, close, false); }
        }
        if (isPunct(',')) pos += 1;
      }
      pos = Math.min(close + 1, limit);
      return NONE;
    }
    if (tok.kind === 'template_head') { pos += 1; parseTemplateRest(scope, limit); return NONE; }
    if (tok.kind === 'ident') { pos += 1; return { binding: lookupScope(scope, tok.value), hintKey: `id:${tok.value}` }; }
    pos += 1;
    return NONE;
  };

  const parseMemberChain = (scope: Scope, limit: number, allowCalls: boolean): ExprVal => {
    const startToken = peek();
    let current = parsePrimary(scope, limit);
    let isBareImport = startToken?.kind === 'ident' && startToken.value === 'import';
    let isBareRequire = startToken?.kind === 'ident' && startToken.value === 'require' && !hasLocalBinding(scope, 'require');

    while (pos < limit) {
      if ((isPunct('.') || isPunct('?.')) && peek(1)?.kind === 'ident') {
        const prop = peek(1)!.value;
        pos += 2;
        current = { binding: resolveMemberBinding(current.binding, prop), hintKey: `id:${prop}` };
      } else if (isPunct('[') || (isPunct('?.') && isPunct('[', 1))) {
        if (isPunct('?.')) pos += 1;
        const close = Math.min(findMatching(pos, '[', ']'), limit);
        const lit = close === pos + 2 && (tokens[pos + 1]?.kind === 'string' || tokens[pos + 1]?.kind === 'template') ? tokens[pos + 1]!.value : null;
        pos += 1;
        while (pos < close) parseExpression(scope, close, true);
        pos = Math.min(close + 1, limit);
        current = { binding: lit !== null ? resolveMemberBinding(current.binding, lit) : null, hintKey: lit !== null ? `key:${lit}` : current.hintKey };
      } else if (allowCalls && (isPunct('(') || (isPunct('?.') && isPunct('(', 1)))) {
        if (isPunct('?.')) pos += 1;
        const close = Math.min(findMatching(pos, '(', ')'), limit);
        const firstArg = tokens[pos + 1];
        const firstArgLit = (firstArg?.kind === 'string' || firstArg?.kind === 'template')
          && (pos + 2 === close || (tokens[pos + 2]?.kind === 'punct' && tokens[pos + 2]!.value === ',')) ? firstArg.value : null;
        let callBinding: SinkBinding | null = null;
        if (isBareImport && firstArgLit !== null) { runtimeImports.push({ specifier: firstArgLit, kind: 'dynamic-import' }); callBinding = moduleNamespaceBinding(firstArgLit); }
        else if (isBareRequire && firstArgLit !== null) { runtimeImports.push({ specifier: firstArgLit, kind: 'require-call' }); callBinding = moduleNamespaceBinding(firstArgLit); }
        else if (collectProcessCalls && current.binding?.kind === 'sink') processCalls.push({ sink: current.binding.name, hintKey: current.hintKey });
        pos += 1;
        scanCommaExprs(scope, close);
        pos = Math.min(close + 1, limit);
        current = { binding: callBinding, hintKey: '' };
      } else if (allowCalls && (peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
        if (collectProcessCalls && current.binding?.kind === 'sink') processCalls.push({ sink: current.binding.name, hintKey: current.hintKey });
        const isHead = peek()!.kind === 'template_head';
        pos += 1;
        if (isHead) parseTemplateRest(scope, limit);
        current = NONE;
      } else break;
      isBareImport = false;
      isBareRequire = false;
    }
    return current;
  };

  const parseUnaryAndPostfix = (scope: Scope, limit: number): ExprVal => {
    while (pos < limit && peek()?.kind === 'punct' && (peek()!.value === '!' || peek()!.value === '~' || peek()!.value === '+' || peek()!.value === '-' || peek()!.value === '++' || peek()!.value === '--')) pos += 1;
    const res = parseMemberChain(scope, limit, true);
    if (pos < limit && (isPunct('++') || isPunct('--'))) pos += 1;
    return res;
  };

  const parseExpression = (scope: Scope, limit: number, allowComma: boolean): ExprVal => {
    let result = parseUnaryAndPostfix(scope, limit);
    while (pos < limit) {
      const tok = peek();
      if (!tok || tok.kind === 'template_middle' || tok.kind === 'template_tail') break;
      if (tok.kind === 'punct' && (tok.value === ';' || tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === ':')) break;
      if (tok.kind === 'punct' && tok.value === ',') { if (!allowComma) break; pos += 1; result = parseUnaryAndPostfix(scope, limit); continue; }
      if (tok.kind === 'punct' && tok.value === '?') { pos += 1; parseExpression(scope, limit, true); if (isPunct(':')) { pos += 1; parseExpression(scope, limit, false); } result = NONE; continue; }
      if ((tok.kind === 'punct' || tok.kind === 'ident') && BINARY_OPS.has(tok.value)) { pos += 1; parseUnaryAndPostfix(scope, limit); result = NONE; continue; }
      break;
    }
    return result;
  };

  const parseImportStatement = (scope: Scope, limit: number): void => {
    pos += 1;
    if (peek()?.kind === 'string') { runtimeImports.push({ specifier: peek()!.value, kind: 'import-statement' }); pos += 1; return; }
    let defaultLocal: string | null = null;
    let nsLocal: string | null = null;
    const named: Array<{ imported: string; local: string }> = [];
    while (pos < limit && !isPunct(';')) {
      if (isIdent('from') && peek(1)?.kind === 'string') {
        const spec = peek(1)!.value;
        pos += 2;
        runtimeImports.push({ specifier: spec, kind: 'import-statement' });
        const nsBinding = moduleNamespaceBinding(spec);
        if (defaultLocal) scope.bindings.set(defaultLocal, nsBinding ?? { kind: 'local' });
        if (nsLocal) scope.bindings.set(nsLocal, nsBinding ?? { kind: 'local' });
        for (const item of named) scope.bindings.set(item.local, resolveMemberBinding(nsBinding, item.imported) ?? { kind: 'local' });
        return;
      }
      if (isPunct('*') && isIdent('as', 1) && peek(2)?.kind === 'ident') { nsLocal = peek(2)!.value; pos += 3; }
      else if (isPunct('{')) {
        for (pos += 1; pos < limit && !isPunct('}'); ) {
          const impTok = peek();
          if (impTok?.kind === 'ident' || impTok?.kind === 'string') {
            pos += 1;
            const local = isIdent('as') && peek(1)?.kind === 'ident' ? (pos += 2, tokens[pos - 1]!.value) : impTok.value;
            named.push({ imported: impTok.value, local });
          } else pos += 1;
          if (isPunct(',')) pos += 1;
        }
        if (isPunct('}')) pos += 1;
      } else if (peek()?.kind === 'ident' && defaultLocal === null) { defaultLocal = peek()!.value; pos += 1; }
      else pos += 1;
    }
  };

  const parseOneStatement = (scope: Scope, end: number): void => {
    if (isPunct(';')) { pos += 1; return; }
    if (isIdent('import') && !isPunct('(', 1) && !isPunct('.', 1)) { parseImportStatement(scope, end); return; }
    if (isIdent('export')) {
      pos += 1;
      if (isIdent('default')) {
        pos += 1;
        if ((isIdent('async') && isIdent('function', 1)) || isIdent('function') || isIdent('class')) return;
        parseExpression(scope, end, true);
      } else if (isPunct('*')) {
        pos += 1;
        if (isIdent('as') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) pos += 2;
        if (isIdent('from') && peek(1)?.kind === 'string') { runtimeImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; }
      } else if (isPunct('{')) {
        pos = Math.min(findMatching(pos, '{', '}') + 1, end);
        if (isIdent('from') && peek(1)?.kind === 'string') { runtimeImports.push({ specifier: peek(1)!.value, kind: 'import-statement' }); pos += 2; }
      }
      return;
    }
    if (isIdent('const') || isIdent('let') || isIdent('var')) {
      pos += 1;
      while (pos < end && !isPunct(';')) {
        const patStart = pos;
        if (peek()?.kind === 'ident' && isPunct('=', 1)) {
          const name = peek()!.value;
          pos += 2;
          scope.bindings.set(name, parseExpression(scope, end, false).binding ?? { kind: 'local' });
        } else if (isPunct('{') || isPunct('[')) {
          const close = findMatching(pos, peek()!.value, isPunct('{') ? '}' : ']');
          if (tokens[close + 1]?.kind === 'punct' && tokens[close + 1]!.value === '=') {
            const saved = pos;
            pos = close + 2;
            const initBinding = parseExpression(scope, end, false).binding;
            const afterInit = pos;
            pos = saved;
            bindPattern(scope, initBinding);
            pos = afterInit;
          } else bindPattern(scope, null);
        } else bindPattern(scope, null);
        if (pos === patStart) pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
      if (isPunct(';')) pos += 1;
      return;
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      if (isIdent('async')) pos += 1;
      pos += 1;
      if (isPunct('*')) pos += 1;
      if (peek()?.kind === 'ident') { scope.bindings.set(peek()!.value, { kind: 'local' }); pos += 1; }
      deferFunction(scope, end);
      return;
    }
    if (isIdent('class')) {
      pos += 1;
      if (peek()?.kind === 'ident' && !isIdent('extends')) { scope.bindings.set(peek()!.value, { kind: 'local' }); pos += 1; }
      parseClassBody(scope, end);
      return;
    }
    if (isPunct('{')) { const c = Math.min(findMatching(pos, '{', '}'), end); parseStatementList({ bindings: new Map(), parent: scope }, pos + 1, c); pos = Math.min(c + 1, end); return; }
    if (isIdent('for') || isIdent('catch')) {
      const isCatch = isIdent('catch');
      pos += 1;
      if (!isCatch && isIdent('await')) pos += 1;
      const inner: Scope = { bindings: new Map(), parent: scope };
      if (isPunct('(')) {
        const c = Math.min(findMatching(pos, '(', ')'), end);
        if (isCatch) { pos += 1; while (pos < c) bindPattern(inner, null); } else parseStatementList(inner, pos + 1, c);
        pos = Math.min(c + 1, end);
      }
      if (isPunct('{')) { const c = Math.min(findMatching(pos, '{', '}'), end); parseStatementList(inner, pos + 1, c); pos = Math.min(c + 1, end); }
      else if (!isCatch && pos < end) parseOneStatement(inner, end);
      return;
    }
    if (isIdent('if') || isIdent('while') || isIdent('with') || isIdent('switch')) {
      const isIf = isIdent('if');
      pos += 1;
      if (isPunct('(')) { const c = Math.min(findMatching(pos, '(', ')'), end); pos += 1; while (pos < c) parseExpression(scope, c, true); pos = Math.min(c + 1, end); }
      if (pos < end) parseOneStatement(scope, end);
      if (isIf && isIdent('else')) { pos += 1; if (pos < end) parseOneStatement(scope, end); }
      return;
    }
    if (isIdent('else') || isIdent('do') || isIdent('try') || isIdent('finally') || isIdent('default') || isIdent('debugger') || isIdent('break') || isIdent('continue') || isIdent('case') || isIdent('return') || isIdent('throw')) {
      const takesExpr = isIdent('case') || isIdent('return') || isIdent('throw');
      const takesLabel = isIdent('break') || isIdent('continue');
      pos += 1;
      if (takesExpr && !isPunct(';') && !isPunct('}') && !isPunct(':')) parseExpression(scope, end, true);
      else if (takesLabel && peek()?.kind === 'ident') pos += 1;
      if (isPunct(':') || isPunct(';')) pos += 1;
      return;
    }
    if (peek()?.kind === 'ident' && isPunct(':', 1)) { pos += 2; return; }
    const before = pos;
    parseExpression(scope, end, true);
    if (pos === before) pos += 1;
    if (isPunct(';')) pos += 1;
  };

  const parseStatementList = (scope: Scope, start: number, end: number): void => {
    const savedPos = pos;
    for (let scan = start; scan < end; scan += 1) {
      const t = tokens[scan]!;
      if (t.kind === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
        scan = Math.min(findMatching(scan, t.value, t.value === '{' ? '}' : t.value === '(' ? ')' : ']'), end);
      } else if (t.kind === 'ident' && t.value === 'function') {
        const nIdx = tokens[scan + 1]?.value === '*' ? scan + 2 : scan + 1;
        if (tokens[nIdx]?.kind === 'ident') scope.bindings.set(tokens[nIdx]!.value, { kind: 'local' });
      } else if (t.kind === 'ident' && t.value === 'class' && tokens[scan + 1]?.kind === 'ident') {
        scope.bindings.set(tokens[scan + 1]!.value, { kind: 'local' });
      }
    }

    pos = start;
    while (pos < end) parseOneStatement(scope, end);
    pos = savedPos;
  };

  parseStatementList({ bindings: new Map(), parent: null }, 0, tokens.length);
  for (let i = 0; i < deferredBodies.length; i += 1) {
    const body = deferredBodies[i]!;
    parseStatementList(body.scope, body.start, body.end);
  }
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
      const source = readFileSync(resolve(repoRoot, file), 'utf8');
      const loader = loaderForFile(file);
      const transpiler = TRANSPILERS[loader];
      let scannedByTranspiler, transpiledJs: string;
      try {
        scannedByTranspiler = transpiler.scanImports(source);
        transpiledJs = transpiler.transformSync(source);
      } catch (error) { return finish(codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed')); }

      const inPureRoot = config.pure_roots.some((root) => pathMatchesPrefix(file, root));
      const analyzed = analyzeTranspiledJs(transpiledJs, inPureRoot);
      const { imports: sourceImports, lineHints } = extractSourceImportsAndLineHints(tokenizeJs(source, loader !== 'ts'));
      const sourceBuckets = new Map<string, number[]>();
      sourceImports.forEach((entry, idx) => { const b = sourceBuckets.get(entry.specifier); if (b) b.push(idx); else sourceBuckets.set(entry.specifier, [idx]); });
      const runtimeCounts = new Map<string, number>();
      for (const entry of analyzed.runtimeImports) runtimeCounts.set(entry.specifier, (runtimeCounts.get(entry.specifier) ?? 0) + 1);

      const consumed = new Set<number>();
      for (const entry of scannedByTranspiler) {
        const refKind = mapTranspilerKind(entry.kind);
        const bucket = sourceBuckets.get(entry.path);
        const matchedIdx = bucket && bucket.length > 0 ? bucket.shift()! : -1;
        const remainingRuntime = runtimeCounts.get(entry.path) ?? 0;
        if (JSX_SYNTHETIC_RUNTIME_SPECIFIERS.has(entry.path) && matchedIdx < 0 && remainingRuntime <= 0) continue;
        if (remainingRuntime > 0) runtimeCounts.set(entry.path, remainingRuntime - 1);
        let line: number | null = null;
        if (matchedIdx >= 0) { consumed.add(matchedIdx); line = sourceImports[matchedIdx]!.line; }
        imports.push({ file, specifier: entry.path, resolved_path: resolveRelativeImportPath(file, entry.path, checkoutFs, refKind), line });
      }
      sourceImports.forEach((entry, idx) => {
        if (!consumed.has(idx)) imports.push({ file, specifier: entry.specifier, resolved_path: resolveRelativeImportPath(file, entry.specifier, checkoutFs, entry.kind), line: entry.line });
      });

      if (inPureRoot) {
        const cursors = new Map<string, number>();
        for (const call of analyzed.processCalls) {
          const key = lineHints.has(`call:${call.hintKey}`) ? `call:${call.hintKey}` : call.hintKey;
          const candidates = lineHints.get(key);
          const cursor = cursors.get(key) ?? 0;
          const line = candidates && cursor < candidates.length ? candidates[cursor]! : null;
          if (line !== null) cursors.set(key, cursor + 1);
          processCalls.push({ file, sink: call.sink, line });
        }
      }
    }

    const existingRetiredPaths = config.retired_paths.filter((retiredPath) => {
      const kind = inspectPathWithinRepo(repoRoot, retiredPath);
      return kind === 'file' || kind === 'directory' || kind === 'symlink_leaf' || kind === 'other';
    });
    return finish(evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths }));
  } catch (error) { return finish(codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed')); }
}
