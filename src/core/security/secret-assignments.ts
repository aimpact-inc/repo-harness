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
  lineEndWithin,
  lineIndentWidth,
  lineStartAt,
  nextLineStartAt,
  type RedactionSpan,
} from './secret-text-utils';
import { closingInlineCodeSpanEnd, fenceAt, isMarkdownHeadingLine, scanMarkdownFences, stripBlockquotePrefix, type InlineCodeLineCache, type MarkdownFenceSpan } from './secret-markdown';
import { createSubstScanState, isSubstUnclosed, recordSubstUnclosed, scanDollarParenEnd, type SubstScanState, type SubstUnclosedRange } from './secret-shell-curl';

const YAML_NODE_ANCHOR = '&[^\\s,\\[\\]{}]+';
const YAML_NODE_TAG = '!(?:<[^>\\s]+>|![^\\s,\\[\\]{}]+|[^\\s,\\[\\]{}<>]+)?';
const YAML_NODE_PROPERTIES = `(?:${YAML_NODE_ANCHOR}(?:[ \\t]+${YAML_NODE_TAG})?|${YAML_NODE_TAG}(?:[ \\t]+${YAML_NODE_ANCHOR})?)`;
const YAML_BLOCK_SCALAR_HEADER = new RegExp(`^(?:${YAML_NODE_PROPERTIES}[ \\t]+)?[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_ONLY_LINE = new RegExp(`^${YAML_NODE_PROPERTIES}(?:[ \\t]+#[^\\r\\n]*)?[ \\t]*$`);
const YAML_NODE_PROPERTIES_QUOTED_PREFIX = new RegExp(`^${YAML_NODE_PROPERTIES}[ \\t]+(?=["'\`])`);
const SIBLING_KEY_LINE_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_-]*:[ \t]+|[A-Z_][A-Z0-9_]*=)/;
const JS_CODE_HEADER_PREFIX = /(?:^|[ \t;({])(?:const|let|var|export[ \t]+(?:const|let|var))[ \t]+$/;
const INLINE_CURL_BOUNDARY = /(?<![A-Za-z0-9_-])curl(?=[ \t])/gi;
const PYTHON_STRING_PREFIX = /^(?:[rRuUbBfF]|[rR][bB]|[bB][rR]|[rR][fF]|[fF][rR])(?=["'])/;
const SECRET_KEY_CS = new RegExp(`^(?=[A-Z0-9_]*${SECRET_ASSIGNMENT_CORE})[A-Z0-9_]+$`);
const SECRET_KEY_CI = new RegExp(`^(?:(?=[A-Za-z0-9_-]*${SECRET_ASSIGNMENT_EXTENDED_CORE})[A-Za-z0-9_-]+|_AUTH)$`, 'i');

export interface RedactSecretAssignmentsOptions {
  readonly caseInsensitiveKeys?: boolean;
  readonly allowQuotedKeys?: boolean;
  /** Treat whitespace-preceded `#` as prose value text and scan multiline quoted, YAML block scalar, and next-line values. */
  readonly notificationProse?: boolean;
}

interface AssignmentHeaderMatch { readonly headerStart: number; readonly valueStart: number; readonly headerLineStart: number; readonly isSubscript: boolean; }
interface QuoteScanState {
  readonly u: { double: SubstUnclosedRange; single: SubstUnclosedRange; backtick: SubstUnclosedRange; tripleDouble: SubstUnclosedRange; tripleSingle: SubstUnclosedRange; paren: SubstUnclosedRange; html: SubstUnclosedRange; tplBrace: SubstUnclosedRange };
  cachedHtmlCommentFrom: number; cachedHtmlCommentEnd: number; htmlCursorOpen: number; htmlCursorClose: number;
  readonly substState: SubstScanState;
}
interface ScanCtx {
  readonly text: string; readonly regionLimit: number; readonly inFence: boolean;
  readonly fenceCloseEnd: number; readonly fenceBqDepth: number;
  readonly hasCodeContext: boolean; readonly notificationProse: boolean; readonly hasHtmlComments: boolean;
  readonly quoteState: QuoteScanState; readonly inlineCache: InlineCodeLineCache;
  readonly nextHeaderAtOrAfter: (pos: number) => number;
  readonly hasInnerSecretHeader: (from: number, to: number) => boolean;
  readonly nextCurlAtOrAfter: (pos: number) => number;
}
interface ScannedValue { readonly start: number; readonly end: number; readonly value: string; }

const ASSIGNMENT_HEADER_CACHE = new Map<string, RegExp>();
const ENV_SUBSCRIPT_CACHE = new Map<string, RegExp>();

const sliceVal = (text: string, start: number, end: number): ScannedValue => ({ start, end, value: text.slice(start, end) });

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
    const wrapperBoundary = `${keyBoundary}(?<![*~_\`"'])`;
    const emphasisAfterColon = `${wrapperBoundary}[*~_]{1,6}${labelPrefix}${labelTarget}[:=][*~_]{1,6}(?=[ \\t\\r\\n"'\`]|$)`;
    const backtickAfterColon = `${wrapperBoundary}[*~_]{0,4}\`${labelPrefix}${labelTarget}[:=]\`[*~_]{0,4}(?=[ \\t\\r\\n"'\`]|$)`;
    const wrappedBeforeColon = `${wrapperBoundary}[*\`~_"']{1,8}${labelPrefix}${labelTarget}[*\`~_"']{0,8}\\s*[:=]`;
    compiled = new RegExp(`(?:${emphasisAfterColon}|${backtickAfterColon}|${wrappedBeforeColon}|${bareAssign})[ \\t]*`, caseInsensitive ? 'gi' : 'g');
  }
  ASSIGNMENT_HEADER_CACHE.set(cacheKey, compiled);
  return new RegExp(compiled.source, compiled.flags);
}

function buildEnvSubscriptRegex(ci: boolean): RegExp {
  const key = ci ? 'i' : 'c';
  const cached = ENV_SUBSCRIPT_CACHE.get(key);
  if (cached !== undefined) return new RegExp(cached.source, cached.flags);
  const core = ci ? SECRET_ASSIGNMENT_EXTENDED_CORE : SECRET_ASSIGNMENT_CORE;
  const keyClass = ci ? '[A-Za-z0-9_-]' : '[A-Z0-9_]';
  const target = ci ? `(?:(?=${keyClass}*${core})${keyClass}+|_AUTH)` : `(?=${keyClass}*${core})${keyClass}+`;
  const compiled = new RegExp(
    `(?<![A-Za-z0-9_])(?:os\\.environ|process\\.env)[ \\t]*\\[[ \\t]*(['"\`])${target}\\1[ \\t]*\\][ \\t]*=(?!=)[ \\t]*`,
    ci ? 'gi' : 'g',
  );
  ENV_SUBSCRIPT_CACHE.set(key, compiled);
  return new RegExp(compiled.source, compiled.flags);
}

function isKeyChar(ch: string, ci: boolean): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || (ci && ((c >= 97 && c <= 122) || c === 45));
}

function findSplitKeyHeaders(text: string, ci: boolean, fences: readonly MarkdownFenceSpan[]): readonly AssignmentHeaderMatch[] {
  if (!text.includes('\\\n') && !text.includes('\\\r\n')) return [];
  const results: AssignmentHeaderMatch[] = [];
  const keyPattern = ci ? SECRET_KEY_CI : SECRET_KEY_CS;
  for (let searchFrom = 0; searchFrom < text.length;) {
    const nl = text.indexOf('\n', searchFrom);
    if (nl === -1) break;
    const lineEnd = nl > 0 && text[nl - 1] === '\r' ? nl - 1 : nl;
    searchFrom = nl + 1;
    if (lineEnd === 0 || text[lineEnd - 1] !== '\\') continue;
    const lineStart = lineStartAt(text, lineEnd);
    if (!endsWithUnescapedBackslash(text, lineStart, lineEnd)) continue;

    let bsStart = lineEnd;
    while (bsStart > lineStart && text[bsStart - 1] === '\\') bsStart -= 1;
    let keyStart = bsStart;
    while (keyStart > lineStart && isKeyChar(text[keyStart - 1]!, ci)) keyStart -= 1;
    if (keyStart === bsStart) continue;
    if (keyStart > lineStart && (ci ? /[A-Za-z0-9_-]/ : /\w/).test(text[keyStart - 1]!)) continue;

    const startFence = fenceAt(fences, keyStart);
    const regionLimit = startFence !== null ? startFence.contentEnd : text.length;
    let combined = text.slice(keyStart, bsStart);
    let afterOp = -1;
    let nextPos = nextLineStartAt(text, lineEnd);

    while (nextPos < regionLimit) {
      const segEnd = lineEndWithin(text, nextPos, regionLimit);
      if (segEnd === nextPos || isDigestBoundaryLine(text, nextPos, segEnd)) break;
      let p = nextPos;
      while (p < segEnd && isKeyChar(text[p]!, ci)) { combined += text[p]!; p += 1; }
      if (p < segEnd && text[p] === '\\' && endsWithUnescapedBackslash(text, nextPos, segEnd)) {
        let segBsStart = segEnd;
        while (segBsStart > p && text[segBsStart - 1] === '\\') segBsStart -= 1;
        if (segBsStart === p) {
          nextPos = nextLineStartAt(text, segEnd);
          searchFrom = Math.max(searchFrom, nextPos);
          continue;
        }
      }
      while (p < segEnd && (text[p] === ' ' || text[p] === '\t')) p += 1;
      if (p < segEnd && (text[p] === '=' || text[p] === ':') && !(text[p] === '=' && text[p + 1] === '=')) {
        let vStart = p + 1;
        while (vStart < segEnd && (text[vStart] === ' ' || text[vStart] === '\t')) vStart += 1;
        afterOp = vStart;
        searchFrom = Math.max(searchFrom, vStart);
      }
      break;
    }
    if (afterOp !== -1 && keyPattern.test(combined)) {
      results.push({ headerStart: keyStart, valueStart: afterOp, headerLineStart: lineStart, isSubscript: false });
    }
  }
  return results;
}

const mkUnclosed = (): SubstUnclosedRange => ({ from: Infinity, limit: -1, hardStop: false });
const getUnclosedQuote = (s: QuoteScanState, q: '"' | "'" | '`'): SubstUnclosedRange =>
  q === '"' ? s.u.double : q === "'" ? s.u.single : s.u.backtick;
const afterFenceLineStart = (text: string, regionLimit: number, fenceCloseEnd: number): number =>
  fenceCloseEnd >= text.length ? text.length : (fenceCloseEnd === regionLimit ? regionLimit : nextLineStartAt(text, fenceCloseEnd));

function trimTrailingSpaces(text: string, start: number, end: number): number {
  let limit = end;
  while (limit > start && (text[limit - 1] === ' ' || text[limit - 1] === '\t')) {
    let bs = 0;
    for (let j = limit - 2; j >= start && text[j] === '\\'; j -= 1) bs += 1;
    if (bs % 2 === 1) break;
    limit -= 1;
  }
  return limit;
}

/** Step across a `\n` or `\r\n` at `pos`, returning `-1` if the next line hits a digest or heading boundary. */
function stepLineBoundary(text: string, pos: number, regionLimit: number, checkDigest: boolean, checkHeading: boolean): number {
  const nextStart = Math.min(regionLimit, text[pos] === '\r' && text[pos + 1] === '\n' ? pos + 2 : pos + 1);
  if (nextStart >= regionLimit) return nextStart;
  const nextEnd = lineEndWithin(text, nextStart, regionLimit);
  if ((checkDigest && isDigestBoundaryLine(text, nextStart, nextEnd)) || (checkHeading && isMarkdownHeadingLine(text, nextStart, nextEnd))) {
    return -1;
  }
  return nextStart;
}

function scanUnquotedAssignmentEnd(text: string, start: number, lineEnd: number, notificationProse = false, regionLimit = text.length, fenceCloseEnd = text.length): number {
  let curStart = start;
  let curLineEnd = Math.min(lineEnd, regionLimit);
  let limit = curLineEnd;
  let quote: '"' | "'" | '`' | null = null;
  for (;;) {
    let stopped = false;
    if (!notificationProse) {
      let prevSpace = false;
      for (let i = curStart; i < curLineEnd; i += 1) {
        const ch = text[i]!;
        if (ch === '\\' && i + 1 < curLineEnd) { i += 1; prevSpace = false; continue; }
        if (quote !== null) { if (ch === quote) quote = null; prevSpace = false; continue; }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; prevSpace = false; continue; }
        if (ch === '#' && prevSpace) { limit = i; stopped = true; break; }
        prevSpace = ch === ' ' || ch === '\t';
      }
    }
    if (stopped || !endsWithUnescapedBackslash(text, curStart, curLineEnd)) break;
    let ns = nextLineStartAt(text, curLineEnd);
    if (ns >= regionLimit) {
      if (fenceCloseEnd >= text.length) break;
      const af = afterFenceLineStart(text, regionLimit, fenceCloseEnd);
      if (af >= text.length) break;
      const ae = lineEndAt(text, af);
      if (af + lineIndentWidth(text, af, ae) >= ae || isDigestBoundaryLine(text, af, ae) || isMarkdownHeadingLine(text, af, ae)) break;
      regionLimit = text.length;
      fenceCloseEnd = text.length;
      ns = af;
    }
    const ne = lineEndWithin(text, ns, regionLimit);
    if (isDigestBoundaryLine(text, ns, ne)) break;
    curStart = ns;
    curLineEnd = ne;
    limit = ne;
  }
  return trimTrailingSpaces(text, start, limit);
}

function isQuotedValueBoundary(text: string, afterQuote: number, lineEnd: number, notificationProse = false, allowCodeComments = false): boolean {
  let next = afterQuote;
  while (next < lineEnd && (text[next] === ' ' || text[next] === '\t')) next += 1;
  if (next >= lineEnd) return true;
  const ch = text[next]!;
  if (ch === ';') return true;
  if (ch === ',' || ch === ')' || ch === ']' || ch === '}') {
    let k = next + 1;
    while (k < lineEnd && ',)]}'.includes(text[k]!)) k += 1;
    return k >= lineEnd || text[k] === ' ' || text[k] === '\t' || text[k] === ';';
  }
  if (next > afterQuote) {
    if (ch === '#' && (!notificationProse || allowCodeComments)) return true;
    if (allowCodeComments && ch === '/' && next + 1 < lineEnd && (text[next + 1] === '/' || text[next + 1] === '*')) return true;
  }
  return false;
}

function scanYamlBlockScalarEnd(text: string, headerLineStart: number, headerLineEnd: number, notificationProse: boolean, regionLimit: number): number {
  const headerIndent = headerIndentWidth(text, headerLineStart, headerLineEnd, notificationProse);
  let pos = nextLineStartAt(text, headerLineEnd);
  let lastContentEnd = headerLineEnd;
  while (pos < regionLimit) {
    const end = lineEndWithin(text, pos, regionLimit);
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

function scanUntilDigestBoundaryEnd(text: string, start: number, curLineEnd: number, regionLimit: number): number {
  let end = Math.min(curLineEnd, regionLimit);
  let pos = nextLineStartAt(text, end);
  while (pos < regionLimit) {
    const nextEnd = lineEndWithin(text, pos, regionLimit);
    if (isDigestBoundaryLine(text, pos, nextEnd)) break;
    end = nextEnd;
    pos = nextLineStartAt(text, nextEnd);
  }
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return end;
}

function scanTripleQuotedEnd(ctx: ScanCtx, quoteStart: number): { end: number; closed: boolean } {
  const { text, regionLimit, inFence, notificationProse, quoteState } = ctx;
  const q = text[quoteStart] as '"' | "'";
  const cache = q === '"' ? quoteState.u.tripleDouble : quoteState.u.tripleSingle;
  if (!isSubstUnclosed(cache, quoteStart, regionLimit)) {
    for (let i = quoteStart + 3; i + 2 < regionLimit;) {
      const ch = text[i]!;
      if (ch === '\\' && i + 1 < regionLimit) { i += 2; continue; }
      if (ch === q && text[i + 1] === q && text[i + 2] === q) return { end: i + 3, closed: true };
      if (notificationProse && (ch === '\n' || ch === '\r')) {
        const ns = stepLineBoundary(text, i, regionLimit, true, false);
        if (ns === -1) { recordSubstUnclosed(cache, quoteStart, i, true); return { end: i, closed: false }; }
        i = ns;
        continue;
      }
      i += 1;
    }
    if (notificationProse && inFence && regionLimit < text.length && !isSubstUnclosed(cache, quoteStart, text.length)) {
      let extStop = text.length;
      for (let j = regionLimit; j + 2 < text.length;) {
        const ch = text[j]!;
        if (ch === '\\' && j + 1 < text.length) { j += 2; continue; }
        if (ch === q && text[j + 1] === q && text[j + 2] === q) return { end: j + 3, closed: true };
        if (ch === '\n' || ch === '\r') {
          const ns = stepLineBoundary(text, j, text.length, true, false);
          if (ns === -1) { extStop = j; break; }
          j = ns;
          continue;
        }
        j += 1;
      }
      recordSubstUnclosed(cache, quoteStart, extStop, true);
    } else recordSubstUnclosed(cache, quoteStart, regionLimit, regionLimit === text.length);
  }
  let end = cache.hardStop && cache.limit < regionLimit ? cache.limit : regionLimit;
  if (notificationProse && end === regionLimit) {
    for (let pos = nextLineStartAt(text, lineEndWithin(text, quoteStart, regionLimit)); pos < regionLimit;) {
      const le = lineEndWithin(text, pos, regionLimit);
      if (isDigestBoundaryLine(text, pos, le)) { end = pos; break; }
      pos = nextLineStartAt(text, le);
    }
  }
  while (end > quoteStart && (text[end - 1] === '\n' || text[end - 1] === '\r')) end -= 1;
  return { end, closed: false };
}

function scanBalancedGroupEnd(ctx: ScanCtx, openPos: number, openChar: '(' | '[', forceInFence = false): { end: number; closed: boolean } {
  const { text, regionLimit, notificationProse, quoteState } = ctx;
  const inFence = forceInFence || ctx.inFence;
  const closeChar = openChar === '(' ? ')' : ']';
  if (openChar === '(' && isSubstUnclosed(quoteState.u.paren, openPos, regionLimit)) {
    let end = quoteState.u.paren.hardStop && quoteState.u.paren.limit < regionLimit ? quoteState.u.paren.limit : regionLimit;
    while (end > openPos && (text[end - 1] === '\n' || text[end - 1] === '\r')) end -= 1;
    return { end, closed: false };
  }
  const stepGroupLine = (pos: number): number => {
    const ns = Math.min(regionLimit, text[pos] === '\r' && text[pos + 1] === '\n' ? pos + 2 : pos + 1);
    if (ns >= regionLimit) return ns;
    const ne = lineEndWithin(text, ns, regionLimit);
    if ((notificationProse && isDigestBoundaryLine(text, ns, ne)) || (!inFence && text[ns] === '#' && text[ns + 1] === '#' && isMarkdownHeadingLine(text, ns, ne))) return -1;
    return ns;
  };
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let triple: '"' | "'" | null = null;
  let inBlock = false;
  for (let i = openPos; i < regionLimit;) {
    const ch = text[i]!;
    if (inBlock) { if (ch === '*' && text[i + 1] === '/') { inBlock = false; i += 2; } else i += 1; continue; }
    if (triple !== null) {
      if (ch === '\\' && i + 1 < regionLimit) i += 2;
      else if (ch === triple && text[i + 1] === triple && text[i + 2] === triple) { triple = null; i += 3; }
      else i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === '\\' && i + 1 < regionLimit) { i += 2; continue; }
      if (ch === quote) { quote = null; i += 1; continue; }
      if ((ch === '\n' || ch === '\r') && quote !== '`') {
        const ns = stepGroupLine(i);
        if (ns === -1) { if (openChar === '(') recordSubstUnclosed(quoteState.u.paren, openPos, i, true); return { end: i, closed: false }; }
        i = ns;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      const ns = stepGroupLine(i);
      if (ns === -1) { if (openChar === '(') recordSubstUnclosed(quoteState.u.paren, openPos, i, true); return { end: i, closed: false }; }
      i = ns;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { i = lineEndWithin(text, i + 2, regionLimit); continue; }
    if (ch === '/' && text[i + 1] === '*') { inBlock = true; i += 2; continue; }
    if (ch === '#') { i = lineEndWithin(text, i + 1, regionLimit); continue; }
    if ((ch === '"' || ch === "'") && i + 2 < regionLimit && text[i + 1] === ch && text[i + 2] === ch) { triple = ch; i += 3; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i += 1; continue; }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) { depth -= 1; if (depth === 0) return { end: i + 1, closed: true }; }
    i += 1;
  }
  if (openChar === '(') recordSubstUnclosed(quoteState.u.paren, openPos, regionLimit, regionLimit === text.length);
  let end = regionLimit;
  while (end > openPos && (text[end - 1] === '\n' || text[end - 1] === '\r')) end -= 1;
  return { end, closed: false };
}

/** Advance past a JS `${...}` template interpolation (supporting nested template literals); returns index after `}`, `-1` on digest boundary, or `-2` if unclosed. */
function scanJsTemplateExprEnd(text: string, openBrace: number, limit: number, checkDigest: boolean): number {
  let depth = 1;
  const tplStack: number[] = [];
  let inTpl = false;
  let q: '"' | "'" | null = null;
  let inBlock = false;
  for (let i = openBrace + 1; i < limit;) {
    const ch = text[i]!;
    if (checkDigest && (ch === '\n' || ch === '\r')) {
      const ns = stepLineBoundary(text, i, limit, true, false);
      if (ns === -1) return -1;
      i = ns;
      continue;
    }
    if (inBlock) { if (ch === '*' && text[i + 1] === '/') { inBlock = false; i += 2; } else i += 1; continue; }
    if (q !== null) { if (ch === '\\' && i + 1 < limit) i += 2; else { if (ch === q) q = null; i += 1; } continue; }
    if (inTpl) {
      if (ch === '\\' && i + 1 < limit) { i += 2; continue; }
      if (ch === '$' && text[i + 1] === '{') { tplStack.push(depth); depth += 1; inTpl = false; i += 2; continue; }
      if (ch === '`') inTpl = false;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/' && (i === openBrace + 1 || ' \t\n\r;({[,'.includes(text[i - 1]!))) { i = lineEndWithin(text, i + 2, limit); continue; }
    if (ch === '/' && text[i + 1] === '*' && (i === openBrace + 1 || ' \t\n\r;({[,'.includes(text[i - 1]!))) { inBlock = true; i += 2; continue; }
    if (ch === '"' || ch === "'") { q = ch; i += 1; continue; }
    if (ch === '`') { inTpl = true; i += 1; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (tplStack.length > 0 && tplStack[tplStack.length - 1] === depth) { tplStack.pop(); inTpl = true; }
    }
    i += 1;
  }
  return -2;
}

function scanQuotedRawEnd(ctx: ScanCtx, start: number, lineEnd: number, forceOutsideFence = false): { end: number; closeLineEnd: number; closed: boolean } {
  const { text, regionLimit, notificationProse, quoteState } = ctx;
  const inFence = !forceOutsideFence && ctx.inFence;
  const quote = text[start] as '"' | "'" | '`';
  const cache = getUnclosedQuote(quoteState, quote);
  const allowMultiline = notificationProse || quote === '`' || quote === '"';
  const searchLimit = allowMultiline
    ? (notificationProse && isSubstUnclosed(cache, start, regionLimit) ? Math.min(lineEnd, regionLimit) : regionLimit)
    : Math.min(lineEnd, regionLimit);
  let closeIndex = -1;
  let closeLineEnd = Math.min(lineEnd, regionLimit);
  let stoppedAtDigest = -1;
  let hadBsCont = false;

  for (let i = start + 1; i < searchLimit; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < searchLimit) {
      const next = text[i + 1]!;
      if (next === '\n' || next === '\r') {
        if (quote === '"') {
          const ns = stepLineBoundary(text, i + 1, regionLimit, notificationProse, false);
          if (ns === -1) { stoppedAtDigest = i + 1; break; }
          if (ns >= regionLimit) break;
          hadBsCont = true;
          closeLineEnd = lineEndWithin(text, ns, regionLimit);
          i = ns - 1;
          continue;
        }
      } else { i += 1; continue; }
    }
    if (quote === '`' && ch === '$' && i + 1 < searchLimit && text[i + 1] === '{' && !isSubstUnclosed(quoteState.u.tplBrace, i + 1, searchLimit)) {
      const afterExpr = scanJsTemplateExprEnd(text, i + 1, searchLimit, notificationProse);
      if (afterExpr > 0) {
        if (afterExpr > closeLineEnd) closeLineEnd = lineEndWithin(text, afterExpr, regionLimit);
        i = afterExpr - 1;
        continue;
      }
      if (afterExpr === -2) recordSubstUnclosed(quoteState.u.tplBrace, i + 1, searchLimit, searchLimit === text.length);
    }
    if (ch === quote) { closeIndex = i; break; }
    if (ch === '\n' || ch === '\r') {
      if (!notificationProse && quote !== '`') break;
      const ns = stepLineBoundary(text, i, regionLimit, notificationProse, false);
      if (ns === -1) { stoppedAtDigest = i; break; }
      if (ns >= regionLimit) break;
      closeLineEnd = lineEndWithin(text, ns, regionLimit);
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
    }
  }
  if (closeIndex !== -1) return { end: closeIndex + 1, closeLineEnd, closed: true };

  // Under notificationProse, if a quote opened inside a fence actually closes after the fence (#4183),
  // capture through that closing quote; genuinely unclosed quotes stay fence-bounded.
  if (notificationProse && inFence && regionLimit < text.length && !isSubstUnclosed(cache, start, text.length)) {
    let extLineEnd = closeLineEnd;
    let extStop = text.length;
    for (let j = regionLimit; j < text.length; j += 1) {
      const ch = text[j]!;
      if (ch === '\\' && j + 1 < text.length && text[j + 1] !== '\n' && text[j + 1] !== '\r') { j += 1; continue; }
      if (quote === '`' && ch === '$' && j + 1 < text.length && text[j + 1] === '{' && !isSubstUnclosed(quoteState.u.tplBrace, j + 1, text.length)) {
        const afterExpr = scanJsTemplateExprEnd(text, j + 1, text.length, true);
        if (afterExpr > 0) { extLineEnd = lineEndAt(text, afterExpr); j = afterExpr - 1; continue; }
        if (afterExpr === -2) recordSubstUnclosed(quoteState.u.tplBrace, j + 1, text.length, true);
      }
      if (ch === quote) return { end: j + 1, closeLineEnd: extLineEnd, closed: true };
      if (ch === '\n' || ch === '\r') {
        const ns = stepLineBoundary(text, j, text.length, true, false);
        if (ns === -1) { extStop = j; break; }
        extLineEnd = lineEndAt(text, ns);
        if (ch === '\r' && text[j + 1] === '\n') j += 1;
      }
    }
    recordSubstUnclosed(cache, start + 1, extStop, true);
  } else if (notificationProse && searchLimit === regionLimit) {
    recordSubstUnclosed(cache, start + 1, stoppedAtDigest !== -1 ? stoppedAtDigest : regionLimit, stoppedAtDigest !== -1 || regionLimit === text.length);
  }
  let end = stoppedAtDigest !== -1 ? stoppedAtDigest : (inFence || hadBsCont ? Math.min(closeLineEnd, regionLimit) : Math.min(lineEnd, regionLimit));
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
  return { end, closeLineEnd, closed: false };
}

function scanExpressionOperand(ctx: ScanCtx, pos: number, curLineEnd: number): number {
  const { text, regionLimit } = ctx;
  if (pos >= curLineEnd) return -1;
  const ch = text[pos]!;
  const pyPrefix = PYTHON_STRING_PREFIX.exec(text.slice(pos, Math.min(pos + 3, curLineEnd)));
  if (pyPrefix !== null) {
    const qStart = pos + pyPrefix[0].length;
    return qStart + 2 < regionLimit && text[qStart + 1] === text[qStart] && text[qStart + 2] === text[qStart]
      ? scanTripleQuotedEnd(ctx, qStart).end
      : scanQuotedRawEnd(ctx, qStart, curLineEnd).end;
  }
  if ((ch === '"' || ch === "'") && pos + 2 < regionLimit && text[pos + 1] === ch && text[pos + 2] === ch) {
    return scanTripleQuotedEnd(ctx, pos).end;
  }
  if (ch === '"' || ch === "'" || ch === '`') return scanQuotedRawEnd(ctx, pos, curLineEnd).end;
  if (ch === '(' || ch === '[') return scanBalancedGroupEnd(ctx, pos, ch).end;
  if (/[A-Za-z_$]/.test(ch)) {
    let i = pos + 1;
    let le = curLineEnd;
    while (i < le && /[A-Za-z0-9_$]/.test(text[i]!)) i += 1;
    while (i < le) {
      if (text[i] === '(' || text[i] === '[') {
        i = scanBalancedGroupEnd(ctx, i, text[i] as '(' | '[').end;
        if (i > le) le = lineEndWithin(text, i, regionLimit);
        continue;
      }
      if (text[i] === '.' || (text[i] === '?' && text[i + 1] === '.')) {
        i += text[i] === '?' ? 2 : 1;
        while (i < le && /[A-Za-z0-9_$]/.test(text[i]!)) i += 1;
        continue;
      }
      break;
    }
    return i;
  }
  if (ch >= '0' && ch <= '9') {
    let i = pos + 1;
    while (i < curLineEnd && /[0-9._xXa-fA-F]/.test(text[i]!)) i += 1;
    return i;
  }
  return -1;
}

function skipInlineSpacesAndBlockComments(text: string, pos: number, curLineEnd: number, regionLimit: number): number {
  let i = pos;
  let le = curLineEnd;
  while (i < le) {
    if (text[i] === ' ' || text[i] === '\t') { i += 1; continue; }
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close !== -1 && close + 2 <= regionLimit) {
        i = close + 2;
        if (i > le) le = lineEndWithin(text, i, regionLimit);
        continue;
      }
    }
    break;
  }
  return i;
}

function isProsePlusContinuation(ctx: ScanCtx, afterPlus: number, lineEnd: number, headerIndent: number, lineIndent: number): boolean {
  const { text, regionLimit } = ctx;
  const p = skipInlineSpacesAndBlockComments(text, afterPlus, lineEnd, regionLimit);
  const pLe = p > lineEnd ? lineEndWithin(text, p, regionLimit) : lineEnd;
  if (p >= pLe || lineIndent <= headerIndent) return false;
  const ch = text[p]!;
  if (ch === '[') return p + 1 < pLe && !' \txX'.includes(text[p + 1]!);
  if (ch === '`') return false;
  if (ch === '"' || ch === "'" || ch === '(') {
    const opEnd = scanExpressionOperand(ctx, p, pLe);
    if (opEnd <= p) return false;
    const opLe = lineEndWithin(text, opEnd, regionLimit);
    const tail = skipInlineSpacesAndBlockComments(text, opEnd, opLe, regionLimit);
    const tailLe = tail > opLe ? lineEndWithin(text, tail, regionLimit) : opLe;
    return tail >= tailLe || ';,)+.?|&/#'.includes(text[tail]!);
  }
  if (ch === '/' && text[p + 1] === '/') return true;
  if (/[A-Za-z_$]/.test(ch)) {
    let k = p + 1;
    while (k < pLe && /[A-Za-z0-9_$]/.test(text[k]!)) k += 1;
    return k < pLe && (text[k] === '(' || text[k] === '.' || text[k] === '[');
  }
  return false;
}

function extendStructuredExpression(ctx: ScanCtx, endPos: number, headerLineStart: number, codeCtxOverride = false): number {
  const { text, notificationProse } = ctx;
  let curCtx = ctx;
  const hasCode = codeCtxOverride || ctx.hasCodeContext;
  let end = endPos;
  const headerIndent = headerIndentWidth(text, headerLineStart, lineEndWithin(text, headerLineStart, curCtx.regionLimit), notificationProse);

  const nextOperandLine = (fromLineEnd: number, allowSkip: boolean, allowCrossFence: boolean): { pos: number; lineEnd: number; indent: number; crossedFence: boolean } | null => {
    for (let pos = nextLineStartAt(text, fromLineEnd); pos < curCtx.regionLimit;) {
      const le = lineEndWithin(text, pos, curCtx.regionLimit);
      if ((notificationProse && isDigestBoundaryLine(text, pos, le)) || (!curCtx.inFence && isMarkdownHeadingLine(text, pos, le))) return null;
      const lineBase = curCtx.fenceBqDepth > 0 ? stripBlockquotePrefix(text, pos, le, curCtx.fenceBqDepth).pos : pos;
      const indent = lineIndentWidth(text, lineBase, le);
      const content = lineBase + indent;
      if (content >= le) { if (!allowSkip) return null; pos = nextLineStartAt(text, le); continue; }
      if (allowSkip && ((text[content] === '/' && (text[content + 1] === '/' || text[content + 1] === '*')) || text[content] === '#')) {
        if (text[content] === '/' && text[content + 1] === '*') {
          const close = text.indexOf('*/', content + 2);
          if (close === -1 || close + 2 > curCtx.regionLimit) return null;
          pos = nextLineStartAt(text, lineEndWithin(text, close + 2, curCtx.regionLimit));
          continue;
        }
        pos = nextLineStartAt(text, le);
        continue;
      }
      return { pos: content, lineEnd: le, indent, crossedFence: false };
    }
    if (allowCrossFence && curCtx.inFence && curCtx.fenceCloseEnd < text.length) {
      const af = afterFenceLineStart(text, curCtx.regionLimit, curCtx.fenceCloseEnd);
      if (af < text.length) {
        const ae = lineEndAt(text, af);
        const indent = lineIndentWidth(text, af, ae);
        if (af + indent < ae && !(notificationProse && isDigestBoundaryLine(text, af, ae)) && !isMarkdownHeadingLine(text, af, ae)) {
          return { pos: af + indent, lineEnd: ae, indent, crossedFence: true };
        }
      }
    }
    return null;
  };

  const scanAfterOp = (afterOp: number, lineEnd: number, failClosedAttachedComment: boolean): number => {
    const rhs = skipInlineSpacesAndBlockComments(text, afterOp, lineEnd, curCtx.regionLimit);
    const rhsLe = rhs > lineEnd ? lineEndWithin(text, rhs, curCtx.regionLimit) : lineEnd;
    const isComment = rhs < rhsLe && ((text[rhs] === '/' && text[rhs + 1] === '/') || text[rhs] === '#');
    if (rhs >= rhsLe || isComment) {
      const nl = nextOperandLine(rhsLe, true, true);
      if (nl === null) return failClosedAttachedComment && isComment && rhs === afterOp ? rhsLe : -1;
      if (nl.crossedFence) curCtx = { ...curCtx, regionLimit: text.length, inFence: false, fenceCloseEnd: text.length, fenceBqDepth: 0 };
      const opEnd = scanExpressionOperand(curCtx, nl.pos, nl.lineEnd);
      return opEnd > nl.pos ? opEnd : -1;
    }
    const opEnd = scanExpressionOperand(curCtx, rhs, rhsLe);
    return opEnd > rhs ? opEnd : -1;
  };

  const scanMemberCall = (pos: number, le: number, requireName: boolean): number => {
    const ch = text[pos]!;
    let k = pos + (ch === '?' ? 2 : 1);
    while (k < le && /[A-Za-z0-9_$]/.test(text[k]!)) k += 1;
    if ((!requireName || k > pos + 1) && k < le && (text[k] === '(' || text[k] === '.' || text[k] === '[')) {
      const opEnd = scanExpressionOperand(curCtx, k, le);
      if (opEnd > k) return opEnd;
    }
    return -1;
  };

  let curLineEnd = lineEndWithin(text, end, curCtx.regionLimit);
  for (;;) {
    if (end > curLineEnd) curLineEnd = lineEndWithin(text, end, curCtx.regionLimit);
    const p = skipInlineSpacesAndBlockComments(text, end, curLineEnd, curCtx.regionLimit);
    if (p > curLineEnd) curLineEnd = lineEndWithin(text, p, curCtx.regionLimit);

    if (p < curLineEnd) {
      const ch = text[p]!;
      if (p > end && (curCtx.inFence || hasCode) && ((ch === '/' && text[p + 1] === '/') || ch === '#')) {
        // Fall through to check for next-line continuation after a trailing line comment.
      } else {
        if (p === end && ch === '/' && text[p + 1] === '/') {
          end = scanUnquotedAssignmentEnd(text, p, curLineEnd, notificationProse, curCtx.regionLimit, curCtx.fenceCloseEnd);
          continue;
        }
        if (ch === '.' || (ch === '?' && text[p + 1] === '.')) {
          const opEnd = scanMemberCall(p, curLineEnd, false);
          if (opEnd > p) { end = opEnd; continue; }
          if (p === end) { end = scanUnquotedAssignmentEnd(text, p, curLineEnd, notificationProse, curCtx.regionLimit, curCtx.fenceCloseEnd); continue; }
          break;
        }
        if (ch === '[' && p + 1 < curLineEnd && text[p + 1] !== ' ' && text[p + 1] !== '\t') {
          const b = scanBalancedGroupEnd(curCtx, p, '[');
          if (b.end > p) {
            end = b.end;
            if (end < lineEndWithin(text, end, curCtx.regionLimit) && text[end] === '(') end = scanBalancedGroupEnd(curCtx, end, '(').end;
            continue;
          }
        }
        if (ch === '(' && p === end) { end = scanBalancedGroupEnd(curCtx, p, '(').end; continue; }
        if (ch === '"' || ch === "'" || ch === '`' || PYTHON_STRING_PREFIX.test(text.slice(p, Math.min(p + 3, curLineEnd)))) {
          const opEnd = scanExpressionOperand(curCtx, p, curLineEnd);
          if (opEnd > p) { end = opEnd; continue; }
        }
        let opLen = 0;
        if (ch === '+' || ch === '?' || ch === ':' || ch === '%') opLen = (ch === '?' && text[p + 1] === '?') ? 2 : 1;
        else if ((ch === '|' && text[p + 1] === '|') || (ch === '&' && text[p + 1] === '&')) opLen = 2;
        else if (ch === '-' && text[p + 1] === 'f' && (p + 2 >= curLineEnd || text[p + 2] === ' ' || text[p + 2] === '\t')) opLen = 2;
        else if ((ch === 'o' || ch === 'O') && (text[p + 1] === 'r' || text[p + 1] === 'R') && p > end && (p + 2 >= curLineEnd || text[p + 2] === ' ' || text[p + 2] === '\t')) opLen = 2;
        if (opLen > 0) {
          const nextEnd = scanAfterOp(p + opLen, curLineEnd, true);
          if (nextEnd > end) { end = nextEnd; continue; }
        }
        break;
      }
    }

    if (!curCtx.inFence && !hasCode) break;
    const nl = nextOperandLine(curLineEnd, curCtx.inFence || hasCode, false);
    if (nl === null) break;
    const { pos: nPos, lineEnd: nEnd, indent: nIndent } = nl;
    const nCh = text[nPos]!;

    if (nCh === '.' || (nCh === '?' && text[nPos + 1] === '.')) {
      const opEnd = scanMemberCall(nPos, nEnd, true);
      if (opEnd > nPos) { end = opEnd; continue; }
      break;
    }
    // Computed member (`['concat']('sec')`): quoted key only, excluding shell `[ -z ... ]` and Markdown `[docs](url)`.
    if (nCh === '[' && (text[nPos + 1] === "'" || text[nPos + 1] === '"')) {
      const b = scanBalancedGroupEnd(curCtx, nPos, '[');
      if (b.closed && b.end < lineEndWithin(text, b.end, curCtx.regionLimit) && text[b.end] === '(') {
        end = scanBalancedGroupEnd(curCtx, b.end, '(').end;
        continue;
      }
      break;
    }
    const isBinaryNext =
      (nCh === '|' && text[nPos + 1] === '|')
      || (nCh === '?' && text[nPos + 1] === '?')
      || (nCh === '&' && text[nPos + 1] === '&')
      || ((nCh === '?' || nCh === ':') && (nPos + 1 >= nEnd || text[nPos + 1] === ' ' || text[nPos + 1] === '\t'));
    if (isBinaryNext) {
      const len = (nCh === '?' || nCh === ':') && text[nPos + 1] !== '?' ? 1 : 2;
      const nextEnd = scanAfterOp(nPos + len, nEnd, false);
      if (nextEnd > end) { end = nextEnd; continue; }
      break;
    }
    if (nCh === '+') {
      if (!curCtx.inFence && !isProsePlusContinuation(curCtx, nPos + 1, nEnd, headerIndent, nIndent)) break;
      const nextEnd = scanAfterOp(nPos + 1, nEnd, false);
      if (nextEnd > end) { end = nextEnd; continue; }
    }
    break;
  }
  return end;
}

function scanQuotedAssignment(ctx: ScanCtx, valueStart: number, quoteStart: number, headerLineStart: number, valueLineStart: number, lineEnd: number): ScannedValue {
  const { text, regionLimit, inFence, hasCodeContext, notificationProse, inlineCache } = ctx;
  const raw = scanQuotedRawEnd(ctx, quoteStart, lineEnd);
  if (!raw.closed) return sliceVal(text, valueStart, raw.end);
  const afterQuote = raw.end;

  if (!inFence && afterQuote < raw.closeLineEnd && text[afterQuote] === '`') {
    const closeLineStart = raw.closeLineEnd === lineEnd ? valueLineStart : lineStartAt(text, afterQuote);
    const closeTickEnd = closingInlineCodeSpanEnd(text, afterQuote, closeLineStart, raw.closeLineEnd, false, inlineCache);
    if (closeTickEnd > afterQuote) {
      const directlyAttached = closeTickEnd < raw.closeLineEnd && !' \t.,;)]}'.includes(text[closeTickEnd]!);
      if (directlyAttached || !ABSENT_ASSIGNMENT_VALUE.test(text.slice(valueStart, afterQuote))) {
        const tail = scanClosingInlineCodeAssignment(ctx, closeTickEnd, raw.closeLineEnd);
        if (tail.end > tail.start && (directlyAttached || !ABSENT_ASSIGNMENT_VALUE.test(tail.value))) return sliceVal(text, valueStart, tail.end);
      }
      return sliceVal(text, valueStart, afterQuote);
    }
  }

  const effCtx = afterQuote > regionLimit ? { ...ctx, regionLimit: text.length, inFence: false, fenceCloseEnd: text.length, fenceBqDepth: 0 } : ctx;
  const effLimit = effCtx.regionLimit;
  const allowComments = effCtx.inFence || hasCodeContext;
  if (isQuotedValueBoundary(text, afterQuote, raw.closeLineEnd, notificationProse, allowComments)) {
    const nextNonSpace = skipInlineSpacesAndBlockComments(text, afterQuote, raw.closeLineEnd, effLimit);
    if (!(nextNonSpace < raw.closeLineEnd && text[nextNonSpace] === ';')) {
      const ext = extendStructuredExpression(effCtx, afterQuote, headerLineStart, text[quoteStart] === '"' || text[quoteStart] === "'");
      if (ext > afterQuote) return sliceVal(text, valueStart, ext);
    }
    return sliceVal(text, valueStart, afterQuote);
  }

  const ext = extendStructuredExpression(effCtx, afterQuote, headerLineStart, effCtx.inFence);
  if (ext > afterQuote) {
    const extLe = lineEndWithin(text, ext, effLimit);
    if (!notificationProse && extLe === raw.closeLineEnd) {
      return sliceVal(text, valueStart, Math.max(ext, scanUnquotedAssignmentEnd(text, afterQuote, raw.closeLineEnd, false, effLimit, effCtx.fenceCloseEnd)));
    }
    if (isQuotedValueBoundary(text, ext, extLe, notificationProse, allowComments)) return sliceVal(text, valueStart, ext);
    if (!notificationProse || effCtx.inFence || hasCodeContext) {
      return sliceVal(text, valueStart, scanUnquotedAssignmentEnd(text, ext, extLe, notificationProse, effLimit, effCtx.fenceCloseEnd));
    }
  }

  const nextLineStart = nextLineStartAt(text, raw.closeLineEnd);
  if (!notificationProse || effCtx.inFence || (nextLineStart < effLimit && isMarkdownHeadingLine(text, nextLineStart, lineEndWithin(text, nextLineStart, effLimit)))) {
    return sliceVal(text, valueStart, scanUnquotedAssignmentEnd(text, afterQuote, raw.closeLineEnd, notificationProse, effLimit, effCtx.fenceCloseEnd));
  }
  return sliceVal(text, valueStart, scanUntilDigestBoundaryEnd(text, valueStart, raw.closeLineEnd, effLimit));
}

function scanNextLineContinuation(ctx: ScanCtx, start: number, headerLineStart: number, lineEnd: number): ScannedValue {
  const { text } = ctx;
  let curCtx = ctx;
  const empty: ScannedValue = { start, end: start, value: '' };
  let nextStart = nextLineStartAt(text, lineEnd);
  if (nextStart >= curCtx.regionLimit) {
    if (!curCtx.inFence || curCtx.fenceCloseEnd >= text.length) return empty;
    const af = afterFenceLineStart(text, curCtx.regionLimit, curCtx.fenceCloseEnd);
    if (af >= text.length) return empty;
    curCtx = { ...curCtx, regionLimit: text.length, inFence: false, fenceCloseEnd: text.length, fenceBqDepth: 0 };
    nextStart = af;
  }
  const nextEnd = lineEndWithin(text, nextStart, curCtx.regionLimit);
  if (isDigestBoundaryLine(text, nextStart, nextEnd)) return empty;
  const headerBase = ctx.fenceBqDepth > 0 ? stripBlockquotePrefix(text, headerLineStart, lineEnd, ctx.fenceBqDepth).pos : headerLineStart;
  const headerIndent = headerIndentWidth(text, headerBase, lineEnd, true);
  const nextBase = curCtx.fenceBqDepth > 0 ? stripBlockquotePrefix(text, nextStart, nextEnd, curCtx.fenceBqDepth).pos : nextStart;
  const nextIndent = lineIndentWidth(text, nextBase, nextEnd);
  const nextContent = nextBase + nextIndent;
  if (nextContent >= nextEnd) return empty;
  if (!curCtx.inFence && nextIndent <= headerIndent && isMarkdownHeadingLine(text, nextStart, nextEnd)) return empty;
  if (nextIndent <= headerIndent && SIBLING_KEY_LINE_PATTERN.test(text.slice(nextContent, nextEnd))) return empty;

  const firstLine = scanAssignmentValue(curCtx, nextContent, nextStart, nextStart, nextEnd);
  const firstChar = text[firstLine.start];
  const closedQuote = (firstChar === '"' || firstChar === "'" || firstChar === '`')
    && firstLine.value.length >= 2 && firstLine.value[firstLine.value.length - 1] === firstChar;
  if (firstLine.end > nextEnd || closedQuote || ABSENT_ASSIGNMENT_VALUE.test(firstLine.value) || nextIndent <= headerIndent) {
    return firstLine;
  }
  let end = firstLine.end;
  for (let pos = nextLineStartAt(text, nextEnd); pos < curCtx.regionLimit;) {
    const curEnd = lineEndWithin(text, pos, curCtx.regionLimit);
    if (isDigestBoundaryLine(text, pos, curEnd)) break;
    const curBase = curCtx.fenceBqDepth > 0 ? stripBlockquotePrefix(text, pos, curEnd, curCtx.fenceBqDepth).pos : pos;
    const curIndent = lineIndentWidth(text, curBase, curEnd);
    if (curBase + curIndent === curEnd || curIndent <= headerIndent) break;
    if (curIndent <= nextIndent && SIBLING_KEY_LINE_PATTERN.test(text.slice(curBase + curIndent, curEnd))) break;
    end = curEnd;
    pos = nextLineStartAt(text, curEnd);
  }
  return end === firstLine.end ? firstLine : sliceVal(text, firstLine.start, end);
}

function scanHtmlCommentEnd(ctx: ScanCtx, start: number): number {
  const { text, regionLimit, notificationProse, quoteState } = ctx;
  if (isSubstUnclosed(quoteState.u.html, start, regionLimit)) return -1;
  if (start >= quoteState.cachedHtmlCommentFrom && start + 4 <= quoteState.cachedHtmlCommentEnd && quoteState.cachedHtmlCommentEnd <= regionLimit) {
    return quoteState.cachedHtmlCommentEnd;
  }
  for (let i = start + 4; i + 2 < regionLimit;) {
    if (text[i] === '-' && text[i + 1] === '-' && text[i + 2] === '>') {
      quoteState.cachedHtmlCommentFrom = start;
      quoteState.cachedHtmlCommentEnd = i + 3;
      return i + 3;
    }
    if (notificationProse && (text[i] === '\n' || text[i] === '\r')) {
      const ns = stepLineBoundary(text, i, regionLimit, true, false);
      if (ns === -1) { recordSubstUnclosed(quoteState.u.html, start, i, true); return -1; }
      i = ns;
      continue;
    }
    i += 1;
  }
  recordSubstUnclosed(quoteState.u.html, start, regionLimit, regionLimit === text.length);
  return -1;
}

function scanClosingInlineCodeAssignment(ctx: ScanCtx, afterClose: number, lineEnd: number): ScannedValue {
  const { text, regionLimit, notificationProse, nextHeaderAtOrAfter, nextCurlAtOrAfter } = ctx;
  const empty: ScannedValue = { start: afterClose, end: afterClose, value: '' };
  let p = afterClose;
  let curLineEnd = Math.min(lineEnd, regionLimit);
  let skippedComment = false;

  for (;;) {
    let ws = p;
    while (ws < curLineEnd && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
    if (ws + 3 < regionLimit && text[ws] === '<' && text[ws + 1] === '!' && text[ws + 2] === '-' && text[ws + 3] === '-') {
      const cEnd = scanHtmlCommentEnd(ctx, ws);
      if (cEnd === -1) break;
      skippedComment = true;
      p = cEnd;
      if (p > curLineEnd) curLineEnd = lineEndWithin(text, p, regionLimit);
      continue;
    }
    break;
  }
  if (skippedComment) {
    while (p < curLineEnd && (text[p] === ' ' || text[p] === '\t')) p += 1;
    if (p >= curLineEnd) return empty;
  }
  if (p < curLineEnd && text[p] === ';') p += 1;
  while (p < curLineEnd && (text[p] === ' ' || text[p] === '\t')) p += 1;
  if (p >= curLineEnd) return empty;

  // Reject emphasis-only tail (`**`) and sentence-ending period (`. `).
  if (/^[*~_]+[ \t]*$/.test(text.slice(p, curLineEnd))) return empty;
  if (text[p] === '.' && (p + 1 >= curLineEnd || text[p + 1] === ' ' || text[p + 1] === '\t')) return empty;

  const nextHdr = nextHeaderAtOrAfter(p);
  if (nextHdr === p) return empty;

  const sameLineCap = (from: number, le: number, hdr: number): number => {
    let cap = hdr >= from && hdr < le ? hdr : le;
    const curlPos = nextCurlAtOrAfter(from);
    if (curlPos >= from && curlPos < cap) cap = curlPos;
    return cap;
  };

  // Atomic quoted value (`"..."`, `'...'`, `` `...` ``): never split by inner `curl`.
  const first = text[p]!;
  if (first === '"' || first === "'" || first === '`') {
    const raw = scanQuotedRawEnd(ctx, p, curLineEnd, true);
    let end = raw.end;
    if (raw.closed && end < raw.closeLineEnd && !' \t;,)]}'.includes(text[end]!)) {
      end = trimTrailingSpaces(text, p, sameLineCap(end, raw.closeLineEnd, nextHeaderAtOrAfter(end)));
    }
    return sliceVal(text, p, end);
  }

  // Unquoted trailing value: cap before next same-line secret/curl; preserve backslash continuations when uncapped.
  const boundary = sameLineCap(p, curLineEnd, nextHdr);
  if (boundary < curLineEnd) {
    const capped = trimTrailingSpaces(text, p, boundary);
    return capped <= p ? empty : sliceVal(text, p, capped);
  }
  return sliceVal(text, p, scanUnquotedAssignmentEnd(text, p, curLineEnd, notificationProse, regionLimit));
}

function finishStructuredAtom(ctx: ScanCtx, valueStart: number, atomEnd: number, headerLineStart: number, valueLineStart: number, clampedLineEnd: number): ScannedValue {
  const { text, notificationProse, inlineCache } = ctx;
  const effCtx = atomEnd > ctx.regionLimit ? { ...ctx, regionLimit: text.length, inFence: false, fenceCloseEnd: text.length, fenceBqDepth: 0 } : ctx;
  const effLimit = effCtx.regionLimit;
  const atomLe = lineEndWithin(text, atomEnd, effLimit);
  if (!effCtx.inFence && atomEnd < atomLe && text[atomEnd] === '`') {
    const closeEnd = closingInlineCodeSpanEnd(text, atomEnd, atomLe === clampedLineEnd ? valueLineStart : lineStartAt(text, atomEnd), atomLe, false, inlineCache);
    if (closeEnd > atomEnd) {
      return sliceVal(text, valueStart, closeEnd < atomLe && !' \t.,;)]}'.includes(text[closeEnd]!)
        ? scanUnquotedAssignmentEnd(text, closeEnd, atomLe, notificationProse, effLimit, effCtx.fenceCloseEnd)
        : atomEnd);
    }
  }
  const ext = extendStructuredExpression(effCtx, atomEnd, headerLineStart, true);
  const extLe = lineEndWithin(text, ext, effLimit);
  if (!effCtx.inFence && ext < extLe && text[ext] === '`' && closingInlineCodeSpanEnd(text, ext, extLe === clampedLineEnd ? valueLineStart : lineStartAt(text, ext), extLe, false, inlineCache) > ext) {
    return sliceVal(text, valueStart, ext);
  }
  if (isQuotedValueBoundary(text, ext, extLe, notificationProse, true)) return sliceVal(text, valueStart, ext);
  return sliceVal(text, valueStart, scanUnquotedAssignmentEnd(text, ext, extLe, notificationProse, effLimit, effCtx.fenceCloseEnd));
}

function scanShellSubstAssignment(ctx: ScanCtx, start: number, valueLineStart: number, clampedLineEnd: number): ScannedValue {
  const { text, regionLimit, inFence, fenceCloseEnd, hasCodeContext, notificationProse, quoteState, inlineCache } = ctx;
  let grp = scanDollarParenEnd(text, start + 1, regionLimit, inFence, quoteState.substState);
  let end = grp.end;
  let le = lineEndWithin(text, end, regionLimit);
  while (grp.closed && end < regionLimit) {
    if (end > le) le = lineEndWithin(text, end, regionLimit);
    if (end >= le) break;
    const ch = text[end]!;
    if (!inFence && ch === '`' && closingInlineCodeSpanEnd(text, end, le === clampedLineEnd ? valueLineStart : lineStartAt(text, end), le, false, inlineCache) > end) break;
    if (ch === '$' && end + 1 < le && text[end + 1] === '(') { grp = scanDollarParenEnd(text, end + 1, regionLimit, inFence, quoteState.substState); end = grp.end; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { const q = scanQuotedRawEnd(ctx, end, le); end = q.end; if (!q.closed) break; continue; }
    if (isQuotedValueBoundary(text, end, le, notificationProse, true)) break;
    if (ch === ' ' || ch === '\t') {
      let ws = end;
      while (ws < le && (text[ws] === ' ' || text[ws] === '\t')) ws += 1;
      if ((inFence || hasCodeContext) && ws < le && (text[ws] === '&' || text[ws] === '|' || text[ws] === ';')) break;
      end = scanUnquotedAssignmentEnd(text, end, le, notificationProse, regionLimit, fenceCloseEnd);
      break;
    }
    if (ch === '&' || ch === '|' || ch === ';') break;
    let k = end;
    let hitNext = false;
    while (k < le) {
      const c = text[k]!;
      if (c === '\\' && k + 1 < le) { k += 2; continue; }
      if ((c === '$' && k + 1 < le && text[k + 1] === '(') || c === '"' || c === "'" || c === '`') { hitNext = true; break; }
      if (c === ' ' || c === '\t' || c === ';' || c === '&' || c === '|') break;
      k += 1;
    }
    if (k > end && (hitNext || (k < le && (text[k] === ' ' || text[k] === '\t')))) { end = k; continue; }
    if (k < le && (text[k] === ';' || text[k] === '&' || text[k] === '|')) { end = k; break; }
    end = scanUnquotedAssignmentEnd(text, end, le, notificationProse, regionLimit, fenceCloseEnd);
    break;
  }
  return sliceVal(text, start, end);
}

function scanAssignmentValue(ctx: ScanCtx, start: number, headerLineStart: number, valueLineStart: number, lineEnd: number): ScannedValue {
  const { text, regionLimit, inFence, notificationProse, hasHtmlComments, inlineCache } = ctx;
  const clampedLineEnd = Math.min(lineEnd, regionLimit);
  if (start >= clampedLineEnd) {
    return notificationProse ? scanNextLineContinuation(ctx, start, headerLineStart, clampedLineEnd) : { start, end: start, value: '' };
  }
  const first = text[start]!;
  if (!notificationProse && first === '#' && start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) return { start, end: start, value: '' };
  if (notificationProse && (first === '|' || first === '>' || first === '&' || first === '!')) {
    const restOfLine = text.slice(start, clampedLineEnd);
    if (YAML_BLOCK_SCALAR_HEADER.test(restOfLine)) {
      const blockEnd = scanYamlBlockScalarEnd(text, headerLineStart, clampedLineEnd, true, regionLimit);
      if (blockEnd > clampedLineEnd) return sliceVal(text, start, blockEnd);
    } else if (YAML_NODE_PROPERTIES_ONLY_LINE.test(restOfLine)) {
      const cont = scanNextLineContinuation(ctx, clampedLineEnd, headerLineStart, clampedLineEnd);
      if (cont.end > clampedLineEnd) return sliceVal(text, start, cont.end);
    } else if (first === '&' || first === '!') {
      const qp = YAML_NODE_PROPERTIES_QUOTED_PREFIX.exec(restOfLine);
      if (qp !== null) return scanQuotedAssignment(ctx, start, start + qp[0].length, headerLineStart, valueLineStart, clampedLineEnd);
    }
  }
  if (first === '<' && hasHtmlComments && start + 3 < regionLimit && text[start + 1] === '!' && text[start + 2] === '-' && text[start + 3] === '-') {
    return scanClosingInlineCodeAssignment(ctx, start, clampedLineEnd);
  }
  if (first === '`' && !inFence) {
    const closeEnd = closingInlineCodeSpanEnd(text, start, valueLineStart, clampedLineEnd, false, inlineCache);
    if (closeEnd > start) return scanClosingInlineCodeAssignment(ctx, closeEnd, clampedLineEnd);
  }
  const pyPrefix = PYTHON_STRING_PREFIX.exec(text.slice(start, Math.min(start + 3, clampedLineEnd)));
  if (pyPrefix !== null) {
    const qStart = start + pyPrefix[0].length;
    if (qStart + 2 < regionLimit && text[qStart + 1] === text[qStart] && text[qStart + 2] === text[qStart]) {
      const tq = scanTripleQuotedEnd(ctx, qStart);
      return tq.closed ? finishStructuredAtom(ctx, start, tq.end, headerLineStart, valueLineStart, clampedLineEnd) : sliceVal(text, start, tq.end);
    }
    return scanQuotedAssignment({ ...ctx, hasCodeContext: true }, start, qStart, headerLineStart, valueLineStart, clampedLineEnd);
  }
  if ((first === '"' || first === "'") && start + 2 < regionLimit && text[start + 1] === first && text[start + 2] === first) {
    const tq = scanTripleQuotedEnd(ctx, start);
    return tq.closed ? finishStructuredAtom(ctx, start, tq.end, headerLineStart, valueLineStart, clampedLineEnd) : sliceVal(text, start, tq.end);
  }
  if (first === '(') {
    const grp = scanBalancedGroupEnd(ctx, start, '(');
    return grp.closed ? finishStructuredAtom(ctx, start, grp.end, headerLineStart, valueLineStart, clampedLineEnd) : sliceVal(text, start, grp.end);
  }
  if (first === '$' && start + 1 < clampedLineEnd && text[start + 1] === '(') return scanShellSubstAssignment(ctx, start, valueLineStart, clampedLineEnd);
  if (first === '"' || first === "'" || first === '`') {
    return scanQuotedAssignment(ctx, start, start, headerLineStart, valueLineStart, clampedLineEnd);
  }
  if (hasHtmlComments) {
    const qs = ctx.quoteState;
    while (qs.htmlCursorOpen !== -1 && qs.htmlCursorOpen < start) {
      if (qs.htmlCursorClose < qs.htmlCursorOpen) {
        const nc = text.indexOf('-->', qs.htmlCursorOpen + 4);
        qs.htmlCursorClose = nc === -1 ? text.length : nc + 3;
      }
      if (qs.htmlCursorClose > start) break;
      qs.htmlCursorOpen = text.indexOf('<!--', qs.htmlCursorClose);
    }
    if (qs.htmlCursorOpen !== -1 && qs.htmlCursorOpen < start && qs.htmlCursorClose > start) {
      const closeStart = qs.htmlCursorClose - 3;
      if (closeStart < clampedLineEnd && text.startsWith('-->', closeStart)) return sliceVal(text, start, trimTrailingSpaces(text, start, closeStart));
    }
  }
  return sliceVal(text, start, scanUnquotedAssignmentEnd(text, start, clampedLineEnd, notificationProse, regionLimit, ctx.fenceCloseEnd));
}

function collectAllHeaders(text: string, headerRegex: RegExp, ci: boolean, fences: readonly MarkdownFenceSpan[]): readonly AssignmentHeaderMatch[] {
  const headers: AssignmentHeaderMatch[] = [];
  let lineStart = 0;
  let lineEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = headerRegex.exec(text)) !== null) {
    const valueStart = m.index + m[0].length;
    if (valueStart > lineEnd) { lineStart = lineStartAt(text, valueStart); lineEnd = lineEndAt(text, valueStart); }
    headers.push({ headerStart: m.index, valueStart, headerLineStart: m.index >= lineStart ? lineStart : lineStartAt(text, m.index), isSubscript: false });
  }
  if (text.includes('os.environ') || text.includes('process.env')) {
    const subRe = buildEnvSubscriptRegex(ci);
    let subLs = 0;
    let subLe = -1;
    while ((m = subRe.exec(text)) !== null) {
      if (m.index > subLe) { subLs = lineStartAt(text, m.index); subLe = lineEndAt(text, m.index); }
      headers.push({ headerStart: m.index, valueStart: m.index + m[0].length, headerLineStart: subLs, isSubscript: true });
    }
  }
  for (const s of findSplitKeyHeaders(text, ci, fences)) headers.push(s);
  if (headers.length > 1) headers.sort((a, b) => a.headerStart - b.headerStart || b.valueStart - a.valueStart);
  return headers;
}

export function visitSecretAssignments(
  text: string,
  header: RegExp,
  notificationProse: boolean,
  onSecret: (valueStart: number, valueEnd: number) => boolean | void,
): void {
  const fences = scanMarkdownFences(text);
  const headers = collectAllHeaders(text, header, header.ignoreCase, fences);
  if (headers.length === 0) return;

  const hasHtmlComments = text.includes('<!--');
  const quoteState: QuoteScanState = {
    u: { double: mkUnclosed(), single: mkUnclosed(), backtick: mkUnclosed(), tripleDouble: mkUnclosed(), tripleSingle: mkUnclosed(), paren: mkUnclosed(), html: mkUnclosed(), tplBrace: mkUnclosed() },
    cachedHtmlCommentFrom: Infinity, cachedHtmlCommentEnd: -1,
    htmlCursorOpen: hasHtmlComments ? text.indexOf('<!--') : -1, htmlCursorClose: -1,
    substState: createSubstScanState(),
  };
  const inlineCache: InlineCodeLineCache = { lineStart: -1, spans: [] };
  const curlProbe = new RegExp(INLINE_CURL_BOUNDARY.source, 'gi');
  let cachedCurlPos = -1;
  const nextCurlAtOrAfter = (pos: number): number => {
    if (cachedCurlPos < pos) {
      curlProbe.lastIndex = pos;
      const m = curlProbe.exec(text);
      cachedCurlPos = m !== null ? m.index : text.length;
    }
    return cachedCurlPos;
  };

  let cursor = 0;
  let cachedLineStart = 0;
  let cachedLineEnd = -1;
  const deferredCovered: Array<{ start: number; end: number }> = [];
  let defIdx = 0;
  for (let idx = 0; idx < headers.length; idx += 1) {
    const h = headers[idx]!;
    if (h.headerStart < cursor) continue;
    while (defIdx < deferredCovered.length && deferredCovered[defIdx]!.end <= h.headerStart) defIdx += 1;
    if (defIdx < deferredCovered.length && h.headerStart >= deferredCovered[defIdx]!.start) continue;
    const fence = fenceAt(fences, h.headerStart);
    const inFence = fence !== null;
    const regionLimit = fence !== null ? fence.contentEnd : text.length;
    const fenceCloseEnd = fence !== null ? fence.closeEnd : text.length;
    const fenceBqDepth = fence !== null ? fence.bqDepth : 0;
    if (h.valueStart > cachedLineEnd) {
      cachedLineStart = lineStartAt(text, h.valueStart);
      cachedLineEnd = lineEndAt(text, h.valueStart);
    }
    const lineEnd = Math.min(cachedLineEnd, regionLimit);
    const hasCodeContext = h.isSubscript || inFence || JS_CODE_HEADER_PREFIX.test(text.slice(Math.max(h.headerLineStart, h.headerStart - 32), h.headerStart));

    const nextHeaderAtOrAfter = (pos: number): number => {
      let lo = idx + 1;
      let hi = headers.length - 1;
      let found = regionLimit;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const cand = headers[mid]!.headerStart;
        if (cand >= pos) { found = cand; hi = mid - 1; } else lo = mid + 1;
      }
      return found;
    };
    const hasInnerSecretHeader = (from: number, to: number): boolean => { const n = nextHeaderAtOrAfter(from); return n >= from && n < to; };
    const ctx: ScanCtx = {
      text, regionLimit, inFence, fenceCloseEnd, fenceBqDepth, hasCodeContext, notificationProse, hasHtmlComments, quoteState, inlineCache,
      nextHeaderAtOrAfter, hasInnerSecretHeader, nextCurlAtOrAfter,
    };
    const scanned = scanAssignmentValue(ctx, h.valueStart, h.headerLineStart, cachedLineStart, lineEnd);
    if (scanned.start > h.valueStart && hasInnerSecretHeader(h.valueStart, scanned.start)) {
      cursor = h.valueStart;
      if (scanned.end > scanned.start) deferredCovered.push({ start: scanned.start, end: scanned.end });
    } else {
      cursor = Math.max(scanned.end, h.valueStart);
    }
    if (scanned.value.length === 0 || ABSENT_ASSIGNMENT_VALUE.test(scanned.value)) continue;
    if (onSecret(scanned.start, scanned.end) === false) return;
  }
}

export function collectSecretAssignmentSpans(text: string, options: RedactSecretAssignmentsOptions = {}): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  visitSecretAssignments(text, buildAssignmentHeaderRegex(options), options.notificationProse === true, (start, end) => {
    spans.push({ start, end });
  });
  return spans;
}
