// PEM and PGP armor fences use five dashes. The ssh.com form that PuTTYgen exports
// puts a space between four dashes and the label.
const KEY_OPEN = '----[- ]';
const KEY_CLOSE = '[- ]----';
/**
 * Key tools name many block types (TSS2, ED25519, RSA-PSS), so any uppercase
 * words may lead the label. A word holds only single inner hyphens, so no fence
 * fits inside a word.
 */
const KEY_LABEL = String.raw`\s+(?:[A-Z0-9]+(?:-[A-Z0-9]+){0,7}\s+){0,8}(?:PRIVATE\s+KEY(?:\s+BLOCK)?|SECRET\s+KEY\s+BLOCK)`;
/** The complete first line of a private key block. */
export const KEY_BEGIN = `${KEY_OPEN}BEGIN${KEY_LABEL}${KEY_CLOSE}`;
/** The complete last line of a private key block. */
export const KEY_END = `${KEY_OPEN}END${KEY_LABEL}${KEY_CLOSE}`;

/**
 * Shared token rules. Each caller uses a fresh RegExp to avoid lastIndex state.
 *
 * Each rule runs in linear time. Where one failed start proves that later
 * starts in the same run fail too, a lookbehind rejects those later starts. It
 * runs only after the complete start literal, and it stops at the previous
 * candidate, so the walks do not overlap:
 * - jwt_token, url_token: a start that fails leaves no match in its run.
 * - credential_url: every letter in a scheme run reaches the same `://`, so
 *   only the first letter of the run starts a match.
 * - private_key: an END of any label closes a BEGIN of any label. So a BEGIN that
 *   finds no END proves that no later BEGIN finds one, and only a BEGIN whose
 *   nearest earlier marker is an END, or no marker, starts a match. A lookahead
 *   for the complete BEGIN header comes first, so dashes alone start no walk.
 *   The lookbehind stops at that marker and captures it when it is a BEGIN. The
 *   next `\1` then needs a fence before the text `BEGIN`, which fails.
 *   An END can share fence characters with a BEGIN on either side, so the marker
 *   excludes a BEGIN's closing fence and a BEGIN that an END overlaps.
 *
 * The walks use one character class. A repeated group here is not an option:
 * at about 1 MiB of walk Bun's regex engine stops and reports no match.
 */
export const SECRET_TOKEN_PATTERNS = [
  { type: 'bearer_token', pattern: /Authorization:\s*Bearer\s+\S+/gi, replacement: 'Authorization: Bearer [REDACTED]' },
  { type: 'basic_auth', pattern: /Authorization:\s*Basic\s+\S+/gi, replacement: 'Authorization: Basic [REDACTED]' },
  { type: 'openai_key', pattern: /sk-[A-Za-z0-9_-]{20,}/g, replacement: 'sk-[REDACTED]' },
  { type: 'github_pat', pattern: /ghp_[A-Za-z0-9]{20,}/g, replacement: 'ghp_[REDACTED]' },
  { type: 'github_pat_v2', pattern: /github_pat_[A-Za-z0-9_]{30,}/g, replacement: 'github_pat_[REDACTED]' },
  { type: 'aws_key', pattern: /AKIA[0-9A-Z]{16}/g, replacement: 'AKIA[REDACTED]' },
  { type: 'jwt_token', pattern: /eyJ(?<!eyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: '[JWT REDACTED]' },
  { type: 'private_key', pattern: new RegExp(String.raw`${KEY_OPEN}(?=BEGIN${KEY_LABEL}${KEY_CLOSE})(?<=(?:((?<!${KEY_OPEN}END${KEY_LABEL}(?:[- ]-{0,3})?)${KEY_OPEN}BEGIN${KEY_LABEL}(?=${KEY_CLOSE}))|${KEY_END}|^)[\s\S]*?${KEY_OPEN})\1BEGIN${KEY_LABEL}${KEY_CLOSE}[\s\S]*?${KEY_END}`, 'g'), replacement: '[PRIVATE KEY REDACTED]' },
  { type: 'webhook_url', pattern: /https:\/\/(?:hooks\.slack\.com\/services|(?:canary\.|ptb\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks)\/[^\s<>"']+/gi, replacement: '[WEBHOOK REDACTED]' },
  { type: 'credential_url', pattern: /[a-z](?<![a-z][0-9+.-]*[a-z])[a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@[^\s<>"']+/gi, replacement: '[CREDENTIAL URL REDACTED]' },
  { type: 'npmrc_auth', pattern: /\/\/(?<!\/\/[^ \t\r\n"'`]*?\/\/)[^ \t\r\n"'`]+:_auth=(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'`]+)/gi, replacement: '[NPMRC AUTH REDACTED]' },
  { type: 'url_token', pattern: /https?:\/\/(?<!https?:\/\/[^\s<>"']*?https?:\/\/)[^\s<>"']*[?&](?:(?:[A-Za-z0-9._-]*[_-])?(?:token|key|secret|auth|signature|sig|password|passwd|passphrase)|(?:api|access|auth|client|session|refresh|private|secret|signing|webhook|bearer|oauth|aws|amz)(?:token|key|secret|auth|signature|sig)|code)=[^\s<>"'&][^\s<>"']*/gi, replacement: '[ENDPOINT REDACTED]' },
  { type: 'telegram_token', pattern: /\b\d{5,16}:[A-Za-z0-9_-]{30,}\b/g, replacement: '[TELEGRAM TOKEN REDACTED]' },
  { type: 'slack_token', pattern: /xox[abposr]-[A-Za-z0-9-]{10,}/g, replacement: 'xox[REDACTED]' },
] as const;

const SECRET_ASSIGNMENT_CORE = '(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS|DATABASE_?URL|POSTGRES_?URL|MONGODB_?URI|REDIS_?URL)';
const SECRET_ASSIGNMENT_EXTENDED_CORE = '(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS|DATABASE[_-]?URL|POSTGRES[_-]?URL|MONGODB[_-]?URI|REDIS[_-]?URL|AUTHORIZATION)';
const SECRET_ASSIGNMENT_HEADER = new RegExp(`(?<!\\w)((?=[A-Z0-9_]*${SECRET_ASSIGNMENT_CORE})[A-Z0-9_]*)\\s*[:=][ \\t]*`, 'g');
const SECRET_FIELD_NAME_PATTERN = new RegExp(`^(?:(?=[A-Za-z0-9_-]*${SECRET_ASSIGNMENT_EXTENDED_CORE})[A-Za-z0-9_-]+|_AUTH)$`, 'i');
export const ABSENT_ASSIGNMENT_VALUE = /^(?:null|none|""|''|``|<unset>|redacted|(?:(?:bearer|basic)[ \t]+)?\[redacted\]|sha256:[0-9a-f]{64})$/i;
const YAML_NODE_ANCHOR = '&[^\\s,\\[\\]{}]+';
const YAML_NODE_TAG = '!(?:<[^>\\s]+>|![^\\s,\\[\\]{}]+|[^\\s,\\[\\]{}<>]+)?';
const YAML_NODE_PROPERTIES = `(?:${YAML_NODE_ANCHOR}(?:[ \\t]+${YAML_NODE_TAG})?|${YAML_NODE_TAG}(?:[ \\t]+${YAML_NODE_ANCHOR})?)`;
const YAML_BLOCK_SCALAR_HEADER = new RegExp(`^(?:${YAML_NODE_PROPERTIES}[ \\t]+)?[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_ONLY_LINE = new RegExp(`^${YAML_NODE_PROPERTIES}(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_QUOTED_PREFIX = new RegExp(`^${YAML_NODE_PROPERTIES}[ \\t]+(?=["'\`])`);
const SIBLING_KEY_LINE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_-]*:[ \t]+|[A-Z_][A-Z0-9_]*=)/;
const DIGEST_FIELD_PREFIX = /^   (?:Question|Recommendation|Default): /;
const DIGEST_STRUCTURAL_LINE = /^(?:   (?:Question|Recommendation|Default|Deadline|URL): |[1-9][0-9]*\. \[(?:high_security_uncertain|deployment_request|owner_question|blocking_hold|release_set_go)\] (?:parent|issue|PR) #[1-9][0-9]* \(parent #[1-9][0-9]*\)$|Reply in one message in the orchestrator or advisor pane\.)/;
const CURL_COMMAND_START = /(?<![A-Za-z0-9_-])curl(?=[ \t])/gi;
const CURL_NOARG_SHORT_FLAG_CHAR = /[46#BfgGiIjJklLMnNOpqRsSvVZ]/;
const CURL_VALUE_LONG_FLAGS = ['--user', '--proxy-user', '--oauth2-bearer'] as const;

export interface RedactSecretAssignmentsOptions {
  readonly caseInsensitiveKeys?: boolean;
  readonly allowQuotedKeys?: boolean;
  /** Treat whitespace-preceded `#` as prose value text and scan multiline quoted, YAML block scalar, and next-line values. */
  readonly notificationProse?: boolean;
}

/** True when a structured object key names a credential/authorization field. */
export function isSecretFieldName(key: string): boolean {
  return SECRET_FIELD_NAME_PATTERN.test(key);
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

function endsWithUnescapedBackslash(text: string, lineStart: number, lineEnd: number): boolean {
  let backslashes = 0;
  for (let i = lineEnd - 1; i >= lineStart && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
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

function lineStartAt(text: string, from: number): number {
  for (let i = from - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i + 1;
  }
  return 0;
}

function nextLineStartAt(text: string, lineEnd: number): number {
  if (lineEnd >= text.length) return text.length;
  if (text[lineEnd] === '\r' && text[lineEnd + 1] === '\n') return lineEnd + 2;
  return lineEnd + 1;
}

function lineIndentWidth(text: string, lineStart: number, lineEnd: number): number {
  let i = lineStart;
  while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i - lineStart;
}

function isDigestBoundaryLine(text: string, lineStart: number, lineEnd: number): boolean {
  return DIGEST_STRUCTURAL_LINE.test(text.slice(lineStart, lineEnd));
}

function headerIndentWidth(
  text: string,
  lineStart: number,
  lineEnd: number,
  notificationProse: boolean,
): number {
  if (notificationProse) {
    const prefix = DIGEST_FIELD_PREFIX.exec(text.slice(lineStart, lineEnd));
    if (prefix !== null) {
      return lineIndentWidth(text, lineStart + prefix[0].length, lineEnd);
    }
  }
  return lineIndentWidth(text, lineStart, lineEnd);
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

function findUnclosedQuoteOnSpan(text: string, from: number, to: number): '"' | "'" | '`' | null {
  let open: '"' | "'" | '`' | null = null;
  for (let i = from; i < to; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < to && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      i += 1;
      continue;
    }
    if (open !== null) {
      if (ch === open) open = null;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      open = ch;
    }
  }
  return open;
}

function scanQuotedAssignment(
  text: string,
  start: number,
  headerLineStart: number,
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
  // A non-boundary quote hit after crossing a newline indicates nested/interleaved multiline
  // credentials (for example `PASSWORD="\nTOKEN="line1\nval"` or `PASSWORD="first\n  "middle"\n  val"`):
  // fail closed line-by-line until the next digest boundary or end of text.
  if (closeIndex >= lineEnd) {
    const end = scanUntilDigestBoundaryEnd(text, start, closeLineEnd);
    return { start, end, value: text.slice(start, end) };
  }
  // Non-boundary quote on the starting line: consume rest of line (including backslash continuations),
  // follow any unclosed quote opened on line 1, and capture indented continuation lines.
  let end = scanUnquotedAssignmentEnd(text, afterQuote, lineEnd, true);
  let endLineEnd = end <= lineEnd ? lineEnd : lineEndAt(text, end);
  const openQuote = findUnclosedQuoteOnSpan(text, afterQuote, end);
  if (openQuote !== null && endLineEnd < text.length) {
    const secondLimit = quoteState !== undefined && end >= getUnclosedQuoteFrom(quoteState, openQuote)
      ? endLineEnd
      : text.length;
    if (secondLimit > endLineEnd) {
      let secondClose = -1;
      let secondCloseLineEnd = endLineEnd;
      let secondBoundary = -1;
      for (let i = endLineEnd; i < secondLimit; i += 1) {
        const ch = text[i]!;
        if (ch === '\\' && i + 1 < secondLimit && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
          i += 1;
          continue;
        }
        if (ch === openQuote) {
          secondClose = i;
          break;
        }
        if (ch === '\n' || ch === '\r') {
          const nextStart = ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1;
          const nextEnd = lineEndAt(text, nextStart);
          if (isDigestBoundaryLine(text, nextStart, nextEnd)) {
            secondBoundary = i;
            break;
          }
          secondCloseLineEnd = nextEnd;
          if (ch === '\r' && text[i + 1] === '\n') i += 1;
        }
      }
      if (secondClose !== -1) {
        const afterSecond = secondClose + 1;
        if (isQuotedValueBoundary(text, afterSecond, secondCloseLineEnd, true)) {
          end = afterSecond;
          endLineEnd = secondCloseLineEnd;
        } else {
          const failClosedEnd = scanUntilDigestBoundaryEnd(text, start, secondCloseLineEnd);
          return { start, end: failClosedEnd, value: text.slice(start, failClosedEnd) };
        }
      } else if (secondBoundary !== -1) {
        end = secondBoundary;
        while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
        return { start, end, value: text.slice(start, end) };
      } else if (quoteState !== undefined) {
        setUnclosedQuoteFrom(quoteState, openQuote, end);
      }
    }
  }
  let tail = end;
  while (tail < endLineEnd && (text[tail] === ' ' || text[tail] === '\t')) tail += 1;
  if (tail === endLineEnd && endLineEnd < text.length) {
    const headerIndent = headerIndentWidth(text, headerLineStart, lineEnd, true);
    let pos = nextLineStartAt(text, endLineEnd);
    while (pos < text.length) {
      const nextEnd = lineEndAt(text, pos);
      if (isDigestBoundaryLine(text, pos, nextEnd)) break;
      const indent = lineIndentWidth(text, pos, nextEnd);
      if (pos + indent === nextEnd || indent <= headerIndent) break;
      if (SIBLING_KEY_LINE_PATTERN.test(text.slice(pos + indent, nextEnd))) break;
      end = nextEnd;
      pos = nextLineStartAt(text, nextEnd);
    }
    while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  }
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
        const quoted = scanQuotedAssignment(text, start + quotedPrefix[0].length, headerLineStart, lineEnd, notificationProse, quoteState);
        return { start, end: quoted.end, value: text.slice(start, quoted.end) };
      }
    }
  }
  if (first === '"' || first === "'" || first === '`') {
    return scanQuotedAssignment(text, start, headerLineStart, lineEnd, notificationProse, quoteState);
  }
  const end = scanUnquotedAssignmentEnd(text, start, lineEnd, notificationProse);
  return { start, end, value: text.slice(start, end) };
}

function lineEndAt(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return text.length;
}

function lineEndWithin(text: string, from: number, limit: number): number {
  for (let i = from; i < limit; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return limit;
}

interface CurlQuoteIndex {
  readonly scopeEnd: number;
  readonly outerQuote: '"' | "'" | null;
  readonly lastDouble: number;
  readonly lastSingle: number;
  readonly lastEscDouble: number;
  readonly lastEscSingle: number;
}

function isOuterQuoteTerminator(
  text: string,
  pos: number,
  lineEnd: number,
  outerQuote: '"' | "'" | null,
): boolean {
  if (outerQuote === null || text[pos] !== outerQuote) return false;
  const next = pos + 1 < lineEnd ? text[pos + 1] : undefined;
  return next === undefined || next === ' ' || next === '\t' || next === ',' || next === '}' || next === ']' || next === ')' || next === ';';
}

function buildCurlQuoteIndex(
  text: string,
  from: number,
  lineEnd: number,
  outerQuote: '"' | "'" | null,
): CurlQuoteIndex {
  let scopeEnd = lineEnd;
  let lastDouble = -1;
  let lastSingle = -1;
  let lastEscDouble = -1;
  let lastEscSingle = -1;
  let i = from;
  while (i < lineEnd) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < lineEnd) {
      const next = text[i + 1]!;
      if (next === '"') lastEscDouble = i;
      else if (next === "'") {
        lastEscSingle = i;
        // POSIX single quotes treat `\` as literal, so `'` after `\` still closes a single quote.
        lastSingle = i + 1;
      }
      i += 2;
      continue;
    }
    if (isOuterQuoteTerminator(text, i, lineEnd, outerQuote)) {
      scopeEnd = i;
      break;
    }
    if (ch === '"') lastDouble = i;
    else if (ch === "'") lastSingle = i;
    i += 1;
  }
  return { scopeEnd, outerQuote, lastDouble, lastSingle, lastEscDouble, lastEscSingle };
}

function isUncapturedEnclosingQuote(
  text: string,
  pos: number,
  lineEnd: number,
  ch: '"' | "'",
  quoteIndex: CurlQuoteIndex,
): boolean {
  const next = pos + 1 < lineEnd ? text[pos + 1] : undefined;
  if (next === undefined) return true;
  const next2 = pos + 2 < lineEnd ? text[pos + 2] : undefined;
  if (next === '}' || next === ']') {
    return next2 === undefined || next2 === ' ' || next2 === '\t' || next2 === ',' || next2 === '}' || next2 === ']';
  }
  if (next === ',') {
    return next2 === undefined || next2 === ' ' || next2 === '\t' || next2 === '"' || next2 === '}' || next2 === ']';
  }
  if (next === ' ' || next === '\t') {
    const last = ch === '"' ? quoteIndex.lastDouble : quoteIndex.lastSingle;
    return pos >= last;
  }
  return false;
}

function isEscapedQuoteOpener(
  text: string,
  pos: number,
  limit: number,
  outerQuote: '"' | "'" | null,
  quoteIndex: CurlQuoteIndex,
): '"' | "'" | null {
  if (outerQuote === null || text[pos] !== '\\' || pos + 1 >= limit) return null;
  const q = text[pos + 1]!;
  if (q !== outerQuote) return null;
  const after = pos + 2 < limit ? text[pos + 2] : undefined;
  if (after === undefined || after === ',' || after === '}' || after === ']') return null;
  const lastEsc = q === '"' ? quoteIndex.lastEscDouble : quoteIndex.lastEscSingle;
  return lastEsc > pos || (q === '"' && limit < text.length && endsWithUnescapedBackslash(text, pos + 2, limit))
    ? q
    : null;
}

function scanShellArgEnd(
  text: string,
  start: number,
  lineEnd: number,
  outerQuote: '"' | "'" | null,
  quoteIndex: CurlQuoteIndex,
): { readonly end: number; readonly lineEnd: number; readonly quoteIndex: CurlQuoteIndex } {
  let quote: '"' | "'" | null = null;
  let escapedQuote: '"' | "'" | null = null;
  let curLineEnd = lineEnd;
  let curQuoteIndex = quoteIndex;
  let i = start;
  const tryContinueLine = (): 'continued' | 'boundary' | 'none' => {
    if (i + 1 !== curLineEnd || curLineEnd >= text.length) return 'none';
    const nextStart = nextLineStartAt(text, curLineEnd);
    const nextEnd = lineEndAt(text, nextStart);
    if (isDigestBoundaryLine(text, nextStart, nextEnd)) return 'boundary';
    curLineEnd = nextEnd;
    curQuoteIndex = buildCurlQuoteIndex(text, nextStart, curLineEnd, outerQuote);
    i = nextStart;
    return 'continued';
  };
  while (i < curLineEnd) {
    const ch = text[i]!;
    if (escapedQuote !== null) {
      if (ch === '\\') {
        if (i + 1 < curLineEnd) {
          const next = text[i + 1]!;
          i += 2;
          if (next === escapedQuote) escapedQuote = null;
          continue;
        }
        if (escapedQuote === '"') {
          const cont = tryContinueLine();
          if (cont === 'continued') continue;
          if (cont === 'boundary') {
            i += 1;
            break;
          }
        }
      }
      if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        if (i + 1 < curLineEnd) {
          i += 2;
          continue;
        }
        const cont = tryContinueLine();
        if (cont === 'continued') continue;
        if (cont === 'boundary') {
          i += 1;
          break;
        }
      }
      if (ch === quote) {
        quote = null;
        i += 1;
        continue;
      }
      if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
      i += 1;
      continue;
    }
    if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
    const escOpener = isEscapedQuoteOpener(text, i, curLineEnd, outerQuote, curQuoteIndex);
    if (escOpener !== null) {
      escapedQuote = escOpener;
      i += 2;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 < curLineEnd) {
        i += 2;
        continue;
      }
      const cont = tryContinueLine();
      if (cont === 'continued') continue;
      if (cont === 'boundary') {
        i += 1;
        break;
      }
    }
    if (ch === '"' || ch === "'") {
      if (isUncapturedEnclosingQuote(text, i, curLineEnd, ch, curQuoteIndex)) break;
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === ';' || ch === '|' || ch === '`' || ch === '&' || ch === ')') {
      break;
    }
    i += 1;
  }
  return { end: i, lineEnd: curLineEnd, quoteIndex: curQuoteIndex };
}

function decodeShellWord(
  text: string,
  start: number,
  end: number,
  outerQuote: '"' | "'" | null,
  quoteIndex: CurlQuoteIndex,
): { readonly decoded: string; readonly rawOffsets: readonly number[] } {
  let decoded = '';
  const rawOffsets: number[] = [];
  let quote: '"' | "'" | null = null;
  let escapedQuote: '"' | "'" | null = null;
  let pendingQuoteStart: number | null = null;
  let curLineEnd = lineEndWithin(text, start, end);
  let curQuoteIndex = quoteIndex;
  let i = start;
  const tryContinueLine = (): boolean => {
    if (i + 1 !== curLineEnd || curLineEnd >= end) return false;
    const nextStart = nextLineStartAt(text, curLineEnd);
    if (nextStart >= end) {
      i = end;
      return true;
    }
    curLineEnd = lineEndWithin(text, nextStart, end);
    curQuoteIndex = buildCurlQuoteIndex(text, nextStart, curLineEnd, outerQuote);
    i = nextStart;
    return true;
  };
  while (i < end) {
    const ch = text[i]!;
    if (escapedQuote !== null) {
      if (ch === '\\') {
        if (i + 1 < curLineEnd) {
          const next = text[i + 1]!;
          if (next === escapedQuote) {
            escapedQuote = null;
            pendingQuoteStart = null;
          } else {
            decoded += next;
            rawOffsets.push(pendingQuoteStart ?? i);
            pendingQuoteStart = null;
          }
          i += 2;
          continue;
        }
        if (escapedQuote === '"' && tryContinueLine()) continue;
      }
      if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
      decoded += ch;
      rawOffsets.push(pendingQuoteStart ?? i);
      pendingQuoteStart = null;
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') {
        if (i + 1 < curLineEnd) {
          decoded += text[i + 1]!;
          rawOffsets.push(pendingQuoteStart ?? i);
          pendingQuoteStart = null;
          i += 2;
          continue;
        }
        if (tryContinueLine()) continue;
      }
      if (ch === quote) {
        quote = null;
        pendingQuoteStart = null;
        i += 1;
        continue;
      }
      if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
      decoded += ch;
      rawOffsets.push(pendingQuoteStart ?? i);
      pendingQuoteStart = null;
      i += 1;
      continue;
    }
    if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
    const escOpener = isEscapedQuoteOpener(text, i, curLineEnd, outerQuote, curQuoteIndex);
    if (escOpener !== null) {
      escapedQuote = escOpener;
      if (pendingQuoteStart === null) pendingQuoteStart = i;
      i += 2;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 < curLineEnd) {
        decoded += text[i + 1]!;
        rawOffsets.push(pendingQuoteStart ?? i);
        pendingQuoteStart = null;
        i += 2;
        continue;
      }
      if (tryContinueLine()) continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (pendingQuoteStart === null) pendingQuoteStart = i;
      i += 1;
      continue;
    }
    decoded += ch;
    rawOffsets.push(pendingQuoteStart ?? i);
    pendingQuoteStart = null;
    i += 1;
  }
  return { decoded, rawOffsets };
}

function advanceCurlValueStart(
  text: string,
  pos: number,
  lineEnd: number,
): { readonly valueStart: number; readonly lineEnd: number } {
  let cur = pos;
  let curLineEnd = lineEnd;
  while (true) {
    while (cur < curLineEnd && (text[cur] === ' ' || text[cur] === '\t')) cur += 1;
    if (cur + 1 === curLineEnd && text[cur] === '\\' && curLineEnd < text.length) {
      const nextStart = nextLineStartAt(text, curLineEnd);
      const nextEnd = lineEndAt(text, nextStart);
      if (isDigestBoundaryLine(text, nextStart, nextEnd)) return { valueStart: cur, lineEnd: curLineEnd };
      cur = nextStart;
      curLineEnd = nextEnd;
      continue;
    }
    return { valueStart: cur, lineEnd: curLineEnd };
  }
}

type CurlAuthFlagMatch =
  | { readonly kind: 'next_token' }
  | { readonly kind: 'inline'; readonly valueStart: number; readonly decodedValue: string };

function matchCurlAuthFlag(decoded: string, rawOffsets: readonly number[]): CurlAuthFlagMatch | null {
  for (const flag of CURL_VALUE_LONG_FLAGS) {
    if (decoded === flag) return { kind: 'next_token' };
    if (decoded.startsWith(`${flag}=`)) {
      const valueIdx = flag.length + 1;
      if (valueIdx >= decoded.length) return null;
      return { kind: 'inline', valueStart: rawOffsets[valueIdx]!, decodedValue: decoded.slice(valueIdx) };
    }
  }
  if (!decoded.startsWith('-') || decoded.length < 2 || decoded[1] === '-') return null;
  let k = 1;
  while (k < decoded.length && CURL_NOARG_SHORT_FLAG_CHAR.test(decoded[k]!)) k += 1;
  if (k >= decoded.length || (decoded[k] !== 'u' && decoded[k] !== 'U')) return null;
  const valueIdx = k + 1;
  if (valueIdx === decoded.length) return { kind: 'next_token' };
  return { kind: 'inline', valueStart: rawOffsets[valueIdx]!, decodedValue: decoded.slice(valueIdx) };
}

function visitCurlBasicAuth(
  text: string,
  onSecret: (valueStart: number, valueEnd: number) => boolean | void,
): void {
  const curl = new RegExp(CURL_COMMAND_START.source, 'gi');
  let lineEnd = -1;
  let quoteLineStart = 0;
  let quoteLineEnd = -1;
  let quotePos = 0;
  let activeQuote: '"' | "'" | null = null;
  let quoteIndex: CurlQuoteIndex | null = null;
  let match: RegExpExecArray | null;
  while ((match = curl.exec(text)) !== null) {
    let i = match.index + match[0].length;
    if (i > lineEnd) {
      lineEnd = lineEndAt(text, i);
      quoteIndex = null;
    }
    if (match.index > quoteLineEnd) {
      quoteLineStart = lineStartAt(text, match.index);
      quoteLineEnd = lineEnd;
      quotePos = quoteLineStart;
      activeQuote = null;
    }
    while (quotePos < match.index) {
      const qch = text[quotePos]!;
      if (qch === '\\' && quotePos + 1 < match.index && activeQuote !== "'") {
        quotePos += 2;
        continue;
      }
      if (activeQuote !== null) {
        if (qch === activeQuote) activeQuote = null;
      } else if (qch === '"') {
        activeQuote = '"';
      } else if (qch === "'" && (quotePos === quoteLineStart || !/[A-Za-z0-9_]/.test(text[quotePos - 1]!))) {
        activeQuote = "'";
      }
      quotePos += 1;
    }
    const outerQuote = activeQuote;
    if (quoteIndex === null || i >= quoteIndex.scopeEnd || quoteIndex.outerQuote !== outerQuote) {
      quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
    }
    while (i < lineEnd) {
      while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
      if (i >= lineEnd) break;
      const ch = text[i]!;
      if (ch === '\\' && i + 1 === lineEnd && lineEnd < text.length) {
        const nextStart = nextLineStartAt(text, lineEnd);
        const nextEnd = lineEndAt(text, nextStart);
        if (isDigestBoundaryLine(text, nextStart, nextEnd)) break;
        i = nextStart;
        lineEnd = nextEnd;
        quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '`' || ch === '&' || ch === ')') break;
      if (isOuterQuoteTerminator(text, i, lineEnd, outerQuote)) break;
      if (outerQuote === null && (ch === '"' || ch === "'") && isUncapturedEnclosingQuote(text, i, lineEnd, ch, quoteIndex)) {
        break;
      }
      if (i >= quoteIndex.scopeEnd) {
        quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
      }
      const tokenStartQuoteIndex = quoteIndex;
      const token = scanShellArgEnd(text, i, lineEnd, outerQuote, tokenStartQuoteIndex);
      lineEnd = token.lineEnd;
      quoteIndex = token.quoteIndex;
      if (token.end <= i) {
        i += 1;
        continue;
      }
      const word = decodeShellWord(text, i, token.end, outerQuote, tokenStartQuoteIndex);
      const matched = matchCurlAuthFlag(word.decoded, word.rawOffsets);
      if (matched !== null) {
        if (matched.kind === 'inline') {
          i = token.end;
          if (matched.decodedValue.length > 0 && !ABSENT_ASSIGNMENT_VALUE.test(matched.decodedValue)) {
            if (onSecret(matched.valueStart, token.end) === false) return;
          }
          continue;
        }
        const nextVal = advanceCurlValueStart(text, token.end, lineEnd);
        if (nextVal.lineEnd !== lineEnd) {
          lineEnd = nextVal.lineEnd;
          quoteIndex = buildCurlQuoteIndex(text, nextVal.valueStart, lineEnd, outerQuote);
        }
        if (nextVal.valueStart < lineEnd) {
          const valCh = text[nextVal.valueStart]!;
          if (valCh === ';' || valCh === '|' || valCh === '`' || valCh === '&' || valCh === ')'
            || isOuterQuoteTerminator(text, nextVal.valueStart, lineEnd, outerQuote)) {
            i = nextVal.valueStart;
            continue;
          }
          if (nextVal.valueStart >= quoteIndex.scopeEnd) {
            quoteIndex = buildCurlQuoteIndex(text, nextVal.valueStart, lineEnd, outerQuote);
          }
          const valStartQuoteIndex = quoteIndex;
          const val = scanShellArgEnd(text, nextVal.valueStart, lineEnd, outerQuote, valStartQuoteIndex);
          lineEnd = val.lineEnd;
          quoteIndex = val.quoteIndex;
          i = val.end;
          if (val.end > nextVal.valueStart) {
            const decodedVal = decodeShellWord(text, nextVal.valueStart, val.end, outerQuote, valStartQuoteIndex).decoded;
            if (decodedVal.length > 0 && !ABSENT_ASSIGNMENT_VALUE.test(decodedVal)) {
              if (onSecret(nextVal.valueStart, val.end) === false) return;
            }
          }
          continue;
        }
        i = nextVal.valueStart;
        continue;
      }
      i = token.end;
    }
    curl.lastIndex = Math.max(i, match.index + match[0].length);
  }
}

function redactCurlBasicAuth(text: string): string {
  let out = '';
  let cursor = 0;
  visitCurlBasicAuth(text, (valueStart, valueEnd) => {
    out += text.slice(cursor, valueStart);
    out += '[REDACTED]';
    cursor = valueEnd;
  });
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

function visitSecretAssignments(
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

/**
 * Redact complete credential assignment values (`KEY=value`, `KEY: "my secret pass"`,
 * `PASSWORD=none#S3cret!`, `PASSWORD=foo\ #bar`, `PASSWORD='my #secret pass'`, and optionally
 * lowercase/quoted YAML/JSON/Authorization/markdown keys and multiline prose values) while
 * preserving empty/absent placeholder values (`""`, `''`, `` `` ``, `null`, `none`, `<unset>`,
 * `redacted`, `[REDACTED]`, `sha256:<64hex>`).
 */
export function redactSecretAssignments(text: string, options: RedactSecretAssignmentsOptions = {}): string {
  let out = '';
  let cursor = 0;
  visitSecretAssignments(text, buildAssignmentHeaderRegex(options), options.notificationProse === true, (valueStart, valueEnd) => {
    out += text.slice(cursor, valueStart);
    out += '[REDACTED]';
    cursor = valueEnd;
  });
  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

/** Assignment detection is case-sensitive. Empty and explicit absent values are safe. */
export function containsSecret(text: string): boolean {
  for (const { type, pattern } of SECRET_TOKEN_PATTERNS) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      // The sk- prefix starts a token. It cannot start inside another identifier.
      // MCP still uses the broad shared pattern for replacement.
      if (type === 'openai_key' && match.index > 0 && /[A-Za-z0-9_]/.test(text[match.index - 1])) continue;
      return true;
    }
  }
  let found = false;
  visitCurlBasicAuth(text, () => {
    found = true;
    return false;
  });
  if (found) return true;
  visitSecretAssignments(text, new RegExp(SECRET_ASSIGNMENT_HEADER.source, 'g'), false, () => {
    found = true;
    return false;
  });
  return found;
}

/** Replace each token rule match with the rule's replacement. */
export function replaceSecrets(text: string): string {
  let out = text;
  for (const { pattern, replacement } of SECRET_TOKEN_PATTERNS) out = out.replace(new RegExp(pattern.source, pattern.flags), replacement);
  return redactCurlBasicAuth(out);
}

// Some replacements still match their own rule (`Authorization: Bearer [REDACTED]`),
// so the check runs on the text with the replacement strings taken out.
export function hasUnredactedSecret(text: string): boolean {
  let rest = text;
  for (const { replacement } of SECRET_TOKEN_PATTERNS) rest = rest.split(replacement).join('');
  return containsSecret(rest);
}
