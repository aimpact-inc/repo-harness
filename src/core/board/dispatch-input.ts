import type { Nodes, Paragraph } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { sha256Hex } from '../evidence/sha256';
import { planOrderUnits, type PlanBlockV3 } from './plan-block';
import { redactReviewInputText } from './review';
import type { BoardTier } from './review-rules';
import type { RoutingClass } from './seats-settings';
import {
  BOUNDARY_QUESTION_HEADER, DECISION_HEADER, WRITE_ACCESS, commentId, field, parseDecisionComment,
  type BoardCommentPageV1, type BoardCommentV1,
} from './source';
import { ABSENT_ASSIGNMENT_VALUE, isSecretFieldName } from '../security/secret-patterns';

const DISPATCH_INPUT_MARKER = /^<!-- repo-harness-dispatch-input:v1 issue=(?<issue>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;
export const SCOPE_CHANGE_HEADER = 'repo-harness scope change';

export const DEEP_EXECUTION_MODE_LINE = 'Execution mode: deep (Tier S) — own exploration, root-cause tracing, and convergence within the declared boundaries and acceptance checks.';
export const FAST_EXECUTION_MODE_LINE = 'Execution mode: fast (bounded) — follow the locked boundaries and skeleton literally, run the declared verification command, and stop with a boundary question on any unclosed design branch.';
/** Tier-aware execution framing appended to the initial worker dispatch packet. */
export function dispatchExecutionModeLine(routeClass: RoutingClass): string {
  return routeClass === 'important_deep' || routeClass === 'simple_deep' ? DEEP_EXECUTION_MODE_LINE : FAST_EXECUTION_MODE_LINE;
}
export const dispatchInputRelativePath = (leadIssue: number): string => `.repo-harness/dispatch-input/${leadIssue}.md`;
/** Prefix dispatch-input packets with an integrity-bound ownership marker so existing user/edited files are never overwritten. */
export function withDispatchInputOwnershipMarker(leadIssue: number, body: string): string {
  const normalized = body.replace(/\r\n/gu, '\n');
  return `<!-- repo-harness-dispatch-input:v1 issue=${leadIssue} sha256=${sha256Hex(normalized)} -->\n${normalized}`;
}
/** True only when `content` carries a matching `repo-harness-dispatch-input:v1` header whose SHA-256 matches lines 2..end verbatim. */
export function isHarnessOwnedDispatchInput(content: string, leadIssue: number): boolean {
  const normalized = content.replace(/\r\n/gu, '\n'), nl = normalized.indexOf('\n');
  const match = nl === -1 ? null : DISPATCH_INPUT_MARKER.exec(normalized.slice(0, nl));
  return match !== null && Number(match.groups?.issue) === leadIssue && match.groups?.sha === sha256Hex(normalized.slice(nl + 1));
}

const MULTI_WORD_SECRET_LABEL_SOURCE = '(?:API|ACCESS|SECRET|AUTH|PRIVATE)[ \\t]+KEY|PASS[ \\t]+PHRASE|(?:DATABASE|POSTGRES|REDIS)[ \\t]+URL|MONGODB[ \\t]+URI';
const MULTI_WORD_SECRET_LABEL_EXACT = new RegExp(`^(?:${MULTI_WORD_SECRET_LABEL_SOURCE})$`, 'iu');
const INLINE_QUOTED_ASSIGN_HEADER = new RegExp(
  `(?<![A-Za-z0-9_-])(?:`
    + `(\\*\\*|__|\`|["'])((?:${MULTI_WORD_SECRET_LABEL_SOURCE}|[A-Za-z0-9_-]+))\\1\\s*[:=]`
    + `|(\\*\\*|__|\`)((?:${MULTI_WORD_SECRET_LABEL_SOURCE}|[A-Za-z0-9_-]+)[:=])\\3`
    + `|((?:${MULTI_WORD_SECRET_LABEL_SOURCE}|[A-Za-z0-9_-]+))\\s*[:=]`
    + `)[ \\t]*(?=["'])`,
  'giu',
);
const SHELL_SECRET_ASSIGN_WORD = /^((?:--)?([A-Za-z_][A-Za-z0-9_-]*)=)([\s\S]*)$/u;
const BARE_SHELL_ASSIGN = /(?<![A-Za-z0-9_-])((?:--)?([A-Za-z_][A-Za-z0-9_-]*)=)(?=[^\s])/gu;
const BARE_CURL_START = /(?<![A-Za-z0-9_-])(?:(['"])curl\1|\\?curl)(?=[ \t\\<>])/giu;
const HAS_SHELL_WORD_CONSTRUCT = /\$\(|\$\{|\$'|[`]|<\(|>\(/u;
const CURL_LONG_AUTH_FLAGS = ['--user', '--proxy-user', '--oauth2-bearer', '--cookie'] as const;
const CURL_NOARG_SHORT_FLAG = /[46#BfgGiIjJklLMnNOpqRsSvVZ]/u;
const SHELL_REDIR_OP = /(?:\d*(?:<<<|<<-|<<|>>|>\||>&|<>|<&|[<>])|&>>|&>)/uy;

const isSecretAssignmentKey = (rawKey: string): boolean => {
  const trimmed = rawKey.replace(/[:=]$/u, '').trim();
  return isSecretFieldName(trimmed) || MULTI_WORD_SECRET_LABEL_EXACT.test(trimmed);
};
const pushMask = (prefix: string, replacements: string[], value: string): string => { replacements.push(value); return `${prefix}${replacements.length - 1}\uE001`; };
const makeMaskSentinelPrefix = (text: string): string => {
  let salt = 0, prefix = '\uE000RHMASK0_';
  while (text.includes(prefix)) prefix = `\uE000RHMASK${++salt}_`;
  return prefix;
};
const restoreMaskSentinels = (text: string, prefix: string, replacements: readonly string[]): string =>
  replacements.length === 0 ? text : text.replace(new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(\\d+)\uE001`, 'gu'), (_m, idx: string) => replacements[Number(idx)] ?? '');

interface MaskedSpan { readonly start: number; readonly end: number; readonly replacement: string; }
type ShellOuterQuote = '"' | "'" | '`' | null;

function applyMaskedSpans(text: string, spans: MaskedSpan[], prefix: string, replacements: string[]): string {
  if (spans.length === 0) return text;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '', cursor = 0;
  for (const span of spans) { if (span.start < cursor) continue; out += text.slice(cursor, span.start) + pushMask(prefix, replacements, span.replacement); cursor = span.end; }
  return out + text.slice(cursor);
}

function unclosedQuoteIn(line: string, resetInSubshell = false): ShellOuterQuote {
  let quote: ShellOuterQuote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) i += 1;
      else if (ch === '$' && line[i + 1] === '(') {
        const end = scanBalancedShellGroup(line, i + 2, ')');
        if (end !== -1) i = end - 1; else if (resetInSubshell) { quote = null; i += 1; }
      } else if (resetInSubshell && ch === '`') {
        const end = scanShellQuotedSegment(line, i, 1);
        if (end !== -1) i = end - 1; else quote = '`';
      } else if (ch === '"') quote = null;
    } else if (quote === "'") { if (ch === "'") quote = null; }
    else if (quote === '`') { if (ch === '\\' && i + 1 < line.length) i += 1; else if (ch === '`') quote = null; }
    else if (ch === '"') quote = '"';
    else if (resetInSubshell && ch === '`') quote = '`';
    else if (ch === "'" && (i === 0 || !/[A-Za-z0-9_]/u.test(line[i - 1]!))) quote = "'";
  }
  return quote;
}

function scanClosedSingleLineQuote(line: string, openIndex: number): number {
  const quote = line[openIndex];
  if (quote !== '"' && quote !== "'") return -1;
  for (let i = openIndex + 1; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length) { i += 1; continue; }
    if (quote === '"' && ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(line, i + 2, line[i + 1] === '(' ? ')' : '}');
      if (nestedEnd !== -1) { i = nestedEnd - 1; continue; }
    } else if (quote === '"' && ch === '`') {
      const nestedEnd = scanShellQuotedSegment(line, i, 1);
      if (nestedEnd !== -1) { i = nestedEnd - 1; continue; }
    }
    if (ch === quote) return i;
  }
  return -1;
}

function isProseTokenBoundary(line: string, index: number, enclosingQuote?: '"' | "'"): boolean {
  if (index >= line.length) return true;
  const ch = line[index]!;
  if (/[ \t`;,)\]}&|<>]/u.test(ch)) return true;
  if ((ch === '.' || ch === '!' || ch === '?') && (index + 1 >= line.length || /[ \t`]/u.test(line[index + 1]!))) return true;
  return enclosingQuote !== undefined && ch === enclosingQuote && isProseTokenBoundary(line, index + 1);
}

function scanAdjacentSingleLineValueEnd(line: string, start: number, outerQuote: '"' | "'"): number {
  let i = start;
  while (i < line.length) {
    if (isProseTokenBoundary(line, i, outerQuote)) return i;
    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      const close = scanClosedSingleLineQuote(line, i);
      if (close === -1) return -1;
      i = close + 1; continue;
    }
    i += ch === '\\' && i + 1 < line.length ? 2 : 1;
  }
  return i;
}

function redactMarkdownCodeNodes(text: string, prefix: string, replacements: string[]): string {
  if (!text.includes('`') && !text.includes('~') && !text.includes('\n')) return text;
  const spans: MaskedSpan[] = [];
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const walk = (node: Nodes): void => {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined || end <= start) return;
      const redacted = redactDispatchVerificationCommand(node.value);
      if (redacted === node.value) return;
      if (node.type === 'inlineCode') { spans.push({ start, end, replacement: formatInlineCodeSpan(redacted) }); return; }
      const rawSlice = text.slice(start, end);
      const lineStart = text.lastIndexOf('\n', start - 1) + 1;
      const linePrefix = text.slice(lineStart, start).replace(/(?:[-*+]|\d+[.)])([ \t]+)/gu, m => ' '.repeat(m.length));
      const firstNl = rawSlice.indexOf('\n');
      const openLine = (firstNl === -1 ? rawSlice : rawSlice.slice(0, firstNl)).replace(/\r$/u, '');
      const openFence = /^(`{3,}|~{3,})/u.exec(openLine);
      const redactedLines = redacted === '' ? [] : redacted.split('\n');
      if (openFence !== null) {
        const safeOpen = redactReviewInputText(openLine);
        const lastNl = rawSlice.lastIndexOf('\n');
        const lastLine = lastNl === -1 ? '' : rawSlice.slice(lastNl + 1).replace(/\r$/u, '');
        const strippedClose = lastLine.startsWith(linePrefix) ? lastLine.slice(linePrefix.length) : lastLine.replace(/^[ \t>]*/u, '');
        const hasClose = lastNl >= firstNl && firstNl !== -1
          && new RegExp(`^ {0,3}${openFence[1]![0]!}{${openFence[1]!.length},}[ \\t]*$`, 'u').test(strippedClose);
        const bodyPart = redactedLines.map(line => (line === '' ? linePrefix.trimEnd() : `${linePrefix}${line}`)).join(eol);
        spans.push({ start, end, replacement: hasClose
          ? `${safeOpen}${eol}${bodyPart === '' ? '' : `${bodyPart}${eol}`}${lastLine}`
          : `${safeOpen}${bodyPart === '' ? '' : `${eol}${bodyPart}`}` });
      } else {
        const firstIndent = /^(?: {4}|\t)/u.exec(rawSlice)?.[0] ?? '    ';
        spans.push({ start, end, replacement: redactedLines.map((l, idx) => (l === '' ? '' : `${idx === 0 ? firstIndent : `${linePrefix}${firstIndent}`}${l}`)).join(eol) });
      }
      return;
    }
    if ('children' in node) for (const child of node.children) walk(child);
  };
  walk(fromMarkdown(text));
  return applyMaskedSpans(text, spans, prefix, replacements);
}

function redactBareShellSubstAssignments(text: string, prefix: string, replacements: string[]): string {
  if (!text.includes('=')) return text;
  const regex = new RegExp(BARE_SHELL_ASSIGN.source, BARE_SHELL_ASSIGN.flags);
  let out = '', cursor = 0, match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index < cursor || !isSecretFieldName(match[2]!)) continue;
    const valueStart = match.index + match[0].length;
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const lf = text.indexOf('\n', valueStart);
    const lineEnd = lf === -1 ? text.length : (lf > lineStart && text[lf - 1] === '\r' ? lf - 1 : lf);
    const line = text.slice(lineStart, lineEnd), first = text[valueStart]!;
    const closeIndex = first === '"' || first === "'" ? scanClosedSingleLineQuote(line, valueStart - lineStart) : -1;
    const closedSingleLineQuote = closeIndex !== -1 && isProseTokenBoundary(line, closeIndex + 1, first === '"' ? "'" : '"');
    if (closedSingleLineQuote && (first === "'" || !HAS_SHELL_WORD_CONSTRUCT.test(line.slice(valueStart - lineStart, closeIndex + 1)))) continue;
    const scanned = scanShellWord(text, match.index);
    if (closedSingleLineQuote && scanned.unclosed) continue;
    const rawValue = text.slice(valueStart, scanned.end), lineRest = line.slice(valueStart - lineStart);
    const isShellValue = scanned.unclosed
      ? (first === '"' || first === "'" || first === '(' || lineRest.includes('"') || HAS_SHELL_WORD_CONSTRUCT.test(lineRest))
      : (scanned.end > lineEnd || first === '(' || HAS_SHELL_WORD_CONSTRUCT.test(rawValue));
    if (!isShellValue) continue;
    const concat = scanned.unclosed ? { end: scanned.end, unclosed: true } : scanConcatenatedValueEnd(text, valueStart, scanned.end, false);
    const replacement = !concat.unclosed && concat.end === scanned.end && ABSENT_ASSIGNMENT_VALUE.test(rawValue)
      ? text.slice(match.index, scanned.end) : `${match[1]}[REDACTED]`;
    out += text.slice(cursor, match.index) + pushMask(prefix, replacements, replacement);
    cursor = regex.lastIndex = concat.end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const lineContStep = (text: string, i: number): number =>
  text[i] === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n')) ? (text[i + 1] === '\r' ? 3 : 2) : 0;

function skipHorizontal(text: string, i: number, allowNewline = false): number {
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t') { i += 1; continue; }
    const cont = lineContStep(text, i);
    if (cont > 0) { i += cont; continue; }
    if (allowNewline && (ch === '\r' || ch === '\n')) { i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1; continue; }
    break;
  }
  return i;
}

function redactBareCurlSubstitutions(text: string, prefix: string, replacements: string[]): string {
  if (!/curl/iu.test(text)) return text;
  const regex = new RegExp(BARE_CURL_START.source, BARE_CURL_START.flags);
  const spans: MaskedSpan[] = [];
  let maxScannedEnd = 0, match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const nested = match.index < maxScannedEnd;
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const outerQuote = unclosedQuoteIn(text.slice(lineStart, match.index), true);
    let i = match.index + match[0].length, expectValue = false, sawRedir = false;
    const quotedCurl = match[0].toLowerCase() !== 'curl';
    while (i < text.length) {
      i = skipHorizontal(text, i);
      if (i >= text.length) break;
      const ch = text[i]!;
      const redirEnd = scanShellRedirectionEnd(text, i, outerQuote);
      if (redirEnd !== -1) { sawRedir = true; i = redirEnd; continue; }
      if ((outerQuote !== null && ch === outerQuote) || (isShellSeparator(ch) && !((ch === '<' || ch === '>') && text[i + 1] === '('))) break;
      const wordStart = i, scanned = scanShellWord(text, wordStart, outerQuote), word = text.slice(wordStart, scanned.end);
      i = scanned.end;
      if (expectValue) {
        expectValue = false;
        const absent = !scanned.unclosed && (word === '' || ABSENT_ASSIGNMENT_VALUE.test(word));
        if (!absent && (nested || scanned.unclosed || sawRedir || quotedCurl || HAS_SHELL_WORD_CONSTRUCT.test(word) || word.includes('\n'))) {
          spans.push({ start: wordStart, end: scanned.end, replacement: '[REDACTED]' });
        }
        continue;
      }
      if (word === '--') break;
      const auth = matchCurlAuthWord(word);
      if (auth?.kind === 'next') { expectValue = true; continue; }
      if (auth?.kind === 'inline') {
        const val = word.slice(auth.prefixLen, word.length - auth.closeQuote.length);
        const absent = !scanned.unclosed && (val === '' || ABSENT_ASSIGNMENT_VALUE.test(val));
        if (!absent && (nested || scanned.unclosed || sawRedir || quotedCurl || HAS_SHELL_WORD_CONSTRUCT.test(word) || val.includes('\n'))) {
          spans.push({ start: wordStart, end: scanned.end, replacement: `${word.slice(0, auth.prefixLen)}[REDACTED]${auth.closeQuote}` });
        }
        continue;
      }
      if (scanned.unclosed) break;
    }
    if (i > maxScannedEnd) maxScannedEnd = i;
  }
  return applyMaskedSpans(text, spans, prefix, replacements);
}

function redactDispatchInputTextInternal(text: string, redactCodeBlocks: boolean): string {
  if (text === '') return '';
  const prefix = makeMaskSentinelPrefix(text), replacements: string[] = [];
  const afterCode = redactCodeBlocks ? redactMarkdownCodeNodes(text, prefix, replacements) : text;
  const afterSubst = redactBareCurlSubstitutions(redactBareShellSubstAssignments(afterCode, prefix, replacements), prefix, replacements);
  const lineParts: string[] = [];
  let lineStart = 0;

  while (lineStart <= afterSubst.length) {
    const lf = afterSubst.indexOf('\n', lineStart);
    const rawLineEnd = lf === -1 ? afterSubst.length : lf;
    const contentEnd = rawLineEnd > lineStart && afterSubst[rawLineEnd - 1] === '\r' ? rawLineEnd - 1 : rawLineEnd;
    const line = afterSubst.slice(lineStart, contentEnd), eol = lf === -1 ? '' : afterSubst.slice(contentEnd, lf + 1);

    if (line !== '' && (line.includes('"') || line.includes("'")) && unclosedQuoteIn(line) === null) {
      const header = new RegExp(INLINE_QUOTED_ASSIGN_HEADER.source, INLINE_QUOTED_ASSIGN_HEADER.flags);
      let out = '', cursor = 0, match: RegExpExecArray | null;
      while ((match = header.exec(line)) !== null) {
        if (!isSecretAssignmentKey(match[2] ?? match[4] ?? match[5] ?? '')) continue;
        const valueStart = match.index + match[0].length, closeIndex = scanClosedSingleLineQuote(line, valueStart);
        if (closeIndex === -1) continue;
        const oppositeQuote: '"' | "'" = line[valueStart] === '"' ? "'" : '"';
        let valueEnd = isProseTokenBoundary(line, closeIndex + 1, oppositeQuote)
          ? closeIndex + 1 : scanAdjacentSingleLineValueEnd(line, closeIndex + 1, oppositeQuote);
        if (valueEnd === -1) continue;
        const rest = line.slice(valueEnd);
        if (/^[ \t]*\+?[ \t]*\\$/u.test(rest) || /^[ \t]*\+[ \t]*$/u.test(rest) || /^\r?\n[ \t]*\+/u.test(afterSubst.slice(contentEnd))) continue;
        const concat = scanConcatenatedValueEnd(line, valueStart, valueEnd, false);
        if (concat.unclosed) continue;
        valueEnd = concat.end;
        const replacement = ABSENT_ASSIGNMENT_VALUE.test(line.slice(valueStart, valueEnd)) ? line.slice(match.index, valueEnd) : `${match[0]}[REDACTED]`;
        out += line.slice(cursor, match.index) + pushMask(prefix, replacements, replacement);
        cursor = header.lastIndex = valueEnd;
      }
      lineParts.push(cursor === 0 ? line : out + line.slice(cursor), eol);
    } else lineParts.push(line, eol);
    if (lf === -1) break;
    lineStart = lf + 1;
  }

  return restoreMaskSentinels(redactReviewInputText(replacements.length === 0 ? text : lineParts.join('')), prefix, replacements);
}

/**
 * Redact one source field (issue body, title, comment, hold reason, or metadata) using the shared
 * `redactReviewInputText` pipeline (assignments, token literals, curl auth, and `.netrc` passwords)
 * while redacting shell code blocks/substitutions and preserving trailing commands/prose after closed quoted assignments.
 */
export function redactDispatchInputText(text: string): string {
  return redactDispatchInputTextInternal(text, true);
}

const isShellSeparator = (ch: string): boolean => /[ \t\r\n;&|()<>]/u.test(ch);
const SHELL_COMMAND_KEYWORDS = new Set(['then', 'do', 'else', 'elif', '{', 'in']);

interface PendingHeredoc { readonly delimiter: string; readonly stripTabs: boolean; readonly quoted: boolean; }

function parseHeredocOperator(command: string, start: number): { readonly status: 'unclosed' } | (PendingHeredoc & { readonly status: 'ok'; readonly end: number }) | null {
  const stripTabs = command[start + 2] === '-';
  let i = start + (stripTabs ? 3 : 2), delimiter = '', hasToken = false, quoted = false;
  while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i += 1;
  while (i < command.length && !isShellSeparator(command[i]!)) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      hasToken = quoted = true; i += 1;
      let closed = false;
      while (i < command.length) {
        const cur = command[i]!;
        if (ch === '"' && cur === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\' || command[i + 1] === '\n')) {
          if (command[i + 1] !== '\n') delimiter += command[i + 1]!;
          i += 2; continue;
        }
        if (cur === ch) { i += 1; closed = true; break; }
        if (cur === '\n' || cur === '\r') return { status: 'unclosed' };
        delimiter += cur; i += 1;
      }
      if (!closed) return { status: 'unclosed' };
    } else if (ch === '\\' && i + 1 < command.length && command[i + 1] !== '\n' && command[i + 1] !== '\r') { hasToken = quoted = true; delimiter += command[i + 1]!; i += 2; }
    else { hasToken = true; delimiter += ch; i += 1; }
  }
  return hasToken ? { status: 'ok', end: i, delimiter, stripTabs, quoted } : null;
}

const endsWithOddBackslashes = (line: string): boolean => {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i -= 1) count += 1;
  return count % 2 === 1;
};

function consumePendingHeredocs(command: string, start: number, heredocs: readonly PendingHeredoc[]): number {
  let pos = start;
  for (const heredoc of heredocs) {
    let closed = false;
    while (pos <= command.length) {
      let logical = '', firstPhysical = true, hitEof = false;
      while (pos <= command.length) {
        const lf = command.indexOf('\n', pos), rawEnd = lf === -1 ? command.length : lf;
        const lineEnd = rawEnd > pos && command[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
        let segment = command.slice(pos, lineEnd);
        if (heredoc.stripTabs && firstPhysical) segment = segment.replace(/^\t+/u, '');
        pos = lf === -1 ? command.length + 1 : lf + 1;
        if (lf === -1) hitEof = true;
        if (!heredoc.quoted && !hitEof && endsWithOddBackslashes(segment)) { logical += segment.slice(0, -1); firstPhysical = false; continue; }
        logical += segment; break;
      }
      if (logical === heredoc.delimiter) { closed = true; break; }
      if (hitEof) break;
    }
    if (!closed) return -1;
  }
  return Math.min(pos, command.length);
}

function tryQueueHeredoc(command: string, index: number, pending: PendingHeredoc[]): number | null {
  if (command[index] !== '<' || command[index + 1] !== '<') return null;
  if (command[index + 2] === '<') return index + 3;
  const heredoc = parseHeredocOperator(command, index);
  if (heredoc === null) return null;
  if (heredoc.status === 'unclosed') return -1;
  pending.push(heredoc); return heredoc.end;
}

const flushHeredocsAtNewline = (command: string, nlIndex: number, pending: PendingHeredoc[]): number => {
  const after = consumePendingHeredocs(command, nlIndex + 1, pending);
  if (after !== -1) pending.length = 0;
  return after;
};

function scanShellQuotedSegment(command: string, start: number, nesting: number): number {
  if (nesting > 64) return -1;
  const isAnsiSingle = command[start] === '$' && command[start + 1] === "'";
  const quote = isAnsiSingle ? "'" : (command[start] as '"' | "'" | '`');
  const allowsEscape = isAnsiSingle || quote === '"' || quote === '`', pending: PendingHeredoc[] = [];
  let i = isAnsiSingle ? start + 2 : start + 1;
  while (i < command.length) {
    const cur = command[i]!;
    if (allowsEscape && cur === '\\' && i + 1 < command.length) { i += command[i + 1] === '\r' && command[i + 2] === '\n' ? 3 : 2; continue; }
    if ((quote === '"' && !isAnsiSingle && cur === '$' && (command[i + 1] === '(' || command[i + 1] === '{'))
      || (quote === '`' && cur === '$' && command[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(command, i + 2, command[i + 1] === '(' ? ')' : '}', nesting + 1);
      if (nestedEnd === -1) return -1;
      i = nestedEnd; continue;
    }
    if (quote === '"' && !isAnsiSingle && cur === '`') { const nestedEnd = scanShellQuotedSegment(command, i, nesting + 1); if (nestedEnd === -1) return -1; i = nestedEnd; continue; }
    if (quote === '`') {
      const next = tryQueueHeredoc(command, i, pending);
      if (next !== null) { if (next === -1) return -1; i = next; continue; }
      if (cur === '\n' && pending.length > 0) { const after = flushHeredocsAtNewline(command, i, pending); if (after === -1) return -1; i = after; continue; }
    }
    if (cur === quote) return quote === '`' && pending.length > 0 && command.indexOf('\n', i + 1) !== -1 ? -1 : i + 1;
    i += 1;
  }
  return -1;
}

function scanBalancedShellGroup(command: string, start: number, closeChar: ')' | '}' | ']', nesting = 0): number {
  if (nesting > 64) return -1;
  const openChar = closeChar === ')' ? '(' : closeChar === '}' ? '{' : '[', pending: PendingHeredoc[] = [];
  let depth = 1, caseDepth = 0, atCommandStart = closeChar === ')', i = start;
  while (i < command.length) {
    const ch = command[i]!;
    if (closeChar === ')' && ch === '#' && (i === start || /[\s;&|(]/u.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i + 1);
      if (nl === -1) return -1;
      i = nl; continue;
    }
    if (ch === '\\' && i + 1 < command.length) { i += command[i + 1] === '\r' && command[i + 2] === '\n' ? 3 : 2; atCommandStart = false; continue; }
    if ((ch === '$' && command[i + 1] === "'") || ch === '"' || ch === "'" || ch === '`') { const end = scanShellQuotedSegment(command, i, nesting); if (end === -1) return -1; i = end; atCommandStart = false; continue; }
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(command, i + 2, command[i + 1] === '(' ? ')' : '}', nesting + 1);
      if (nestedEnd === -1) return -1;
      i = nestedEnd; atCommandStart = false; continue;
    }
    if (closeChar === ')') { const next = tryQueueHeredoc(command, i, pending); if (next !== null) { if (next === -1) return -1; i = next; atCommandStart = false; continue; } }
    if (ch === openChar) { depth += 1; i += 1; if (closeChar === ')') atCommandStart = true; continue; }
    if (ch === closeChar) {
      if (closeChar === ')' && depth === 1 && caseDepth > 0) { i += 1; atCommandStart = true; continue; }
      depth -= 1; i += 1;
      if (depth === 0) {
        if (closeChar === ')' && pending.length > 0 && command.indexOf('\n', i) !== -1) {
          const arithmeticClose = command[start] === '(' && i >= start + 2 && command[i - 2] === ')' && pending.every(entry => !entry.quoted);
          if (!arithmeticClose) return -1;
        }
        return i;
      }
      atCommandStart = false; continue;
    }
    if (closeChar === ')') {
      if (ch === '\n') {
        atCommandStart = true;
        if (pending.length > 0) { const after = flushHeredocsAtNewline(command, i, pending); if (after === -1) return -1; i = after; continue; }
        i += 1; continue;
      }
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\r') { atCommandStart = true; i += 1; continue; }
      if (ch === ' ' || ch === '\t') { i += 1; continue; }
      if (/[A-Za-z_]/u.test(ch)) {
        const wordStart = i;
        while (i < command.length && /[A-Za-z0-9_]/u.test(command[i]!)) i += 1;
        const word = command.slice(wordStart, i);
        if (depth === 1 && (i >= command.length || /[\s;&|)]/u.test(command[i]!))) {
          if (atCommandStart && word === 'case') { caseDepth += 1; atCommandStart = false; }
          else if (caseDepth > 0 && word === 'esac') { caseDepth -= 1; atCommandStart = false; }
          else atCommandStart = SHELL_COMMAND_KEYWORDS.has(word);
        } else atCommandStart = false;
        continue;
      }
      atCommandStart = false;
    }
    i += 1;
  }
  return -1;
}

function scanShellWord(command: string, start: number, outerQuote: ShellOuterQuote = null): { readonly end: number; readonly unclosed: boolean; readonly singleQuotedSpan: boolean } {
  let i = start, singleQuotedSpan = false, quoteSegments = 0, hasUnquotedChars = false;
  const failUnclosed = () => ({ end: command.length, unclosed: true, singleQuotedSpan: false });
  while (i < command.length) {
    const ch = command[i]!, next = command[i + 1];
    if (outerQuote !== null && ch === outerQuote) break;
    let nestedEnd = -2;
    if (ch === '$' && (next === '(' || next === '{')) nestedEnd = scanBalancedShellGroup(command, i + 2, next === '(' ? ')' : '}');
    else if (ch === '$' && next === "'") nestedEnd = scanShellQuotedSegment(command, i, 0);
    else if (((ch === '<' || ch === '>') && next === '(') || (i > start && ch === '(' && command[i - 1] === '=')) nestedEnd = scanBalancedShellGroup(command, ch === '(' ? i + 1 : i + 2, ')');
    if (nestedEnd !== -2) { if (nestedEnd === -1) return failUnclosed(); hasUnquotedChars = true; i = nestedEnd; continue; }
    if (isShellSeparator(ch)) break;
    if (ch === '"' || ch === "'" || ch === '`') {
      const openAtStart = i === start; quoteSegments += 1;
      const end = scanShellQuotedSegment(command, i, 0);
      if (end === -1) return failUnclosed();
      i = end;
      if (openAtStart && (i >= command.length || isShellSeparator(command[i]!))) singleQuotedSpan = ch === '"' || ch === "'";
      continue;
    }
    hasUnquotedChars = true;
    i += ch === '\\' && i + 1 < command.length ? 2 : 1;
  }
  return { end: i, unclosed: false, singleQuotedSpan: singleQuotedSpan && quoteSegments === 1 && !hasUnquotedChars };
}

function scanShellRedirectionEnd(text: string, start: number, outerQuote: ShellOuterQuote = null): number {
  if ((text[start] === '<' || text[start] === '>') && text[start + 1] === '(') return -1;
  SHELL_REDIR_OP.lastIndex = start;
  const op = SHELL_REDIR_OP.exec(text);
  if (op === null) return -1;
  const pos = skipHorizontal(text, start + op[0].length);
  if (pos >= text.length || isShellSeparator(text[pos]!) || (outerQuote !== null && text[pos] === outerQuote)) return pos;
  const target = scanShellWord(text, pos, outerQuote);
  return target.unclosed ? pos : target.end;
}

function decodeShellLiteralPrefix(word: string) {
  let decoded = '', quote: '' | '"' | "'" | "$'" = '', i = 0, stoppedEarly = false;
  const ends: number[] = [], quotes: Array<'' | '"' | "'"> = [];
  while (i < word.length) {
    const ch = word[i]!;
    if (quote === "'" || quote === "$'") {
      if (ch === "'") { quote = ''; i += 1; }
      else if (quote === "$'" && ch === '\\' && i + 1 < word.length) { decoded += word[i + 1]!; i += 2; ends.push(i); quotes.push("'"); }
      else { decoded += ch; i += 1; ends.push(i); quotes.push("'"); }
    } else if (quote === '"') {
      if (ch === '"') { quote = ''; i += 1; }
      else if ((ch === '$' && (word[i + 1] === '(' || word[i + 1] === '{')) || ch === '`') { stoppedEarly = true; break; }
      else if (ch === '\\' && i + 1 < word.length) { decoded += word[i + 1]!; i += 2; ends.push(i); quotes.push('"'); }
      else { decoded += ch; i += 1; ends.push(i); quotes.push('"'); }
    } else if (ch === "'" || ch === '"') { quote = ch; i += 1; }
    else if (ch === '$' && word[i + 1] === "'") { quote = "$'"; i += 2; }
    else if ((ch === '$' && (word[i + 1] === '(' || word[i + 1] === '{')) || ch === '`') { stoppedEarly = true; break; }
    else if (ch === '\\' && i + 1 < word.length) { decoded += word[i + 1]!; i += 2; ends.push(i); quotes.push(''); }
    else { decoded += ch; i += 1; ends.push(i); quotes.push(''); }
  }
  return { decoded, ends, quotes, stoppedEarly };
}

function matchCurlAuthWord(
  word: string,
): { readonly kind: 'next' } | { readonly kind: 'inline'; readonly prefixLen: number; readonly closeQuote: string } | null {
  const { decoded, ends, quotes, stoppedEarly } = decodeShellLiteralPrefix(word);
  const finishInline = (idx: number) => {
    let prefixLen = ends[idx]!, closeQuote: '' | '"' | "'" = quotes[idx]!;
    if (closeQuote !== '' && word[prefixLen] === closeQuote) { prefixLen += 1; closeQuote = ''; }
    return { kind: 'inline' as const, prefixLen, closeQuote };
  };
  for (const flag of CURL_LONG_AUTH_FLAGS) {
    if (!stoppedEarly && decoded === flag) return { kind: 'next' };
    if (decoded.startsWith(`${flag}=`)) return finishInline(flag.length);
  }
  if (!decoded.startsWith('-') || decoded.length < 2 || decoded[1] === '-') return null;
  let k = 1;
  while (k < decoded.length && CURL_NOARG_SHORT_FLAG.test(decoded[k]!)) k += 1;
  if (k >= decoded.length || (decoded[k] !== 'u' && decoded[k] !== 'U' && decoded[k] !== 'b')) return null;
  return !stoppedEarly && k + 1 === decoded.length ? { kind: 'next' } : finishInline(k);
}

function scanConcatOperand(text: string, start: number): { readonly end: number; readonly unclosed: boolean } | null {
  let pos = start;
  while (pos < text.length) {
    const ch = text[pos]!, next = text[pos + 1];
    if (ch === "'" || ch === '"' || ch === '`' || (ch === '$' && next === "'")) {
      const qEnd = scanShellQuotedSegment(text, pos, 0); if (qEnd === -1) return { end: text.length, unclosed: true }; pos = qEnd; continue;
    }
    if (ch === '(' || ch === '[' || (ch === '$' && (next === '(' || next === '{'))) {
      const gEnd = scanBalancedShellGroup(text, ch === '$' ? pos + 2 : pos + 1, ch === '(' ? ')' : ch === '[' ? ']' : next === '(' ? ')' : '}');
      if (gEnd === -1) return { end: text.length, unclosed: true };
      pos = gEnd; continue;
    }
    if ((ch === '/' && (next === '/' || next === '*')) || (ch === '.' && (pos + 1 >= text.length || !/[A-Za-z0-9_$]/u.test(next!)))) break;
    if (isShellSeparator(ch) || ch === ',' || ch === ']' || ch === '}' || ch === '+' || ch === '#') break;
    pos += ch === '\\' && pos + 1 < text.length ? 2 : 1;
  }
  return pos === start ? null : { end: pos, unclosed: false };
}

function scanConcatenatedValueEnd(text: string, valueStart: number, valueEnd: number, consumeEolSemi: boolean): { readonly end: number; readonly unclosed: boolean } {
  let end = valueEnd, segStart = valueStart;
  if (text[end] === '(' && end > valueStart) {
    const call = scanConcatOperand(text, end); if (call !== null) { end = call.end; if (call.unclosed) return { end: text.length, unclosed: true }; }
  }
  const tryAdjacent = (): boolean => {
    const seg = text.slice(segStart, end);
    if (seg.includes('\n') || HAS_SHELL_WORD_CONSTRUCT.test(seg) || !/^[rRbBuUfF]{0,2}['"]/u.test(seg) || !(seg.endsWith("'") || seg.endsWith('"'))) return false;
    let adj = end, count = 0;
    while (adj < text.length) {
      const ws = skipHorizontal(text, adj), pfx = ws > adj ? /^[rRbBuUfF]{0,2}(?=['"])/u.exec(text.slice(ws)) : null;
      if (pfx === null) break;
      let qEnd = ws + pfx[0].length;
      do { const nextEnd = scanShellQuotedSegment(text, qEnd, 0); if (nextEnd === -1) { end = text.length; return true; } qEnd = nextEnd; }
      while (qEnd < text.length && (text[qEnd] === "'" || text[qEnd] === '"'));
      if (qEnd < text.length && !/[ \t\r\n;,)\]}#+]/u.test(text[qEnd]!) && lineContStep(text, qEnd) === 0 && !(text[qEnd] === '.' && (qEnd + 1 >= text.length || /[ \t\r\n]/u.test(text[qEnd + 1]!)))) break;
      adj = qEnd; count += 1;
    }
    if (count > 0 && /^[ \t]*(?:$|[\r\n;,)\]}#+]|\/\/|\/\*|[.!?](?:$|[ \t\r\n]))/u.test(text.slice(adj))) end = adj;
    return false;
  };
  if (tryAdjacent()) return { end: text.length, unclosed: true };
  for (;;) {
    let opPos = end;
    if (!(opPos === valueEnd && opPos - valueStart >= 2 && text[opPos - 1] === '+' && /['"`]/u.test(text[opPos - 2]!))) {
      opPos = skipHorizontal(text, opPos);
      if (text[opPos] === '\r' || text[opPos] === '\n') opPos = skipHorizontal(text, opPos + (text[opPos] === '\r' && text[opPos + 1] === '\n' ? 2 : 1));
      if (text[opPos] !== '+' || text[opPos + 1] === '+' || text[opPos + 1] === '=') break;
      opPos += 1;
    }
    const opStart = skipHorizontal(text, opPos, true), operand = scanConcatOperand(text, opStart);
    if (operand === null) break;
    segStart = opStart; end = operand.end;
    if (operand.unclosed || tryAdjacent()) return { end: text.length, unclosed: true };
  }
  if (consumeEolSemi && end > valueEnd) { const semi = /^[ \t]*;(?=[ \t]*(?:\r?\n|$))/u.exec(text.slice(end)); if (semi !== null) end += semi[0].length; }
  return { end, unclosed: false };
}

/**
 * Redact secrets inside one extracted verification command while honoring shell word and closing-quote
 * boundaries (so `API_TOKEN="dummy" bun run check:type` becomes `API_TOKEN=[REDACTED] bun run check:type`).
 */
export function redactDispatchVerificationCommand(command: string): string {
  if (command === '') return '';
  const prefix = makeMaskSentinelPrefix(command), replacements: string[] = [];
  let out = '', i = 0, inCurl = false, expectCurlValue = false;

  while (i < command.length) {
    const ch = command[i]!;
    if (inCurl) {
      const redirEnd = scanShellRedirectionEnd(command, i);
      if (redirEnd !== -1) { out += command.slice(i, redirEnd); i = redirEnd; continue; }
    }
    if (isShellSeparator(ch) && !((ch === '<' || ch === '>') && command[i + 1] === '(')) {
      if (ch !== ' ' && ch !== '\t') { inCurl = false; expectCurlValue = false; }
      out += ch; i += 1; continue;
    }
    const cont = lineContStep(command, i);
    if (cont > 0) { out += command.slice(i, i + cont); i += cont; continue; }
    if (ch === '#') {
      const nl = command.indexOf('\n', i + 1), commentEnd = nl === -1 ? command.length : nl;
      out += command.slice(i, commentEnd); i = commentEnd; inCurl = false; expectCurlValue = false; continue;
    }
    const wordStart = i, scanned = scanShellWord(command, wordStart), word = command.slice(wordStart, scanned.end);

    if (expectCurlValue) {
      expectCurlValue = false; i = scanned.end;
      out += !scanned.unclosed && (word === '' || ABSENT_ASSIGNMENT_VALUE.test(word)) ? word : pushMask(prefix, replacements, '[REDACTED]');
      continue;
    }
    if (inCurl) {
      if (word === '--') { inCurl = false; i = scanned.end; out += word; continue; }
      const auth = matchCurlAuthWord(word);
      if (auth?.kind === 'next') { expectCurlValue = true; i = scanned.end; out += word; continue; }
      if (auth?.kind === 'inline') {
        i = scanned.end;
        const val = word.slice(auth.prefixLen, word.length - auth.closeQuote.length);
        out += !scanned.unclosed && (val === '' || ABSENT_ASSIGNMENT_VALUE.test(val))
          ? word : pushMask(prefix, replacements, `${word.slice(0, auth.prefixLen)}[REDACTED]${auth.closeQuote}`);
        continue;
      }
    }
    const assignMatch = SHELL_SECRET_ASSIGN_WORD.exec(word);
    if (assignMatch !== null && isSecretFieldName(assignMatch[2]!)) {
      const val = assignMatch[3]!;
      const concat = scanned.unclosed
        ? { end: scanned.end, unclosed: true }
        : scanConcatenatedValueEnd(command, wordStart + assignMatch[1]!.length, scanned.end, true);
      i = concat.end;
      const replacement = !concat.unclosed && concat.end === scanned.end && (val === '' || ABSENT_ASSIGNMENT_VALUE.test(val))
        ? word : `${assignMatch[1]}[REDACTED]`;
      out += pushMask(prefix, replacements, replacement);
      continue;
    }
    if (scanned.unclosed) {
      let plainEnd = wordStart + 1;
      while (plainEnd < command.length && !isShellSeparator(command[plainEnd]!)) plainEnd += 1;
      out += command.slice(wordStart, plainEnd); i = plainEnd; continue;
    }
    i = scanned.end;
    const decodedCmd = decodeShellLiteralPrefix(word);
    if (!decodedCmd.stoppedEarly && /(?:^|\/)curl$/iu.test(decodedCmd.decoded)) inCurl = true;
    if (scanned.singleQuotedSpan && word.length >= 2) {
      const inner = word.slice(1, -1), redactedInner = redactDispatchInputTextInternal(inner, false);
      if (redactedInner !== inner) { out += pushMask(prefix, replacements, `${word[0]!}${redactedInner}${word[0]!}`); continue; }
    }
    out += word;
  }
  const afterNested = redactBareCurlSubstitutions(redactBareShellSubstAssignments(out, prefix, replacements), prefix, replacements);
  return restoreMaskSentinels(redactReviewInputText(afterNested), prefix, replacements);
}

export interface DispatchIssueCommentV1 extends BoardCommentV1 { readonly author_login?: string | null; }
export type DispatchIssueDocumentV1 =
  | {
    readonly status: 'observed'; readonly issue: number; readonly title: string; readonly body: string;
    readonly labels?: readonly string[];
    readonly comments?: { readonly truncated: boolean; readonly comments: readonly DispatchIssueCommentV1[] } | null;
  }
  | { readonly status: 'unavailable'; readonly issue: number; readonly title?: string; readonly reason: string };
export interface DispatchClaimUrlV1 { readonly issue: number; readonly url: string; }
export interface DispatchAdrSourceV1 { readonly path: string; readonly content: string; }
export interface DispatchInputDocumentV1 {
  readonly parent?: number; readonly lead_issue: number; readonly bundle_issues: readonly number[];
  readonly route_class: RoutingClass; readonly tier: BoardTier | null; readonly branch: string;
  readonly claim_urls: readonly DispatchClaimUrlV1[]; readonly coordinator?: string | null;
  readonly plan: PlanBlockV3; readonly plan_comment_url?: string | null;
  readonly parent_comments?: BoardCommentPageV1 | null;
  readonly issues: readonly DispatchIssueDocumentV1[]; readonly adr_paths: readonly string[];
}

/** Highest tier across a unit's members (`high` > `medium` > `low`), or null when unlabeled. */
export const resolveUnitTier = (tiers: readonly (BoardTier | null | undefined)[]): BoardTier | null =>
  tiers.includes('high') ? 'high' : tiers.includes('medium') ? 'medium' : tiers.includes('low') ? 'low' : null;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Extract validated `appliesTo` architecture node IDs from an `archcontext.adr/v1` YAML frontmatter block. */
export function extractAdrAppliesTo(content: string): readonly string[] {
  const lines = content.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n').split('\n');
  if (lines.length === 0 || !/^--- *$/u.test(lines[0]!)) return [];
  const closeIndex = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.) *$/u.test(line));
  if (closeIndex < 0) return [];
  let parsed: unknown;
  try { parsed = Bun.YAML.parse(lines.slice(1, closeIndex).join('\n')); } catch { return []; }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.appliesTo)) return [];
  return Object.freeze([...new Set(
    parsed.appliesTo.filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && !/[\r\n]/u.test(item)).map(item => item.trim()),
  )]);
}

function moduleMatchesAppliesTo(rawModule: string, appliesTo: readonly string[]): boolean {
  const normalized = rawModule.trim().replace(/^module:/u, '').toLowerCase();
  if (normalized === '') return false;
  const targets = appliesTo.map(entry => entry.toLowerCase());
  if (targets.includes(normalized)) return true;
  if (!normalized.startsWith('capability.') && normalized.includes('/')) {
    const [domain, capability, ...rest] = normalized.split('/');
    if (rest.length === 0 && domain !== '' && capability !== '' && targets.includes(`capability.${domain}.${capability}`)) return true;
  }
  return !normalized.includes('.') && !normalized.includes('/') && targets.some(t => t === normalized || t.endsWith(`.${normalized}`));
}

/** Return sorted `docs/adr/ADR-*.md` paths whose frontmatter `appliesTo` matches any declared `module:` label. */
export function matchModuleAdrPaths(adrs: readonly DispatchAdrSourceV1[], modules: readonly string[]): readonly string[] {
  if (modules.length === 0 || adrs.length === 0) return [];
  const matched = new Set<string>();
  for (const adr of adrs) {
    const appliesTo = extractAdrAppliesTo(adr.content);
    if (appliesTo.length > 0 && modules.some(label => moduleMatchesAppliesTo(label, appliesTo))) matched.add(adr.path);
  }
  return Object.freeze([...matched].sort((l, r) => (l < r ? -1 : l > r ? 1 : 0)));
}

const VERIFY_LABEL_PREFIX = /^\s*(?:test|verify|verification|验证|测试)\s*[:：]\s*/iu;
const VERIFY_BARE_LABEL = /^\s*(?:test|verify|verification|验证|测试)\s*$/iu;
type PhrasingSegment = { readonly kind: 'text' | 'code'; readonly value: string };

function plainTextOf(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'html') return node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  return 'children' in node ? node.children.map(plainTextOf).join('') : '';
}

function paragraphLines(paragraph: Paragraph, source: string): readonly (readonly PhrasingSegment[])[] {
  const lines: PhrasingSegment[][] = [[]];
  const pushText = (raw: string): void => {
    const parts = raw.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i] !== '') lines[lines.length - 1]!.push({ kind: 'text', value: parts[i]! });
    }
  };
  const visit = (node: Nodes): void => {
    if (node.type === 'html') { const visible = node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, ''); if (visible !== '') pushText(visible); return; }
    if (node.type === 'text') { pushText(node.value); return; }
    if (node.type === 'break') { lines.push([]); return; }
    if (node.type === 'inlineCode') { lines[lines.length - 1]!.push({ kind: 'code', value: node.value }); return; }
    if (node.type === 'emphasis' || node.type === 'strong') {
      const atLineStart = lines[lines.length - 1]!.every(seg => seg.kind === 'text' && seg.value.trim() === '');
      const plain = atLineStart ? plainTextOf(node) : '';
      const formatsLabel = atLineStart && (VERIFY_LABEL_PREFIX.test(plain) || VERIFY_BARE_LABEL.test(plain));
      const delimLen = node.type === 'strong' ? 2 : 1;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (!formatsLabel && start !== undefined && end !== undefined && end - start >= delimLen * 2) {
        pushText(source.slice(start, start + delimLen));
        for (const child of node.children) visit(child);
        pushText(source.slice(end - delimLen, end));
        return;
      }
    }
    if ('children' in node) for (const child of node.children) visit(child);
  };
  for (const child of paragraph.children) visit(child);
  return lines;
}

function parseVerificationLine(
  rawSegments: readonly PhrasingSegment[],
): { readonly kind: 'bare-label' } | { readonly kind: 'commands'; readonly commands: readonly string[] } | null {
  const segments: PhrasingSegment[] = [];
  for (const seg of rawSegments) {
    const prev = segments[segments.length - 1];
    if (seg.kind === 'text' && prev?.kind === 'text') segments[segments.length - 1] = { kind: 'text', value: prev.value + seg.value };
    else segments.push(seg);
  }
  const first = segments[0];
  if (first?.kind !== 'text') return null;
  const labelMatch = VERIFY_LABEL_PREFIX.exec(first.value);
  if (labelMatch === null) return null;
  const remainder = first.value.slice(labelMatch[0].length);
  const rest: PhrasingSegment[] = [...(remainder === '' ? [] : [{ kind: 'text' as const, value: remainder }]), ...segments.slice(1)];
  if (!rest.some(seg => seg.kind === 'code' || seg.value.trim() !== '')) return { kind: 'bare-label' };
  const codeSegments = rest.filter(seg => seg.kind === 'code');
  if (codeSegments.length > 0 && rest.every(seg => seg.kind === 'code' || /^[\s;；]*$/u.test(seg.value))) {
    const commands = codeSegments.map(seg => seg.value.trim()).filter(Boolean);
    return commands.length === 0 ? { kind: 'bare-label' } : { kind: 'commands', commands };
  }
  const joined = rest.map(seg => seg.value).join('').trim();
  return joined === '' ? { kind: 'bare-label' } : { kind: 'commands', commands: [joined] };
}

/** Extract visible `Test:` / `Verify:` commands (inline or immediately following code blocks), ignoring code fences and HTML comments. */
export function extractIssueVerificationCommands(body: string): readonly string[] {
  const normalized = body.replace(/\r\n/gu, '\n');
  if (normalized.trim() === '') return [];
  const tree = fromMarkdown(normalized);
  const commands: string[] = [];
  const seen = new Set<string>();
  const addCommand = (raw: string): void => {
    const command = raw.trim();
    if (command !== '' && !seen.has(command)) { seen.add(command); commands.push(command); }
  };
  const walkBlocks = (blocks: readonly Nodes[]): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const node = blocks[i]!;
      if (node.type === 'paragraph') {
        let trailingBareLabel = false;
        for (const line of paragraphLines(node, normalized)) {
          if (line.every(seg => seg.kind === 'text' && seg.value.trim() === '')) continue;
          const parsed = parseVerificationLine(line);
          trailingBareLabel = false;
          if (parsed?.kind === 'bare-label') trailingBareLabel = true;
          else if (parsed?.kind === 'commands') for (const cmd of parsed.commands) addCommand(cmd);
        }
        if (trailingBareLabel && blocks[i + 1]?.type === 'code') {
          addCommand((blocks[i + 1] as Extract<Nodes, { type: 'code' }>).value.replace(/\r\n/gu, '\n'));
          i += 1;
        }
      } else if (node.type === 'list') {
        for (const item of node.children) walkBlocks(item.children);
      }
    }
  };
  walkBlocks(tree.children);
  return Object.freeze(commands);
}

const isBotComment = (comment: DispatchIssueCommentV1): boolean =>
  comment.performed_via_github_app != null || (typeof comment.author_login === 'string' && comment.author_login.toLowerCase().endsWith('[bot]'));

const ISSUE_REF_LIST = /^#[1-9][0-9]*(?:,\s*#[1-9][0-9]*)*$/u;

function parseScopeChangeComment(comment: BoardCommentV1): { readonly affects: readonly number[] } | null {
  if (comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim() !== SCOPE_CHANGE_HEADER) return null;
  const rawRe = field(comment.body, 'Re');
  const changed = field(comment.body, 'Changed');
  const why = field(comment.body, 'Why');
  const rawAffects = field(comment.body, 'Affects');
  if (!rawRe || !changed || !why || !rawAffects) return null;
  if (rawRe !== 'coordinator decision' && commentId(rawRe) === null) return null;
  if (!ISSUE_REF_LIST.test(rawAffects)) return null;
  const affects = rawAffects.split(/,\s*/u).map(entry => Number(entry.slice(1)));
  return affects.some(n => !Number.isSafeInteger(n) || n <= 0) || new Set(affects).size !== affects.length
    ? null
    : { affects: Object.freeze(affects) };
}

const hasAdvisorSeatTrace = (body: string): boolean =>
  body.replace(/\r\n/gu, '\n').split('\n').some(line => /^Seat:\s+advisor(?:\s+\S+)?\s*$/iu.test(line.trim()));

type RelevantCommentKind = 'scope change' | 'decision' | 'advisor proposal' | 'boundary question' | 'comment';
interface ClassifiedCommentEntry { readonly kind: RelevantCommentKind; readonly authority_note: string | null; readonly comment: BoardCommentV1; }

function classifyAuthorityProtocolComment(comment: BoardCommentV1, bundleSet: ReadonlySet<number>): ClassifiedCommentEntry | null {
  const firstLine = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  const isDecision = firstLine === DECISION_HEADER;
  if (!isDecision && firstLine !== SCOPE_CHANGE_HEADER) return null;
  const issues = isDecision ? parseDecisionComment(comment)?.applies_to : parseScopeChangeComment(comment)?.affects;
  if (issues === undefined || !issues.some(issue => bundleSet.has(issue))) return null;
  return {
    kind: hasAdvisorSeatTrace(comment.body) ? 'advisor proposal' : (isDecision ? 'decision' : 'scope change'),
    authority_note: 'coordinator authority unverified',
    comment,
  };
}

function classifyRelevantIssueComment(comment: DispatchIssueCommentV1, bundleSet: ReadonlySet<number>): ClassifiedCommentEntry | null {
  if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) return null;
  const trimmed = comment.body.replace(/\r\n/gu, '\n').trim();
  if (trimmed === '') return null;
  const firstLine = trimmed.split('\n', 1)[0]!.trim();
  if (firstLine === DECISION_HEADER || firstLine === SCOPE_CHANGE_HEADER) return classifyAuthorityProtocolComment(comment, bundleSet);
  if (firstLine === BOUNDARY_QUESTION_HEADER) return { kind: 'boundary question', authority_note: null, comment };
  return firstLine.startsWith('repo-harness ') ? null : { kind: 'comment', authority_note: null, comment };
}

function relevantParentComments(parentComments: BoardCommentPageV1 | null | undefined, bundleSet: ReadonlySet<number>): readonly ClassifiedCommentEntry[] {
  if (parentComments == null) return [];
  return parentComments.comments.flatMap((comment) => {
    if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) return [];
    const classified = classifyAuthorityProtocolComment(comment, bundleSet);
    return classified === null ? [] : [classified];
  });
}

const formatPlanUnit = (unit: readonly number[]): string => (unit.length === 1 ? `#${unit[0]}` : `[${unit.map(n => `#${n}`).join(', ')}]`);

const maxBacktickRun = (value: string, min = 0): number => {
  let max = min;
  for (const match of value.matchAll(/`+/gu)) if (match[0].length > max) max = match[0].length;
  return max;
};

function formatInlineCodeSpan(code: string): string {
  const ticks = '`'.repeat(maxBacktickRun(code) + 1);
  const pad = code.startsWith('`') || code.endsWith('`') || (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '');
  return pad ? `${ticks} ${code} ${ticks}` : `${ticks}${code}${ticks}`;
}

function renderVerificationEntry(issue: number, rawCommand: string): readonly string[] {
  const sanitized = redactDispatchVerificationCommand(rawCommand).replace(/\r\n/gu, '\n').trim();
  if (sanitized === '') return [];
  if (!sanitized.includes('\n')) return [`- #${issue}: ${formatInlineCodeSpan(sanitized)}`];
  const fence = '`'.repeat(maxBacktickRun(sanitized, 2) + 1);
  return [`- #${issue}:`, `  ${fence}sh`, ...sanitized.split('\n').map(line => (line === '' ? '' : `  ${line}`)), `  ${fence}`];
}

function renderCommentEntry(entry: ClassifiedCommentEntry): readonly string[] {
  const safeUrl = redactDispatchInputText(entry.comment.url).replace(/\r\n/gu, '\n').trim();
  const safeBody = redactDispatchInputText(entry.comment.body).replace(/\r\n/gu, '\n').trim();
  const suffix = entry.authority_note === null ? '' : ` [${entry.authority_note}]`;
  return [`- [${entry.kind}]${suffix} ${entry.comment.created_at} (${safeUrl})`, ...safeBody.split('\n').map(line => (line === '' ? '' : `  ${line}`))];
}

/**
 * Render a deterministic, secret-redacted `.repo-harness/dispatch-input/<leadIssue>.md` bundle prefixed with
 * `<!-- repo-harness-dispatch-input:v1 issue=<leadIssue> sha256=<sha256> -->`. Each source field is redacted
 * individually before Markdown assembly so redaction inside one field cannot truncate subsequent sections.
 */
export function renderDispatchInputDocument(input: DispatchInputDocumentV1): string {
  const clean = (value: string): string => redactDispatchInputText(value).replace(/\r\n/gu, '\n');
  const bundleIssues = input.bundle_issues.length > 0 ? input.bundle_issues : [input.lead_issue];
  const bundleSet = new Set(bundleIssues);
  const titleLabel = bundleIssues.length === 1 ? `Issue #${input.lead_issue}` : `Bundle ${bundleIssues.map(n => `#${n}`).join(', ')}`;
  const executionModeLabel = input.route_class === 'important_deep' || input.route_class === 'simple_deep' ? 'deep (Tier S)' : 'fast (bounded)';
  const claimsByIssue = new Map(input.claim_urls.map(entry => [entry.issue, entry.url] as const));
  const orderedClaims: DispatchClaimUrlV1[] = [
    ...bundleIssues.flatMap(issue => (claimsByIssue.has(issue) ? [{ issue, url: claimsByIssue.get(issue)! }] : [])),
    ...input.claim_urls.filter(entry => !bundleSet.has(entry.issue)),
  ];
  const orderUnits = planOrderUnits(input.plan);
  const unitPosition = orderUnits.findIndex(unit => unit.includes(input.lead_issue) || unit.some(issue => bundleSet.has(issue)));
  const formattedOrder = orderUnits.map((unit, idx) => (idx === unitPosition ? `**${formatPlanUnit(unit)}**` : formatPlanUnit(unit)));
  const issueByNumber = new Map(input.issues.map(entry => [entry.issue, entry] as const));
  const verificationLines = bundleIssues.flatMap((n) => {
    const read = issueByNumber.get(n);
    return read?.status === 'observed' ? extractIssueVerificationCommands(read.body).flatMap(cmd => renderVerificationEntry(n, cmd)) : [];
  });
  const adrPaths = [...new Set(input.adr_paths)].sort((l, r) => (l < r ? -1 : l > r ? 1 : 0)).map(clean);
  const parentNotes = relevantParentComments(input.parent_comments, bundleSet);

  const sections: string[] = [
    `# Dispatch Input: ${titleLabel}`, '', '## Unit Metadata', '',
    `- Lead issue: #${input.lead_issue}`,
    `- Bundle issues: ${bundleIssues.map(n => `#${n}`).join(', ')}`,
    ...(input.parent === undefined ? [] : [`- Parent: #${input.parent}`]),
    `- Route class: ${input.route_class}`,
    `- Execution mode: ${executionModeLabel}`,
    `- Tier: ${input.tier ?? 'unknown'}`,
    `- Branch: ${clean(input.branch)}`,
    ...(input.coordinator == null ? [] : [`- Coordinator: ${clean(input.coordinator)}`]),
    '- Claim URLs:',
    ...(orderedClaims.length === 0 ? ['  - (none)'] : orderedClaims.map(claim => `  - #${claim.issue}: ${clean(claim.url)}`)),
    '', '## Parent Plan Slice', '',
    ...(input.plan_comment_url == null ? [] : [`- Plan comment: ${clean(input.plan_comment_url)}`]),
    `- Merge order position: ${unitPosition === -1 ? 'unlisted' : `${unitPosition + 1} of ${orderUnits.length}`}`,
    `- Merge order: ${formattedOrder.length === 0 ? '(empty)' : formattedOrder.join(', ')}`,
    ...(input.plan.holds.length === 0
      ? ['- Active holds: none']
      : ['- Active holds:', ...input.plan.holds.map(hold => `  - #${hold.issue}: ${clean(hold.reason)}`)]),
    ...(input.parent_comments?.truncated === true
      ? [`- Parent comments: unavailable: older parent comments truncated${input.parent === undefined ? '' : `; run \`gh issue view ${input.parent} --comments\` for full history`}`]
      : []),
    ...(parentNotes.length === 0 ? [] : ['', '### Relevant Parent Decisions and Scope Changes', '', ...parentNotes.flatMap(renderCommentEntry)]),
    '', '## Matching ADRs', '', ...(adrPaths.length === 0 ? ['None.'] : adrPaths.map(path => `- ${formatInlineCodeSpan(path)}`)),
    '', '## Verification Commands', '', ...(verificationLines.length === 0 ? ['None declared in issue body.'] : verificationLines),
    '', '## Bundle Issues',
  ];

  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read === undefined) { sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue document not available'); continue; }
    const safeTitle = read.title ? clean(read.title) : '';
    const heading = `### Issue #${issueNumber}${safeTitle ? `: ${safeTitle}` : ''}`;
    if (read.status === 'unavailable') { sections.push('', heading, '', `unavailable: ${clean(read.reason)}`); continue; }
    const safeBody = clean(read.body).trim();
    sections.push('', heading, '', '#### Body', '', safeBody === '' ? '(empty issue body)' : safeBody, '', '#### Relevant Comments', '');
    if (read.comments == null) { sections.push('unavailable: issue comments not available'); continue; }
    if (read.comments.truncated) sections.push(`unavailable: older comments truncated; run \`gh issue view ${issueNumber} --comments\` for full history`);
    const relevant = read.comments.comments.map(c => classifyRelevantIssueComment(c, bundleSet)).filter((e): e is ClassifiedCommentEntry => e !== null);
    if (relevant.length === 0) sections.push('None.');
    else for (const entry of relevant) sections.push(...renderCommentEntry(entry));
  }

  sections.push('');
  return withDispatchInputOwnershipMarker(input.lead_issue, sections.join('\n'));
}
