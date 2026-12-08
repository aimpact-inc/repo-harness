import { POLICY_ABSENT, WORKFLOW_POLICY_KEYS, isPolicyObject, policyValue, type DecodedWorkflowPolicy } from '../workflow/policy-schema';
import { RULES, type CommentHygieneParameters } from './rules';

export const COMMENT_HYGIENE_RESULT_SCHEMA = 'repo-harness.rule-result.comment-hygiene/v1';
const POLICY_FIELD = 'rules.CommentHygiene';

export interface CommentHygieneConfig extends CommentHygieneParameters {
  readonly enabled: boolean;
}

const DEFAULT_CONFIG: CommentHygieneConfig = { enabled: true, max_block_lines: 15 };

export function readCommentHygieneConfig(policy: DecodedWorkflowPolicy): CommentHygieneConfig {
  const value = policyValue(policy, POLICY_FIELD);
  if (value === POLICY_ABSENT) return DEFAULT_CONFIG;
  if (!isPolicyObject(value)) throw new Error(`${POLICY_FIELD} must be an object`);
  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(WORKFLOW_POLICY_KEYS.rules.CommentHygiene, key));
  if (unknown.length > 0) throw new Error(`${POLICY_FIELD} has unknown fields: ${unknown.join(', ')}`);
  const { enabled = DEFAULT_CONFIG.enabled, max_block_lines = DEFAULT_CONFIG.max_block_lines } = value;
  if (typeof enabled !== 'boolean') throw new Error(`${POLICY_FIELD}.enabled must be true or false`);
  if (typeof max_block_lines !== 'number' || !Number.isSafeInteger(max_block_lines) || max_block_lines < 1) {
    throw new Error(`${POLICY_FIELD}.max_block_lines must be a positive integer`);
  }
  return { enabled, max_block_lines };
}

type ViolationCode = 'process_archaeology' | 'unowned_todo' | 'oversized_comment_block';

interface CommentHygieneViolation {
  readonly code: ViolationCode;
  readonly file: string;
  readonly line: number;
  readonly reason: string;
  readonly fix: string;
}

const RESULT = { schema: COMMENT_HYGIENE_RESULT_SCHEMA, rule: RULES.CommentHygiene.id } as const;

type CommentHygieneResult = typeof RESULT & (
  | { readonly status: 'pass' | 'violation'; readonly checked_files: number; readonly violations: readonly CommentHygieneViolation[]; readonly error: null }
  | { readonly status: 'skipped'; readonly checked_files: 0; readonly violations: readonly []; readonly error: null; readonly reason: string }
  | { readonly status: 'error'; readonly checked_files: null; readonly violations: readonly []; readonly error: { readonly code: string; readonly message: string } }
);

interface SourceHunk {
  readonly start: number;
  readonly lines: string[];
}

interface CommentHygieneFile {
  readonly path: string;
  readonly added: ReadonlySet<number>;
  readonly hunks: readonly SourceHunk[];
  readonly source?: string;
}

const SOURCE_PATH = /^(?:src|scripts)\/[\s\S]+\.(?:[cm]?[jt]s|tsx|sh)$/;
const NEW_HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const GIT_ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' };

function patchPath(header: string): string | null {
  const name = header.replace(/\t$/, '');
  const path = name.startsWith('"')
    ? name.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abfnrtv"\\]/g, (escape) => {
      if (escape.length === 2) return GIT_ESCAPES[escape.slice(1)]!;
      const bytes = Uint8Array.from(escape.slice(1).split('\\'), (value) => parseInt(value, 8));
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    })
    : name;
  return path.startsWith('b/') ? path.slice(2) : null;
}

/** Read candidate line numbers and any context from a Git patch with standard path prefixes. */
export function parseCommentHygieneDiff(diff: string): CommentHygieneFile[] {
  const files: CommentHygieneFile[] = [];
  let file: { path: string; added: Set<number>; hunks: SourceHunk[] } | undefined;
  let hunk: SourceHunk | undefined;
  let remaining = 0;
  let regular = true;
  for (const row of diff.split('\n')) {
    if (row.startsWith('diff --git ')) {
      file = undefined;
      hunk = undefined;
      remaining = 0;
      regular = true;
    } else if (remaining > 0 && hunk && file) {
      if (row[0] !== ' ' && row[0] !== '+') continue;
      if (row[0] === '+') file.added.add(hunk.start + hunk.lines.length);
      hunk.lines.push(row.slice(1));
      remaining--;
    } else if (/^(?:new (?:file )?mode|index \S+) (?:120000|160000)$/.test(row)) {
      regular = false;
    } else if (row.startsWith('+++ ') && regular) {
      const path = patchPath(row.slice(4));
      if (path === null || !SOURCE_PATH.test(path)) continue;
      file = { path, added: new Set(), hunks: [] };
      files.push(file);
    } else if (file) {
      const header = NEW_HUNK.exec(row);
      if (!header) continue;
      hunk = { start: Number(header[1]), lines: [] };
      file.hunks.push(hunk);
      remaining = Number(header[2] ?? 1);
    }
  }
  return files.filter(({ added }) => added.size > 0);
}

type Span = readonly [start: number, end: number];

function lineEnd(source: string, start: number): number {
  const end = source.indexOf('\n', start);
  return end === -1 ? source.length : end;
}

function quotedEnd(source: string, start: number, escapes: boolean): number {
  const delimiter = source[start];
  let cursor = start + 1;
  while (cursor < source.length) {
    if (source[cursor] === delimiter) return cursor + 1;
    cursor += escapes && source[cursor] === '\\' ? 2 : 1;
  }
  return source.length;
}

interface JsCode {
  kind: 'code';
  previous: string;
  regexAllowed: boolean;
  readonly parens: boolean[];
  readonly braces: boolean[];
}

const jsCode = (): JsCode => ({ kind: 'code', previous: '', regexAllowed: true, parens: [], braces: [] });
const CONTROL_PAREN = /^(?:catch|for|if|switch|while|with)$/;
const EXPRESSION_FOLLOWS = /^(?:await|case|delete|do|else|in|instanceof|new|of|return|throw|typeof|void|yield)$/;
interface Jsx {
  kind: 'jsx';
  tags: number;
  typeArguments: number;
  part: 'opening' | 'closing' | 'text';
}

const BLOCK_FOLLOWS = /^(?:|[;{}]|=>|\)|do|else|finally|try)$/;

function* jsComments(source: string, allowJsx: boolean): Generator<Span> {
  const identifier = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/uy;
  const regex = /\/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]|[^\]\\\r\n\u2028\u2029])*\]|[^/\\[\r\n\u2028\u2029])+\/[a-z]*/iy;
  const jsLineBreak = /[\r\n\u2028\u2029]/g;
  const jsxStart = /<(?:>|(?!(?:const\s+[$\w]+|[$\w]+\s+extends\b))[$A-Z_a-z][$\w.:-]*(?=[\s/><]))/y;
  const modes: (JsCode | Jsx | { kind: 'template' })[] = [jsCode()];
  let cursor = source.startsWith('#!') ? lineEnd(source, 0) : 0;
  while (cursor < source.length) {
    const mode = modes.at(-1)!;
    const char = source[cursor]!;
    const next = source[cursor + 1];
    if (mode.kind === 'template') {
      if (char === '`') modes.pop();
      if (char === '$' && next === '{') modes.push(jsCode());
      cursor += char === '\\' || (char === '$' && next === '{') ? 2 : 1;
      continue;
    }
    if (mode.kind === 'jsx') {
      if (char === '{') {
        modes.push(jsCode());
      } else if (mode.part === 'text') {
        if (char === '<') {
          mode.part = next === '/' ? 'closing' : 'opening';
          if (mode.part === 'opening') mode.tags++;
        }
      } else if (char === '"' || char === "'") {
        cursor = quotedEnd(source, cursor, false);
        continue;
      } else if (char === '<') {
        mode.typeArguments++;
      } else if (char === '>') {
        if (mode.typeArguments > 0) {
          mode.typeArguments--;
        } else {
          if (mode.part === 'closing' || source[cursor - 1] === '/') mode.tags--;
          if (mode.tags === 0) modes.pop();
          mode.part = 'text';
        }
      }
      cursor++;
      continue;
    }
    if (/\s/u.test(char)) {
      cursor++;
      continue;
    }
    if (char === '/' && (next === '/' || next === '*')) {
      let end = source.length;
      if (next === '/') {
        jsLineBreak.lastIndex = cursor + 2;
        end = jsLineBreak.exec(source)?.index ?? end;
      } else {
        const closing = source.indexOf('*/', cursor + 2);
        if (closing >= 0) end = closing + 2;
      }
      yield [cursor, end];
      cursor = end;
      continue;
    }
    if (char === '}' && mode.braces.length === 0 && modes.length > 1) {
      modes.pop();
      cursor++;
      continue;
    }
    let token = char;
    jsxStart.lastIndex = cursor;
    if (allowJsx && char === '<' && mode.regexAllowed && jsxStart.test(source)) {
      modes.push({ kind: 'jsx', part: 'opening', tags: 1, typeArguments: 0 });
      token = 'literal';
      cursor++;
    } else if (char === '"' || char === "'") {
      cursor = quotedEnd(source, cursor, true);
    } else if (char === '`') {
      modes.push({ kind: 'template' });
      cursor++;
    } else {
      identifier.lastIndex = regex.lastIndex = cursor;
      if (char === '/' && mode.regexAllowed && regex.test(source)) {
        token = 'literal';
        cursor = regex.lastIndex;
      } else {
        token = identifier.exec(source)?.[0] ?? (/^(?:=>|\+\+|--|\?\.)$/.test(char + next) ? char + next : char);
        cursor += token.length;
      }
    }
    if (token === '(') mode.parens.push(CONTROL_PAREN.test(mode.previous));
    if (token === '{') mode.braces.push(BLOCK_FOLLOWS.test(mode.previous));
    if (token === ')') mode.regexAllowed = mode.parens.pop() === true;
    else if (token === '}') mode.regexAllowed = mode.braces.pop() === true;
    else if (/^[$\p{ID_Start}]/u.test(token)) mode.regexAllowed = mode.previous !== '.' && mode.previous !== '?.' && EXPRESSION_FOLLOWS.test(token);
    else mode.regexAllowed = /^[{([,;:=?!~+*/%&|^<>-]$/.test(token) || token === '=>';
    mode.previous = token;
  }
}

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

interface ShellCode {
  kind: 'code';
  parens: number;
  wordStart: boolean;
  readonly heredocs: Heredoc[];
}

const shellCode = (): ShellCode => ({ kind: 'code', parens: 0, wordStart: true, heredocs: [] });

function shellExpansionEnd(source: string, start: number, open: '(' | '{', close: ')' | '}'): number {
  let depth = 1;
  let cursor = start + 1;
  while (cursor < source.length && depth > 0) {
    const char = source[cursor];
    if (char === '"' || char === "'") cursor = quotedEnd(source, cursor, char === '"');
    else if (char === '\\') cursor += 2;
    else {
      if (char === open) depth++;
      if (char === close) depth--;
      cursor++;
    }
  }
  return cursor;
}

function* shellComments(source: string): Generator<Span> {
  const heredoc = /<<(-)?[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\[^\n]|[^\s'"\\;|&()<>])+)/y;
  const modes: (ShellCode | { kind: 'quoted' })[] = [shellCode()];
  let cursor = 0;
  while (cursor < source.length) {
    const mode = modes.at(-1)!;
    const char = source[cursor]!;
    const next = source[cursor + 1];
    if (char === '\\') {
      if (mode.kind === 'code' && next !== '\n') mode.wordStart = false;
      cursor += 2;
      continue;
    }
    if (char === '$' && next === '{') {
      if (mode.kind === 'code') mode.wordStart = false;
      cursor = shellExpansionEnd(source, cursor + 1, '{', '}');
      continue;
    }
    if (source.startsWith('$((', cursor) || (mode.kind === 'code' && source.startsWith('((', cursor))) {
      if (mode.kind === 'code') mode.wordStart = false;
      cursor = shellExpansionEnd(source, cursor + (char === '$' ? 1 : 0), '(', ')');
      continue;
    }
    if (char === '$' && next === '(') {
      if (mode.kind === 'code') mode.wordStart = false;
      modes.push(shellCode());
      cursor += 2;
      continue;
    }
    if (mode.kind === 'quoted') {
      if (char === '"') modes.pop();
      cursor++;
      continue;
    }
    if (char === '#' && mode.wordStart) {
      const end = lineEnd(source, cursor);
      yield [cursor, end];
      cursor = end;
      continue;
    }
    if (char === '\n') {
      cursor++;
      for (const { delimiter, stripTabs } of mode.heredocs) {
        while (cursor < source.length) {
          const end = lineEnd(source, cursor);
          const line = source.slice(cursor, end).replace(/\r$/, '');
          cursor = end + 1;
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
        }
      }
      mode.heredocs.length = 0;
      mode.wordStart = true;
      continue;
    }
    if (char === '<' && next === '<') {
      if (source[cursor + 2] === '<') {
        cursor += 3;
      } else {
        heredoc.lastIndex = cursor;
        const match = heredoc.exec(source);
        if (match) {
          const delimiter = match[2]!.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_token, single, double, escaped) => single ?? double ?? escaped);
          mode.heredocs.push({ delimiter, stripTabs: match[1] === '-' });
          cursor = heredoc.lastIndex;
          mode.wordStart = false;
          continue;
        }
        cursor += 2;
      }
      mode.wordStart = true;
      continue;
    }
    if (char === '"') modes.push({ kind: 'quoted' });
    if (char === '(') mode.parens++;
    if (char === ')') {
      if (mode.parens > 0) mode.parens--;
      else if (modes.length > 1) modes.pop();
    }
    mode.wordStart = /[\s;|&()<>]/.test(char);
    cursor = char === "'" || char === '`' ? quotedEnd(source, cursor, char === '`') : cursor + 1;
  }
}

const PROCESS_DIARY = /\b(?:this PR|this work package|gatekeeper\s+(?:CRITICAL\s+)?fix|review round|(?:WP|EPC|HRD)-?\d+)\b|\bLive repro:/i;
const NAMED_OPTION_OR_SPRINT = /\b(?:Option [AB]|Sprint [A-Z0-9]+)\b/;
const TODO = /\b(?:TODO|FIXME)\b/i;
const ISSUE_REF = /#\d+\b/;
const REMOVAL_CONDITION = /\b(?:remove after|until)\s+\S/i;
const ARCHCONTEXT_MARKER = /^(?:<!--\s*)?(?:BEGIN|END) ARCHCONTEXT\b/;
const LICENSE_HEADER = /^(?:SPDX-(?:License-Identifier|FileCopyrightText):|Copyright\b)/i;

function commentText(line: string): string {
  return line.trim().replace(/^(?:\/{2,}|\/\*+|\*+\/?|#)\s*/, '').trim();
}

function collectAddedComments(file: CommentHygieneFile): Map<number, string[]> {
  const comments = new Map<number, string[]>();
  // A hunk can start inside a literal or block comment. Complete candidate text preserves the opening delimiter.
  const chunks = file.source === undefined
    ? file.hunks.map(({ start, lines }) => ({ start, text: lines.join('\n') }))
    : [{ start: 1, text: file.source }];
  for (const { start, text } of chunks) {
    const spans = file.path.endsWith('.sh') ? shellComments(text) : jsComments(text, /\.(?:tsx|[cm]?js)$/.test(file.path));
    let line = start;
    let nextBreak = text.indexOf('\n');
    for (const [from, to] of spans) {
      while (nextBreak !== -1 && nextBreak < from) {
        line++;
        nextBreak = text.indexOf('\n', nextBreak + 1);
      }
      const parts = text.slice(from, to).split('\n');
      if (line === 1 && text.slice(0, from).trim() === '' && LICENSE_HEADER.test(parts.map(commentText).find(Boolean) ?? '')) continue;
      for (const [offset, raw] of parts.entries()) {
        const number = line + offset;
        if (!file.added.has(number) || (number === 1 && raw.startsWith('#!'))) continue;
        const part = commentText(raw);
        if (ARCHCONTEXT_MARKER.test(part)) continue;
        const existing = comments.get(number);
        if (existing) existing.push(part);
        else comments.set(number, [part]);
      }
    }
  }
  return comments;
}

export function evaluateCommentHygiene(
  files: readonly CommentHygieneFile[],
  config: CommentHygieneConfig = DEFAULT_CONFIG,
): CommentHygieneResult {
  if (!config.enabled) {
    return { ...RESULT, status: 'skipped', reason: `${POLICY_FIELD}.enabled is false`, checked_files: 0, violations: [], error: null };
  }
  const violations: CommentHygieneViolation[] = [];
  for (const file of files) {
    let blockStart = 0;
    let previous = -1;
    for (const [line, comments] of collectAddedComments(file)) {
      if (line !== previous + 1) blockStart = line;
      if (line - blockStart === config.max_block_lines) {
        violations.push({ code: 'oversized_comment_block', file: file.path, line: blockStart,
          reason: `More than ${config.max_block_lines} contiguous added comment lines`,
          fix: 'Keep the invariant near the code and move longer explanations to the relevant documentation.' });
      }
      previous = line;
      if (comments.some((text) => PROCESS_DIARY.test(text) || NAMED_OPTION_OR_SPRINT.test(text))) {
        violations.push({ code: 'process_archaeology', file: file.path, line,
          reason: 'Comment records work or review history', fix: 'Explain the present constraint and keep change history in the issue.' });
      }
      if (comments.some((text) => TODO.test(text) && !(ISSUE_REF.test(text) && REMOVAL_CONDITION.test(text)))) {
        violations.push({ code: 'unowned_todo', file: file.path, line,
          reason: 'TODO or FIXME requires an issue and removal condition', fix: 'Add an issue reference and state when to remove the code.' });
      }
    }
  }
  return { ...RESULT, status: violations.length ? 'violation' : 'pass', checked_files: files.length, violations, error: null };
}

export function commentHygieneError(code: string, message: string): CommentHygieneResult {
  return { ...RESULT, status: 'error', checked_files: null, violations: [], error: { code, message } };
}

export function describeCommentHygiene(result: CommentHygieneResult): string[] {
  if (result.status === 'error') return [`[CommentHygiene] error (${result.error.code}). ${result.error.message}`];
  if (result.status === 'skipped') return [`[CommentHygiene] skipped. ${result.reason}`];
  const lines = [`[CommentHygiene] ${result.status}. ${result.checked_files} files, ${result.violations.length} violations.`];
  for (const finding of result.violations) {
    lines.push(`[CommentHygiene] ${finding.code} ${finding.file}:${finding.line}: ${finding.reason}. Fix: ${finding.fix}`);
  }
  if (result.status === 'violation') lines.push(`[CommentHygiene] ${RULES.CommentHygiene.repair}`);
  return lines;
}

export function renderCommentHygieneSummary(result: CommentHygieneResult): string {
  return `### CommentHygiene: ${result.status}\n\n${describeCommentHygiene(result).map((line) => `    ${line}`).join('\n')}\n\n`;
}
