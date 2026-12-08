import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  codeBoundariesError,
  codeBoundariesSkipped,
  describeCodeBoundaries,
  evaluateCodeBoundaries,
  pathMatchesPrefix,
  readCodeBoundariesConfig,
  resolveRelativeImportPath,
  type CodeBoundariesImportEdge,
  type CodeBoundariesProcessCall,
  type CodeBoundariesResult,
} from '../../core/ci/code-boundaries';
import { readWorkflowPolicyFile } from '../state/policy-file';

const SOURCE_FILE_PATTERN = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/u;
const IGNORED_DIRECTORY_NAMES = new Set(['.git', 'node_modules', 'dist']);
const BARE_PROCESS_EXECUTION_SINKS = new Set([
  'spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync',
]);
const DECLARATION_PREFIX_KEYWORDS = new Set([
  'function', 'async', 'get', 'set', 'static', 'public', 'private', 'protected',
  'readonly', 'override', 'abstract', 'declare',
]);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'yield', 'await', 'of', 'else', 'do',
]);
const MULTI_CHAR_PUNCTS = new Set(['?.', '=>', '++', '--', '&&', '||', '??']);

type TranspilerLoader = 'ts' | 'tsx' | 'js' | 'jsx';
const TRANSPILERS: Record<TranspilerLoader, Bun.Transpiler> = {
  ts: new Bun.Transpiler({ loader: 'ts' }),
  tsx: new Bun.Transpiler({ loader: 'tsx' }),
  js: new Bun.Transpiler({ loader: 'js' }),
  jsx: new Bun.Transpiler({ loader: 'jsx' }),
};

type TokenKind = 'ident' | 'string' | 'template' | 'template_head' | 'template_middle' | 'template_tail' | 'number' | 'regex' | 'punct';
interface Token { readonly kind: TokenKind; readonly value: string; readonly line: number; }
interface ScannedTokenImport { readonly specifier: string; readonly line: number; }
interface ScannedProcessCall { readonly sink: string; readonly line: number; }

const firstErrorLine = (error: unknown): string =>
  error instanceof Error && error.message.trim().length > 0 ? error.message.split('\n')[0]!.trim() : String(error);

const normalizePosixRelative = (repoRoot: string, absolutePath: string): string =>
  relative(repoRoot, absolutePath).replaceAll('\\', '/');

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function loaderForFile(path: string): TranspilerLoader {
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.jsx')) return 'jsx';
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) return 'js';
  return 'ts';
}

function pathExistsNoFollow(absolutePath: string): boolean {
  try {
    lstatSync(absolutePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function collectSourceFilesUnderRoot(repoRoot: string, relativeRoot: string, collected: Set<string>): void {
  const absoluteRoot = resolve(repoRoot, relativeRoot);
  let rootStat;
  try {
    rootStat = lstatSync(absoluteRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  if (rootStat.isSymbolicLink()) return;
  if (rootStat.isFile()) {
    if (SOURCE_FILE_PATTERN.test(relativeRoot)) collected.add(relativeRoot);
    return;
  }
  if (!rootStat.isDirectory()) return;

  const stack = [absoluteRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absoluteEntry = resolve(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORY_NAMES.has(entry.name)) stack.push(absoluteEntry);
      } else if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) {
        collected.add(normalizePosixRelative(repoRoot, absoluteEntry));
      }
    }
  }
}

function canStartRegex(prev: Token | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  return prev.kind === 'punct'
    && prev.value !== ')' && prev.value !== ']' && prev.value !== '}'
    && prev.value !== '++' && prev.value !== '--';
}

const isIdentStart = (ch: string): boolean => {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
};

const isIdentPart = (ch: string): boolean => {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
};

const decodeEscape = (ch: string): string => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch);

function tokenizeSource(source: string): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let index = 0;
  let line = 1;
  let braceDepth = 0;
  const templateBraceDepths: number[] = [];

  if (source.startsWith('#!')) {
    const newline = source.indexOf('\n');
    index = newline < 0 ? length : newline + 1;
    if (newline >= 0) line += 1;
  }

  const readEscaped = (): string => {
    index += 1;
    if (index >= length) return '';
    const escaped = source[index]!;
    if (escaped === '\r' && source[index + 1] === '\n') {
      index += 2;
      line += 1;
      return '';
    }
    if (escaped === '\n' || escaped === '\r') {
      index += 1;
      line += 1;
      return '';
    }
    index += 1;
    return decodeEscape(escaped);
  };

  const readTemplateChunk = (isHead: boolean): void => {
    const startLine = line;
    let value = '';
    while (index < length) {
      const ch = source[index]!;
      if (ch === '\\') { value += readEscaped(); continue; }
      if (ch === '`') {
        index += 1;
        tokens.push({ kind: isHead ? 'template' : 'template_tail', value, line: startLine });
        return;
      }
      if (ch === '$' && source[index + 1] === '{') {
        index += 2;
        tokens.push({ kind: isHead ? 'template_head' : 'template_middle', value, line: startLine });
        templateBraceDepths.push(braceDepth);
        return;
      }
      if (ch === '\n') line += 1;
      value += ch;
      index += 1;
    }
  };

  while (index < length) {
    const ch = source[index]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\uFEFF') { index += 1; continue; }
    if (ch === '\n') { line += 1; index += 1; continue; }

    if (ch === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < length && source[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < length) {
        if (source[index] === '*' && source[index + 1] === '/') { index += 2; break; }
        if (source[index] === '\n') line += 1;
        index += 1;
      }
      continue;
    }

    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      index += 1;
      let value = '';
      while (index < length) {
        const current = source[index]!;
        if (current === '\\') { value += readEscaped(); continue; }
        if (current === quote) { index += 1; break; }
        if (current === '\n') { line += 1; index += 1; break; }
        value += current;
        index += 1;
      }
      tokens.push({ kind: 'string', value, line: startLine });
      continue;
    }

    if (ch === '`') { index += 1; readTemplateChunk(true); continue; }

    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      let scan = index + 1;
      let inClass = false;
      let closed = false;
      while (scan < length) {
        const current = source[scan]!;
        if (current === '\n' || current === '\r') break;
        if (current === '\\') { scan += 2; continue; }
        if (current === '[') { inClass = true; scan += 1; continue; }
        if (current === ']') { inClass = false; scan += 1; continue; }
        if (current === '/' && !inClass) {
          closed = true;
          scan += 1;
          while (scan < length && /[A-Za-z]/.test(source[scan]!)) scan += 1;
          break;
        }
        scan += 1;
      }
      if (closed) {
        tokens.push({ kind: 'regex', value: source.slice(index, scan), line });
        index = scan;
        continue;
      }
    }

    if (ch >= '0' && ch <= '9') {
      const start = index;
      index += 1;
      while (index < length && /[0-9A-Za-z_.]/.test(source[index]!)) index += 1;
      tokens.push({ kind: 'number', value: source.slice(start, index), line });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = index;
      index += 1;
      while (index < length && isIdentPart(source[index]!)) index += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, index), line });
      continue;
    }

    if (ch === '{') { braceDepth += 1; tokens.push({ kind: 'punct', value: '{', line }); index += 1; continue; }
    if (ch === '}') {
      if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop();
        index += 1;
        readTemplateChunk(false);
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      tokens.push({ kind: 'punct', value: '}', line });
      index += 1;
      continue;
    }

    const two = source.slice(index, index + 2);
    if (MULTI_CHAR_PUNCTS.has(two)) {
      if (two === '?.' && index + 2 < length && source[index + 2]! >= '0' && source[index + 2]! <= '9') {
        tokens.push({ kind: 'punct', value: '?', line });
        index += 1;
      } else {
        tokens.push({ kind: 'punct', value: two, line });
        index += 2;
      }
      continue;
    }

    tokens.push({ kind: 'punct', value: ch, line });
    index += 1;
  }
  return tokens;
}

function findMatchingParen(tokens: readonly Token[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === 'punct' && token.value === '(') depth += 1;
    else if (token.kind === 'punct' && token.value === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const isPropertyAccessPrefix = (prev: Token | undefined): boolean =>
  prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.');

function isMethodDeclarationOrSignature(tokens: readonly Token[], nameIndex: number, closeParenIndex: number): boolean {
  const afterClose = tokens[closeParenIndex + 1];
  if (afterClose?.kind === 'punct' && afterClose.value === '{') return true;
  if (afterClose?.kind === 'punct' && afterClose.value === ':') {
    const prev = nameIndex > 0 ? tokens[nameIndex - 1] : undefined;
    if (prev === undefined || (prev.kind === 'punct' && (prev.value === '{' || prev.value === ';' || prev.value === '}' || prev.value === ','))) return true;
  }
  return false;
}

function scanSourceTokens(
  source: string,
  collectProcessCalls: boolean,
): { readonly imports: readonly ScannedTokenImport[]; readonly processCalls: readonly ScannedProcessCall[] } {
  const tokens = tokenizeSource(source);
  const imports: ScannedTokenImport[] = [];
  const processCalls: ScannedProcessCall[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const isMemberAccess = isPropertyAccessPrefix(prev);

    if (token.kind === 'ident' && token.value === 'import' && !isMemberAccess) {
      const next = tokens[i + 1];
      if (next?.kind === 'string') {
        imports.push({ specifier: next.value, line: token.line });
      } else if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if ((arg?.kind === 'string' || arg?.kind === 'template') && afterArg?.kind === 'punct' && (afterArg.value === ')' || afterArg.value === ',')) {
          imports.push({ specifier: arg.value, line: token.line });
        }
      } else {
        let brace = 0;
        for (let j = i + 1; j < tokens.length; j += 1) {
          const cur = tokens[j]!;
          if (cur.kind === 'ident' && cur.value === 'from' && brace === 0 && tokens[j + 1]?.kind === 'string') {
            imports.push({ specifier: tokens[j + 1]!.value, line: token.line });
            break;
          }
          if (cur.kind === 'punct' && cur.value === '{') { brace += 1; continue; }
          if (cur.kind === 'punct' && cur.value === '}') { if (brace === 0) break; brace -= 1; continue; }
          if (cur.kind === 'ident' || (cur.kind === 'punct' && (cur.value === ',' || cur.value === '*')) || (brace > 0 && cur.kind === 'string')) continue;
          break;
        }
      }
    } else if (token.kind === 'ident' && token.value === 'export' && !isMemberAccess) {
      let j = i + 1;
      if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'type') j += 1;
      if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '*') {
        j += 1;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'as' && (tokens[j + 1]?.kind === 'ident' || tokens[j + 1]?.kind === 'string')) j += 2;
        if (tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1]!.value, line: token.line });
        }
      } else if (tokens[j]?.kind === 'punct' && tokens[j]!.value === '{') {
        j += 1;
        let validClause = true;
        while (j < tokens.length) {
          const cur = tokens[j]!;
          if (cur.kind === 'punct' && cur.value === '}') { j += 1; break; }
          if (cur.kind === 'ident' || cur.kind === 'string' || (cur.kind === 'punct' && cur.value === ',')) { j += 1; continue; }
          validClause = false;
          break;
        }
        if (validClause && tokens[j]?.kind === 'ident' && tokens[j]!.value === 'from' && tokens[j + 1]?.kind === 'string') {
          imports.push({ specifier: tokens[j + 1]!.value, line: token.line });
        }
      }
    } else if (
      token.kind === 'ident'
      && token.value === 'require'
      && !isMemberAccess
      && !(prev?.kind === 'ident' && DECLARATION_PREFIX_KEYWORDS.has(prev.value))
    ) {
      const open = tokens[i + 1];
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (open?.kind === 'punct' && open.value === '(' && (arg?.kind === 'string' || arg?.kind === 'template') && close?.kind === 'punct' && close.value === ')') {
        imports.push({ specifier: arg.value, line: token.line });
      }
    }

    if (!collectProcessCalls || token.kind !== 'ident') continue;

    const allowGlobalMember = !isMemberAccess || (i >= 2 && tokens[i - 2]?.kind === 'ident' && tokens[i - 2]!.value === 'globalThis');
    if (allowGlobalMember && token.value === 'Bun') {
      const dot = tokens[i + 1];
      const member = tokens[i + 2];
      const after = tokens[i + 3];
      if (dot?.kind === 'punct' && (dot.value === '.' || dot.value === '?.') && member?.kind === 'ident') {
        if ((member.value === 'spawn' || member.value === 'spawnSync') && after?.kind === 'punct' && after.value === '(') {
          processCalls.push({ sink: `Bun.${member.value}`, line: token.line });
        } else if (member.value === '$' && ((after?.kind === 'punct' && after.value === '(') || after?.kind === 'template' || after?.kind === 'template_head')) {
          processCalls.push({ sink: 'Bun.$', line: token.line });
        }
      }
    } else if (allowGlobalMember && token.value === 'Deno') {
      const dot = tokens[i + 1];
      const member = tokens[i + 2];
      const after = tokens[i + 3];
      if (dot?.kind === 'punct' && (dot.value === '.' || dot.value === '?.') && member?.kind === 'ident' && member.value === 'Command' && after?.kind === 'punct' && after.value === '(') {
        processCalls.push({ sink: 'Deno.Command', line: token.line });
      }
    } else if (
      BARE_PROCESS_EXECUTION_SINKS.has(token.value)
      && !isMemberAccess
      && !(prev?.kind === 'ident' && DECLARATION_PREFIX_KEYWORDS.has(prev.value))
      && tokens[i + 1]?.kind === 'punct'
      && tokens[i + 1]!.value === '('
    ) {
      const closeIndex = findMatchingParen(tokens, i + 1);
      if (closeIndex < 0 || !isMethodDeclarationOrSignature(tokens, i, closeIndex)) {
        processCalls.push({ sink: token.value, line: token.line });
      }
    }
  }
  return { imports, processCalls };
}

/**
 * Run the declarative `CodeBoundaries` rule against a repository checkout.
 * Reads `.ai/harness/policy.json` via `readWorkflowPolicyFile`, scans TS/JS files
 * under configured roots, checks retired paths, and delegates evaluation to
 * `evaluateCodeBoundaries`.
 */
export function runCodeBoundariesCheck(input: {
  readonly cwd: string;
}): { readonly result: CodeBoundariesResult; readonly lines: readonly string[] } {
  const repoRoot = resolve(input.cwd);
  try {
    if (!statSync(repoRoot).isDirectory()) {
      const result = codeBoundariesError(`repository path is not a directory: ${input.cwd}`, 'repository_unavailable');
      return { result, lines: describeCodeBoundaries(result) };
    }
  } catch (error) {
    const result = codeBoundariesError(`repository path is unavailable: ${input.cwd} (${firstErrorLine(error)})`, 'repository_unavailable');
    return { result, lines: describeCodeBoundaries(result) };
  }

  let policy;
  try {
    policy = readWorkflowPolicyFile(repoRoot);
  } catch (error) {
    const message = firstErrorLine(error);
    const result = codeBoundariesError(message, message.startsWith('invalid workflow policy JSON') ? 'policy_invalid' : 'policy_unreadable');
    return { result, lines: describeCodeBoundaries(result) };
  }

  const configRead = readCodeBoundariesConfig(policy);
  if (configRead.status === 'absent') {
    const result = codeBoundariesSkipped('no rules.CodeBoundaries configuration in .ai/harness/policy.json');
    return { result, lines: describeCodeBoundaries(result) };
  }
  if (configRead.status === 'invalid') {
    const result = codeBoundariesError(configRead.message, configRead.code);
    return { result, lines: describeCodeBoundaries(result) };
  }
  const { config } = configRead;
  if (!config.enabled) {
    const result = codeBoundariesSkipped('rules.CodeBoundaries.enabled is false in .ai/harness/policy.json');
    return { result, lines: describeCodeBoundaries(result) };
  }

  try {
    const scanRoots = new Set<string>([
      ...config.pure_roots,
      ...config.forbid_imports.map((rule) => rule.from),
      ...config.no_intra_layer_cycles,
    ]);
    const scannedFileSet = new Set<string>();
    for (const root of scanRoots) collectSourceFilesUnderRoot(repoRoot, root, scannedFileSet);

    const knownFileSet = new Set<string>(scannedFileSet);
    for (const rule of config.forbid_imports) {
      if (!rule.to.includes(':')) collectSourceFilesUnderRoot(repoRoot, rule.to, knownFileSet);
    }

    const files = [...scannedFileSet].sort(compareStrings);
    const imports: CodeBoundariesImportEdge[] = [];
    const processCalls: CodeBoundariesProcessCall[] = [];

    for (const file of files) {
      const source = readFileSync(resolve(repoRoot, file), 'utf8');
      let scannedByTranspiler;
      try {
        scannedByTranspiler = TRANSPILERS[loaderForFile(file)].scanImports(source);
      } catch (error) {
        const result = codeBoundariesError(`failed to scan imports in ${file}: ${firstErrorLine(error)}`, 'scan_failed');
        return { result, lines: describeCodeBoundaries(result) };
      }

      const inPureRoot = config.pure_roots.some((root) => pathMatchesPrefix(file, root));
      const tokenScan = scanSourceTokens(source, inPureRoot);
      const tokenIndicesBySpecifier = new Map<string, number[]>();
      tokenScan.imports.forEach((entry, idx) => {
        const bucket = tokenIndicesBySpecifier.get(entry.specifier);
        if (bucket) bucket.push(idx);
        else tokenIndicesBySpecifier.set(entry.specifier, [idx]);
      });

      const consumedTokenImports = new Set<number>();
      for (const entry of scannedByTranspiler) {
        const bucket = tokenIndicesBySpecifier.get(entry.path);
        const matchedIndex = bucket && bucket.length > 0 ? bucket.shift()! : -1;
        let line: number | null = null;
        if (matchedIndex >= 0) {
          consumedTokenImports.add(matchedIndex);
          line = tokenScan.imports[matchedIndex]!.line;
        }
        imports.push({ file, specifier: entry.path, resolved_path: resolveRelativeImportPath(file, entry.path, knownFileSet), line });
      }
      tokenScan.imports.forEach((entry, idx) => {
        if (consumedTokenImports.has(idx)) return;
        imports.push({ file, specifier: entry.specifier, resolved_path: resolveRelativeImportPath(file, entry.specifier, knownFileSet), line: entry.line });
      });

      if (inPureRoot) {
        for (const call of tokenScan.processCalls) processCalls.push({ file, sink: call.sink, line: call.line });
      }
    }

    const existingRetiredPaths = config.retired_paths.filter((retiredPath) => pathExistsNoFollow(resolve(repoRoot, retiredPath)));
    const result = evaluateCodeBoundaries(config, { files, imports, process_calls: processCalls, existing_retired_paths: existingRetiredPaths });
    return { result, lines: describeCodeBoundaries(result) };
  } catch (error) {
    const result = codeBoundariesError(`CodeBoundaries scan failed: ${firstErrorLine(error)}`, 'scan_failed');
    return { result, lines: describeCodeBoundaries(result) };
  }
}
