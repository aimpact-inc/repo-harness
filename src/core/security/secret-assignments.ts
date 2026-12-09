import {
  ABSENT_ASSIGNMENT_VALUE,
  SECRET_ASSIGNMENT_CORE,
  SECRET_ASSIGNMENT_EXTENDED_CORE,
  SECRET_ASSIGNMENT_HEADER,
} from './secret-tokens';
import {
  endsWithUnescapedBackslash,
  headerIndentWidth,
  isDigestBoundaryLine,
  lineEndAt,
  lineIndentWidth,
  lineStartAt,
  nextLineStartAt,
  type RedactionSpan,
} from './secret-text-utils';

const YAML_NODE_ANCHOR = '&[^\\s,\\[\\]{}]+';
const YAML_NODE_TAG = '!(?:<[^>\\s]+>|![^\\s,\\[\\]{}]+|[^\\s,\\[\\]{}<>]+)?';
const YAML_NODE_PROPERTIES = `(?:${YAML_NODE_ANCHOR}(?:[ \\t]+${YAML_NODE_TAG})?|${YAML_NODE_TAG}(?:[ \\t]+${YAML_NODE_ANCHOR})?)`;
const YAML_BLOCK_SCALAR_HEADER = new RegExp(`^(?:${YAML_NODE_PROPERTIES}[ \\t]+)?[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_ONLY_LINE = new RegExp(`^${YAML_NODE_PROPERTIES}(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_QUOTED_PREFIX = new RegExp(`^${YAML_NODE_PROPERTIES}[ \\t]+(?=["'\`])`);
const SIBLING_KEY_LINE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_-]*:[ \t]+|[A-Z_][A-Z0-9_]*=)/;

export interface RedactSecretAssignmentsOptions {
  readonly caseInsensitiveKeys?: boolean;
  readonly allowQuotedKeys?: boolean;
  /** Treat whitespace-preceded `#` as prose value text and scan multiline quoted, YAML block scalar, and next-line values. */
  readonly notificationProse?: boolean;
}

const ASSIGNMENT_HEADER_CACHE = new Map<string, RegExp>();

function buildAssignmentHeaderRegex(options: RedactSecretAssignmentsOptions): RegExp {
  const caseInsensitive = options.caseInsensitiveKeys === true;
  const allowQuoted = options.allowQuotedKeys === true;
  if (!caseInsensitive && !allowQuoted) {
    return new RegExp(SECRET_ASSIGNMENT_HEADER.source, 'g');
  }
  const cacheKey = `${caseInsensitive ? 'i' : 'c'}:${allowQuoted ? 'q' : 'b'}`;
  const cached = ASSIGNMENT_HEADER_CACHE.get(cacheKey);
  if (cached !== undefined) {
    return new RegExp(cached.source, cached.flags);
  }
  const core = caseInsensitive ? SECRET_ASSIGNMENT_EXTENDED_CORE : SECRET_ASSIGNMENT_CORE;
  const keyClass = caseInsensitive ? '[A-Za-z0-9_-]' : '[A-Z0-9_]';
  const matchedBare = `(?=${keyClass}*${core})${keyClass}+`;
  const bare = caseInsensitive ? `(?:${matchedBare}|_AUTH)` : matchedBare;
  // Negative lookbehind prevents rescanning inside long runs of key characters (such as `'-'.repeat(65536)`,
  // `'a'.repeat(65536)`, or `'_'.repeat(65536)`) while allowing bare keys right after punctuation/backticks
  // (for example `.npmrc` `//registry.npmjs.org/:_authToken=...` or inline `` `_authToken=...` ``).
  const keyBoundary = caseInsensitive ? '(?<![A-Za-z0-9_-])' : '(?<!\\w)';
  const labelTarget = caseInsensitive
    ? `(?:${bare}|(?:API|ACCESS|SECRET|AUTH|PRIVATE)[ \\t]+KEY|PASS[ \\t]+PHRASE|(?:DATABASE|POSTGRES|REDIS)[ \\t]+URL|MONGODB[ \\t]+URI)`
    : bare;
  const bareAssign = `${keyBoundary}${allowQuoted ? labelTarget : bare}\\s*[:=]`;
  let compiled: RegExp;
  if (!allowQuoted) {
    compiled = new RegExp(`${bareAssign}[ \\t]*`, caseInsensitive ? 'gi' : 'g');
  } else {
    const labelPrefix = '(?:[A-Za-z0-9_-]+[ \\t]+){0,3}';
    // Avoid re-entering wrapper runs (`~~~...`, `***...`, `"""...`, `` ```... ``) at every character.
    const wrapperBoundary = `${keyBoundary}(?<![*~_\`"'])`;
    const emphasisAfterColon = `${wrapperBoundary}[*~_]{1,6}${labelPrefix}${labelTarget}[:=][*~_]{1,6}(?=[ \\t\\r\\n"'\`]|$)`;
    const backtickAfterColon = `${wrapperBoundary}[*~_]{0,4}\`${labelPrefix}${labelTarget}[:=]\`[*~_]{0,4}(?=[ \\t\\r\\n"'\`]|$)`;
    const wrappedBeforeColon = `${wrapperBoundary}[*\`~_"']{1,8}${labelPrefix}${labelTarget}[*\`~_"']{0,8}\\s*[:=]`;
    compiled = new RegExp(`(?:${emphasisAfterColon}|${backtickAfterColon}|${wrappedBeforeColon}|${bareAssign})[ \\t]*`, caseInsensitive ? 'gi' : 'g');
  }
  ASSIGNMENT_HEADER_CACHE.set(cacheKey, compiled);
  return new RegExp(compiled.source, compiled.flags);
}

function scanUnquotedAssignmentEnd(text: string, start: number, lineEnd: number, notificationProse = false): number {
  let limit = lineEnd;
  if (!notificationProse) {
    let prevUnescapedSpace = false;
    let quote: '"' | "'" | '`' | null = null;
    for (let i = start; i < lineEnd; i += 1) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < lineEnd) {
        i += 1;
        prevUnescapedSpace = false;
        continue;
      }
      if (quote !== null) {
        if (ch === quote) quote = null;
        prevUnescapedSpace = false;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        prevUnescapedSpace = false;
        continue;
      }
      if (ch === '#' && prevUnescapedSpace) {
        limit = i;
        break;
      }
      prevUnescapedSpace = ch === ' ' || ch === '\t';
    }
  } else {
    let curStart = start;
    let curLineEnd = lineEnd;
    while (curLineEnd < text.length && endsWithUnescapedBackslash(text, curStart, curLineEnd)) {
      const nextStart = nextLineStartAt(text, curLineEnd);
      const nextEnd = lineEndAt(text, nextStart);
      if (isDigestBoundaryLine(text, nextStart, nextEnd)) break;
      curStart = nextStart;
      curLineEnd = nextEnd;
      limit = curLineEnd;
    }
  }
  while (limit > start && (text[limit - 1] === ' ' || text[limit - 1] === '\t')) {
    let backslashes = 0;
    for (let j = limit - 2; j >= start && text[j] === '\\'; j -= 1) backslashes += 1;
    if (backslashes % 2 === 1) break;
    limit -= 1;
  }
  return limit;
}

/**
 * True only when a closed quoted assignment value terminates at a structural boundary
 * (end of line, `;`, a contiguous run of `, ) ] }` followed by end of line / horizontal whitespace / `;`,
 * or in non-prose mode a whitespace-preceded `#` comment). Any other trailing token, shell suffix, or
 * expression on the same line fails closed and extends through `scanUnquotedAssignmentEnd`.
 */
function isQuotedValueBoundary(text: string, afterQuote: number, lineEnd: number, notificationProse = false): boolean {
  let next = afterQuote;
  while (next < lineEnd && (text[next] === ' ' || text[next] === '\t')) next += 1;
  if (next >= lineEnd) return true;
  const ch = text[next]!;
  if (ch === ';') return true;
  if (ch === ',' || ch === ')' || ch === ']' || ch === '}') {
    let k = next + 1;
    while (k < lineEnd && (text[k] === ',' || text[k] === ')' || text[k] === ']' || text[k] === '}')) k += 1;
    return k >= lineEnd || text[k] === ' ' || text[k] === '\t' || text[k] === ';';
  }
  return !notificationProse && ch === '#' && next > afterQuote;
}

function scanYamlBlockScalarEnd(
  text: string,
  headerLineStart: number,
  headerLineEnd: number,
  notificationProse: boolean,
): number {
  const headerIndent = headerIndentWidth(text, headerLineStart, headerLineEnd, notificationProse);
  let pos = nextLineStartAt(text, headerLineEnd);
  let lastContentEnd = headerLineEnd;
  while (pos < text.length) {
    const end = lineEndAt(text, pos);
    if (notificationProse && isDigestBoundaryLine(text, pos, end)) break;
    const indent = lineIndentWidth(text, pos, end);
    if (pos + indent === end) {
      pos = nextLineStartAt(text, end);
      continue;
    }
    if (indent <= headerIndent) break;
    lastContentEnd = end;
    pos = nextLineStartAt(text, end);
  }
  return lastContentEnd;
}

interface QuoteScanState {
  unclosedDoubleFrom: number;
  unclosedSingleFrom: number;
  unclosedBacktickFrom: number;
}

function getUnclosedQuoteFrom(state: QuoteScanState, quote: '"' | "'" | '`'): number {
  if (quote === '"') return state.unclosedDoubleFrom;
  if (quote === "'") return state.unclosedSingleFrom;
  return state.unclosedBacktickFrom;
}

function setUnclosedQuoteFrom(state: QuoteScanState, quote: '"' | "'" | '`', pos: number): void {
  if (quote === '"') state.unclosedDoubleFrom = Math.min(state.unclosedDoubleFrom, pos);
  else if (quote === "'") state.unclosedSingleFrom = Math.min(state.unclosedSingleFrom, pos);
  else state.unclosedBacktickFrom = Math.min(state.unclosedBacktickFrom, pos);
}

function scanNextLineContinuation(
  text: string,
  start: number,
  headerLineStart: number,
  lineEnd: number,
  quoteState?: QuoteScanState,
): { readonly start: number; readonly end: number; readonly value: string } {
  if (lineEnd >= text.length) return { start, end: start, value: '' };
  const nextStart = nextLineStartAt(text, lineEnd);
  if (nextStart >= text.length) return { start, end: start, value: '' };
  const nextEnd = lineEndAt(text, nextStart);
  if (isDigestBoundaryLine(text, nextStart, nextEnd)) return { start, end: start, value: '' };
  const headerIndent = headerIndentWidth(text, headerLineStart, lineEnd, true);
  const nextIndent = lineIndentWidth(text, nextStart, nextEnd);
  const nextContentStart = nextStart + nextIndent;
  if (nextContentStart >= nextEnd) return { start, end: start, value: '' };
  const nextTrimmed = text.slice(nextContentStart, nextEnd);
  if (nextIndent <= headerIndent && SIBLING_KEY_LINE_PATTERN.test(nextTrimmed)) {
    return { start, end: start, value: '' };
  }
  const firstLine = scanAssignmentValue(text, nextContentStart, nextStart, nextEnd, true, quoteState);
  const firstChar = text[firstLine.start];
  const closedQuoteOnNextLine = (firstChar === '"' || firstChar === "'" || firstChar === '`')
    && firstLine.value.length >= 2
    && firstLine.value[firstLine.value.length - 1] === firstChar;
  if (
    firstLine.end > nextEnd
    || closedQuoteOnNextLine
    || ABSENT_ASSIGNMENT_VALUE.test(firstLine.value)
    || nextIndent <= headerIndent
  ) {
    return firstLine;
  }
  let end = firstLine.end;
  let pos = nextLineStartAt(text, nextEnd);
  while (pos < text.length) {
    const curEnd = lineEndAt(text, pos);
    if (isDigestBoundaryLine(text, pos, curEnd)) break;
    const curIndent = lineIndentWidth(text, pos, curEnd);
    if (pos + curIndent === curEnd || curIndent <= headerIndent) break;
    if (curIndent <= nextIndent && SIBLING_KEY_LINE_PATTERN.test(text.slice(pos + curIndent, curEnd))) break;
    end = curEnd;
    pos = nextLineStartAt(text, curEnd);
  }
  return end === firstLine.end ? firstLine : { start: firstLine.start, end, value: text.slice(firstLine.start, end) };
}

function scanUntilDigestBoundaryEnd(text: string, start: number, curLineEnd: number): number {
  let end = curLineEnd;
  let pos = nextLineStartAt(text, curLineEnd);
  while (pos < text.length) {
    const nextEnd = lineEndAt(text, pos);
    if (isDigestBoundaryLine(text, pos, nextEnd)) break;
    end = nextEnd;
    pos = nextLineStartAt(text, nextEnd);
  }
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return end;
}

function scanQuotedAssignment(
  text: string,
  start: number,
  lineEnd: number,
  notificationProse: boolean,
  quoteState?: QuoteScanState,
): { readonly start: number; readonly end: number; readonly value: string } {
  const quote = text[start] as '"' | "'" | '`';
  const searchLimit = notificationProse
    ? (quoteState !== undefined && start >= getUnclosedQuoteFrom(quoteState, quote) ? lineEnd : text.length)
    : lineEnd;
  let closeIndex = -1;
  let closeLineEnd = lineEnd;
  let stoppedAtDigestBoundary = -1;
  for (let i = start + 1; i < searchLimit; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < searchLimit && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      i += 1;
      continue;
    }
    if (ch === quote) {
      closeIndex = i;
      break;
    }
    if (notificationProse && (ch === '\n' || ch === '\r')) {
      const nextStart = ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1;
      const nextEnd = lineEndAt(text, nextStart);
      if (isDigestBoundaryLine(text, nextStart, nextEnd)) {
        stoppedAtDigestBoundary = i;
        break;
      }
      closeLineEnd = nextEnd;
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
    }
  }
  if (closeIndex === -1) {
    const fallbackEnd = stoppedAtDigestBoundary !== -1 ? stoppedAtDigestBoundary : lineEnd;
    if (notificationProse && stoppedAtDigestBoundary === -1 && searchLimit === text.length && quoteState !== undefined) {
      setUnclosedQuoteFrom(quoteState, quote, start + 1);
    }
    let end = fallbackEnd;
    while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
    return { start, end, value: text.slice(start, end) };
  }
  const afterQuote = closeIndex + 1;
  if (isQuotedValueBoundary(text, afterQuote, closeLineEnd, notificationProse)) {
    return { start, end: afterQuote, value: text.slice(start, afterQuote) };
  }
  if (!notificationProse) {
    const end = scanUnquotedAssignmentEnd(text, afterQuote, closeLineEnd, false);
    return { start, end, value: text.slice(start, end) };
  }
  // Any non-boundary quote close in notification prose fails closed through the next digest
  // boundary or end of text so trailing dedented/multiline credentials cannot escape.
  const end = scanUntilDigestBoundaryEnd(text, start, closeLineEnd);
  return { start, end, value: text.slice(start, end) };
}

/**
 * Scan one assignment value starting at `start` up to `lineEnd` in linear time.
 * In default mode, distinguishes unescaped whitespace-preceded `#` comments from literal or escaped `#`
 * characters inside secrets. When `notificationProse` is true, treats `#` as prose value text and
 * additionally captures closed multiline quoted values, YAML block scalars, and next-line values.
 */
function scanAssignmentValue(
  text: string,
  start: number,
  headerLineStart: number,
  lineEnd: number,
  notificationProse = false,
  quoteState?: QuoteScanState,
): { readonly start: number; readonly end: number; readonly value: string } {
  if (start >= lineEnd) {
    if (!notificationProse) return { start, end: start, value: '' };
    return scanNextLineContinuation(text, start, headerLineStart, lineEnd, quoteState);
  }
  const first = text[start];
  if (!notificationProse && first === '#' && start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) {
    return { start, end: start, value: '' };
  }
  if (notificationProse && (first === '|' || first === '>' || first === '&' || first === '!')) {
    const restOfLine = text.slice(start, lineEnd);
    if (YAML_BLOCK_SCALAR_HEADER.test(restOfLine)) {
      const blockEnd = scanYamlBlockScalarEnd(text, headerLineStart, lineEnd, notificationProse);
      if (blockEnd > lineEnd) {
        return { start, end: blockEnd, value: text.slice(start, blockEnd) };
      }
    } else if (YAML_NODE_PROPERTIES_ONLY_LINE.test(restOfLine)) {
      const cont = scanNextLineContinuation(text, lineEnd, headerLineStart, lineEnd, quoteState);
      if (cont.end > lineEnd) {
        return { start, end: cont.end, value: text.slice(start, cont.end) };
      }
    } else if (first === '&' || first === '!') {
      const quotedPrefix = YAML_NODE_PROPERTIES_QUOTED_PREFIX.exec(restOfLine);
      if (quotedPrefix !== null) {
        const quoted = scanQuotedAssignment(text, start + quotedPrefix[0].length, lineEnd, notificationProse, quoteState);
        return { start, end: quoted.end, value: text.slice(start, quoted.end) };
      }
    }
  }
  if (first === '"' || first === "'" || first === '`') {
    return scanQuotedAssignment(text, start, lineEnd, notificationProse, quoteState);
  }
  const end = scanUnquotedAssignmentEnd(text, start, lineEnd, notificationProse);
  return { start, end, value: text.slice(start, end) };
}

export function visitSecretAssignments(
  text: string,
  header: RegExp,
  notificationProse: boolean,
  onSecret: (valueStart: number, valueEnd: number) => boolean | void,
): void {
  let lineStart = 0;
  let lineEnd = -1;
  const quoteState: QuoteScanState = {
    unclosedDoubleFrom: Infinity,
    unclosedSingleFrom: Infinity,
    unclosedBacktickFrom: Infinity,
  };
  let match: RegExpExecArray | null;
  while ((match = header.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    if (valueStart > lineEnd) {
      lineStart = lineStartAt(text, valueStart);
      lineEnd = lineEndAt(text, valueStart);
    }
    const headerLineStart = match.index >= lineStart ? lineStart : lineStartAt(text, match.index);
    const scanned = scanAssignmentValue(text, valueStart, headerLineStart, lineEnd, notificationProse, quoteState);
    header.lastIndex = Math.max(scanned.end, valueStart);
    if (scanned.value.length === 0 || ABSENT_ASSIGNMENT_VALUE.test(scanned.value)) continue;
    if (onSecret(scanned.start, scanned.end) === false) return;
  }
}

export function collectSecretAssignmentSpans(
  text: string,
  options: RedactSecretAssignmentsOptions = {},
): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  visitSecretAssignments(text, buildAssignmentHeaderRegex(options), options.notificationProse === true, (start, end) => {
    spans.push({ start, end });
  });
  return spans;
}
