import { ABSENT_ASSIGNMENT_VALUE } from './secret-tokens';
import {
  endsWithUnescapedBackslash,
  isDigestBoundaryLine,
  lineEndWithin,
  lineStartAt,
  nextLineStartAt,
  type RedactionSpan,
} from './secret-text-utils';
import { fenceAt, isMarkdownHeadingLine, scanMarkdownFences } from './secret-markdown';

const CURL_COMMAND_START = /(?<![A-Za-z0-9_-])curl(?=[ \t])/gi;
const CURL_NOARG_SHORT_FLAG_CHAR = /[46#BfgGiIjJklLMnNOpqRsSvVZ]/;
const CURL_VALUE_LONG_FLAGS = ['--user', '--proxy-user', '--oauth2-bearer', '--cookie'] as const;

interface CurlQuoteIndex {
  readonly scopeEnd: number;
  readonly outerQuote: '"' | "'" | null;
  readonly lastDouble: number;
  readonly lastSingle: number;
  readonly lastEscDouble: number;
  readonly lastEscSingle: number;
}

interface SubstScanState {
  unclosedParenFrom: number;
  unclosedParenEnd: number;
  unclosedBacktickFrom: number;
  readonly closeMap: Map<number, number>;
}

interface DirectArgRange {
  readonly start: number;
  readonly end: number;
}

interface ScannedShellWord {
  readonly end: number;
  readonly lineEnd: number;
  readonly quoteIndex: CurlQuoteIndex;
  readonly decoded: string;
  readonly rawOffsets: readonly number[];
  readonly strippedDecoded: string;
  readonly strippedOffsets: readonly number[];
  readonly hasSubst: boolean;
  readonly hasLiteralBeforeSubst: boolean;
  readonly directRanges: readonly DirectArgRange[];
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

function nextContinuedLine(text: string, lineEnd: number, regionLimit: number): { start: number; end: number } | null {
  if (lineEnd >= regionLimit) return null;
  const start = nextLineStartAt(text, lineEnd);
  if (start >= regionLimit) return null;
  const end = lineEndWithin(text, start, regionLimit);
  return isDigestBoundaryLine(text, start, end) ? null : { start, end };
}

function parseHeredocDelimiter(text: string, from: number, lineEnd: number): { delim: string; stripTabs: boolean } | null {
  let i = from;
  const stripTabs = i < lineEnd && text[i] === '-';
  if (stripTabs) i += 1;
  while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
  let delim = '';
  let q: '"' | "'" | null = null;
  while (i < lineEnd) {
    const ch = text[i]!;
    if (q !== null) { if (ch === q) q = null; else delim += ch; i += 1; continue; }
    if (ch === '"' || ch === "'") { q = ch; i += 1; continue; }
    if (ch === '\\' && i + 1 < lineEnd) { delim += text[i + 1]!; i += 2; continue; }
    if (' \t;|&)<>\r\n'.includes(ch)) break;
    delim += ch;
    i += 1;
  }
  return delim.length > 0 ? { delim, stripTabs } : null;
}

function scanDollarParenEnd(
  text: string,
  openParenPos: number,
  regionLimit: number,
  inFence: boolean,
  state: SubstScanState,
): { readonly end: number; readonly closed: boolean } {
  const cached = state.closeMap.get(openParenPos);
  if (cached !== undefined && cached <= regionLimit) return { end: cached, closed: true };
  if (openParenPos >= state.unclosedParenFrom && state.unclosedParenEnd <= regionLimit && openParenPos <= state.unclosedParenEnd) {
    return { end: state.unclosedParenEnd, closed: false };
  }
  const stack: number[] = [openParenPos];
  let quote: '"' | "'" | null = null;
  let pendingHeredocs: Array<{ delim: string; stripTabs: boolean }> = [];
  for (let i = openParenPos + 1; i < regionLimit;) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') {
      const nextStart = Math.min(regionLimit, ch === '\r' && text[i + 1] === '\n' ? i + 2 : i + 1);
      if (nextStart < regionLimit) {
        const nextEnd = lineEndWithin(text, nextStart, regionLimit);
        if (isDigestBoundaryLine(text, nextStart, nextEnd) || (!inFence && isMarkdownHeadingLine(text, nextStart, nextEnd))) {
          if (openParenPos < state.unclosedParenFrom) {
            state.unclosedParenFrom = openParenPos;
            state.unclosedParenEnd = i;
          }
          return { end: i, closed: false };
        }
      }
      if (pendingHeredocs.length > 0 && quote === null) {
        let pos = nextStart;
        let hIdx = 0;
        while (pos < regionLimit && hIdx < pendingHeredocs.length) {
          const le = lineEndWithin(text, pos, regionLimit);
          if (isDigestBoundaryLine(text, pos, le)) break;
          const hd = pendingHeredocs[hIdx]!;
          let cmp = pos;
          if (hd.stripTabs) while (cmp < le && text[cmp] === '\t') cmp += 1;
          if (le - cmp === hd.delim.length && text.slice(cmp, le) === hd.delim) hIdx += 1;
          pos = Math.min(regionLimit, nextLineStartAt(text, le));
        }
        pendingHeredocs = [];
        i = pos;
        continue;
      }
      i = nextStart;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\' && i + 1 < regionLimit) i += 2;
      else {
        if (ch === quote) quote = null;
        i += 1;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < regionLimit) { i += 2; continue; }
    if (ch === '"' || ch === "'") { quote = ch; i += 1; continue; }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const hd = parseHeredocDelimiter(text, i + 2, lineEndWithin(text, i, regionLimit));
      if (hd !== null) pendingHeredocs.push(hd);
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') { stack.push(i + 1); i += 2; continue; }
    if (ch === '(') { stack.push(i); i += 1; continue; }
    if (ch === ')') {
      state.closeMap.set(stack.pop()!, i + 1);
      if (stack.length === 0) return { end: i + 1, closed: true };
    }
    i += 1;
  }
  let end = regionLimit;
  while (end > openParenPos && (text[end - 1] === '\n' || text[end - 1] === '\r')) end -= 1;
  if (openParenPos < state.unclosedParenFrom) {
    state.unclosedParenFrom = openParenPos;
    state.unclosedParenEnd = end;
  }
  return { end, closed: false };
}

function scanBacktickSubstEnd(text: string, openPos: number, regionLimit: number, state: SubstScanState): { readonly end: number; readonly closed: boolean } {
  if (openPos < state.unclosedBacktickFrom) {
    for (let i = openPos + 1; i < regionLimit;) {
      const ch = text[i]!;
      const nlPos = ch === '\\' && i + 1 < regionLimit && (text[i + 1] === '\n' || text[i + 1] === '\r') ? i + 1 : (ch === '\n' || ch === '\r' ? i : -1);
      if (nlPos !== -1) {
        const ns = Math.min(regionLimit, text[nlPos] === '\r' && text[nlPos + 1] === '\n' ? nlPos + 2 : nlPos + 1);
        if (ns < regionLimit && isDigestBoundaryLine(text, ns, lineEndWithin(text, ns, regionLimit))) return { end: nlPos, closed: false };
        i = ns;
        continue;
      }
      if (ch === '\\' && i + 1 < regionLimit) { i += 2; continue; }
      if (ch === '`') return { end: i + 1, closed: true };
      i += 1;
    }
    state.unclosedBacktickFrom = Math.min(state.unclosedBacktickFrom, openPos);
  }
  let end = regionLimit;
  while (end > openPos && (text[end - 1] === '\n' || text[end - 1] === '\r')) end -= 1;
  return { end, closed: false };
}

function scanAndDecodeShellWord(
  text: string,
  start: number,
  lineEnd: number,
  regionLimit: number,
  inFence: boolean,
  outerQuote: '"' | "'" | null,
  quoteIndex: CurlQuoteIndex,
  substState: SubstScanState,
  collectOffsets = true,
  allowBacktickSubst = false,
): ScannedShellWord {
  let decoded = '';
  const rawOffsets: number[] = [];
  let strippedDecoded = '';
  const strippedOffsets: number[] = [];
  let hasSubst = false;
  let hasLiteralBeforeSubst = false;
  const directRanges: DirectArgRange[] = [];
  let quote: '"' | "'" | null = null;
  let escapedQuote: '"' | "'" | null = null;
  let escapedQuoteOpenIdx = -1;
  let escapedQuoteDecodedPos = -1;
  let escapedQuoteContinued = false;
  let pendingQuoteStart: number | null = null;
  let curLineEnd = Math.min(lineEnd, regionLimit);
  let curQuoteIndex = quoteIndex;
  let i = start;

  const pushChar = (ch: string, rawPos: number): void => {
    decoded += ch;
    strippedDecoded += ch;
    if (collectOffsets) {
      const off = pendingQuoteStart ?? rawPos;
      rawOffsets.push(off);
      strippedOffsets.push(off);
    }
    pendingQuoteStart = null;
  };

  const tryContinueLine = (): 'continued' | 'boundary' | 'none' => {
    if (i + 1 !== curLineEnd || curLineEnd >= regionLimit) return 'none';
    const next = nextContinuedLine(text, curLineEnd, regionLimit);
    if (next === null) return 'boundary';
    curLineEnd = next.end;
    curQuoteIndex = buildCurlQuoteIndex(text, next.start, curLineEnd, outerQuote);
    i = next.start;
    return 'continued';
  };

  const jumpTo = (nextPos: number): void => {
    i = nextPos;
    if (i > curLineEnd) {
      curLineEnd = lineEndWithin(text, i, regionLimit);
      curQuoteIndex = i < curLineEnd && (outerQuote !== null || text[i] === '"' || text[i] === "'")
        ? buildCurlQuoteIndex(text, i, curLineEnd, outerQuote)
        : { scopeEnd: curLineEnd, outerQuote, lastDouble: -1, lastSingle: -1, lastEscDouble: -1, lastEscSingle: -1 };
    }
  };

  const consumeDollarSubst = (inDoubleQuote: boolean): void => {
    if (!hasSubst && decoded.length > 0) hasLiteralBeforeSubst = true;
    hasSubst = true;
    const isArith = text[i + 2] === '(';
    const res = scanDollarParenEnd(text, i + 1, regionLimit, inFence, substState);
    if (!isArith && !inDoubleQuote) {
      const innerStart = i + 2;
      const innerEnd = res.closed ? res.end - 1 : lineEndWithin(text, innerStart, res.end);
      if (innerEnd > innerStart) directRanges.push({ start: innerStart, end: innerEnd });
    }
    decoded += '$';
    if (collectOffsets) rawOffsets.push(pendingQuoteStart ?? i);
    pendingQuoteStart = null;
    jumpTo(res.end);
  };

  for (;;) {
    while (i < curLineEnd) {
      const ch = text[i]!;
      if (escapedQuote !== null) {
        if (ch === '\\') {
          if (i + 1 < curLineEnd) {
            const next = text[i + 1]!;
            if (next === escapedQuote) {
              escapedQuote = null;
              escapedQuoteOpenIdx = -1;
              escapedQuoteDecodedPos = -1;
              pendingQuoteStart = null;
            } else {
              pushChar(next, i);
            }
            i += 2;
            continue;
          }
          if (escapedQuote === '"') {
            const cont = tryContinueLine();
            if (cont === 'continued') { escapedQuoteContinued = true; continue; }
            if (cont === 'boundary') { pushChar(ch, i); i += 1; break; }
          }
        }
        if (escapedQuote === '"' && ch === '$' && i + 1 < curLineEnd && text[i + 1] === '(') {
          consumeDollarSubst(true);
          continue;
        }
        if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
        pushChar(ch, i);
        i += 1;
        continue;
      }
      if (quote !== null) {
        if (quote === '"' && ch === '\\') {
          if (i + 1 < curLineEnd) { pushChar(text[i + 1]!, i); i += 2; continue; }
          const cont = tryContinueLine();
          if (cont === 'continued') continue;
          if (cont === 'boundary') { pushChar(ch, i); i += 1; break; }
        }
        if (quote === '"' && ch === '$' && i + 1 < curLineEnd && text[i + 1] === '(') {
          consumeDollarSubst(true);
          continue;
        }
        if (ch === quote) { quote = null; pendingQuoteStart = null; i += 1; continue; }
        if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
        pushChar(ch, i);
        i += 1;
        continue;
      }
      if (isOuterQuoteTerminator(text, i, curLineEnd, outerQuote)) break;
      const escOpener = isEscapedQuoteOpener(text, i, curLineEnd, outerQuote, curQuoteIndex);
      if (escOpener !== null) {
        escapedQuote = escOpener;
        escapedQuoteOpenIdx = i;
        escapedQuoteDecodedPos = decoded.length;
        escapedQuoteContinued = false;
        if (pendingQuoteStart === null) pendingQuoteStart = i;
        i += 2;
        continue;
      }
      if (ch === '$' && i + 1 < curLineEnd && text[i + 1] === '(') { consumeDollarSubst(false); continue; }
      if (ch === '`' && allowBacktickSubst) {
        if (!hasSubst && decoded.length > 0) hasLiteralBeforeSubst = true;
        hasSubst = true;
        const res = scanBacktickSubstEnd(text, i, regionLimit, substState);
        decoded += '`';
        if (collectOffsets) rawOffsets.push(pendingQuoteStart ?? i);
        pendingQuoteStart = null;
        jumpTo(res.end);
        continue;
      }
      if (ch === '\\') {
        if (i + 1 < curLineEnd) { pushChar(text[i + 1]!, i); i += 2; continue; }
        const cont = tryContinueLine();
        if (cont === 'continued') continue;
        if (cont === 'boundary') { pushChar(ch, i); i += 1; break; }
      }
      if (ch === '"' || ch === "'") {
        if (isUncapturedEnclosingQuote(text, i, curLineEnd, ch, curQuoteIndex)) break;
        quote = ch;
        if (pendingQuoteStart === null) pendingQuoteStart = i;
        i += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === ';' || ch === '|' || ch === '`' || ch === '&' || ch === ')') break;
      pushChar(ch, i);
      i += 1;
    }
    if (quote === "'" && i === curLineEnd && curLineEnd < regionLimit) {
      const next = nextContinuedLine(text, curLineEnd, regionLimit);
      if (next === null) break;
      for (let k = curLineEnd; k < next.start; k += 1) pushChar(text[k]!, k);
      curLineEnd = next.end;
      curQuoteIndex = buildCurlQuoteIndex(text, next.start, curLineEnd, outerQuote);
      i = next.start;
      continue;
    }
    break;
  }

  if (escapedQuote !== null && escapedQuoteDecodedPos >= 0 && !escapedQuoteContinued && !endsWithUnescapedBackslash(text, escapedQuoteOpenIdx + 2, i)) {
    decoded = decoded.slice(0, escapedQuoteDecodedPos) + escapedQuote + decoded.slice(escapedQuoteDecodedPos);
    if (collectOffsets) rawOffsets.splice(escapedQuoteDecodedPos, 0, escapedQuoteOpenIdx);
  }
  return { end: i, lineEnd: curLineEnd, quoteIndex: curQuoteIndex, decoded, rawOffsets, strippedDecoded, strippedOffsets, hasSubst, hasLiteralBeforeSubst, directRanges };
}

function advanceCurlValueStart(text: string, pos: number, lineEnd: number, regionLimit: number): { valueStart: number; lineEnd: number } {
  let cur = pos;
  let curLineEnd = Math.min(lineEnd, regionLimit);
  for (;;) {
    while (cur < curLineEnd && (text[cur] === ' ' || text[cur] === '\t')) cur += 1;
    if (cur + 1 === curLineEnd && text[cur] === '\\') {
      const next = nextContinuedLine(text, curLineEnd, regionLimit);
      if (next === null) return { valueStart: cur, lineEnd: curLineEnd };
      cur = next.start;
      curLineEnd = next.end;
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
  if (k >= decoded.length || (decoded[k] !== 'u' && decoded[k] !== 'U' && decoded[k] !== 'b')) return null;
  const valueIdx = k + 1;
  if (valueIdx === decoded.length) return { kind: 'next_token' };
  return { kind: 'inline', valueStart: rawOffsets[valueIdx]!, decodedValue: decoded.slice(valueIdx) };
}

function scanCurlArgsInRange(
  text: string,
  argStart: number,
  initialLineEnd: number,
  regionLimit: number,
  inFence: boolean,
  outerQuote: '"' | "'" | null,
  initialQuoteIndex: CurlQuoteIndex | null,
  substState: SubstScanState,
  directArgsOut: DirectArgRange[] | null,
  onSecret: (valueStart: number, valueEnd: number) => boolean | void,
): { end: number; stopped: boolean; hasUnclosedQuote: boolean; quoteIndex: CurlQuoteIndex } {
  let i = argStart;
  let lineEnd = Math.min(initialLineEnd, regionLimit);
  let quoteIndex = initialQuoteIndex !== null && i < initialQuoteIndex.scopeEnd && initialQuoteIndex.outerQuote === outerQuote
    ? initialQuoteIndex
    : buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
  let hasUnclosedQuote = false;

  while (i < lineEnd) {
    while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
    if (i >= lineEnd) break;
    const ch = text[i]!;
    if (ch === '\\' && i + 1 === lineEnd) {
      const next = nextContinuedLine(text, lineEnd, regionLimit);
      if (next === null) break;
      i = next.start;
      lineEnd = next.end;
      quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === ')') break;
    if (ch === '`') {
      const bt = scanBacktickSubstEnd(text, i, regionLimit, substState);
      if (!bt.closed) break;
      i = bt.end;
      if (i > lineEnd) {
        lineEnd = lineEndWithin(text, i, regionLimit);
        quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);
      }
      continue;
    }
    if (isOuterQuoteTerminator(text, i, lineEnd, outerQuote)) break;
    if (outerQuote === null && (ch === '"' || ch === "'") && isUncapturedEnclosingQuote(text, i, lineEnd, ch, quoteIndex)) break;
    if (i >= quoteIndex.scopeEnd) quoteIndex = buildCurlQuoteIndex(text, i, lineEnd, outerQuote);

    const token = scanAndDecodeShellWord(text, i, lineEnd, regionLimit, inFence, outerQuote, quoteIndex, substState, true, true);
    lineEnd = token.lineEnd;
    quoteIndex = token.quoteIndex;
    if (token.end <= i) { i += 1; continue; }
    if (token.end === regionLimit && (text[i] === "'" || text[i] === '"') && text[token.end - 1] !== text[i]) hasUnclosedQuote = true;

    let matched = matchCurlAuthFlag(token.decoded, token.rawOffsets);
    if (matched === null && token.hasSubst && !token.hasLiteralBeforeSubst) {
      matched = matchCurlAuthFlag(token.strippedDecoded, token.strippedOffsets);
    }
    if (matched !== null) {
      if (matched.kind === 'inline') {
        i = token.end;
        if (matched.decodedValue.length > 0 && !ABSENT_ASSIGNMENT_VALUE.test(matched.decodedValue)) {
          if (onSecret(matched.valueStart, token.end) === false) return { end: i, stopped: true, hasUnclosedQuote, quoteIndex };
        }
        continue;
      }
      const nextVal = advanceCurlValueStart(text, token.end, lineEnd, regionLimit);
      if (nextVal.lineEnd !== lineEnd) {
        lineEnd = nextVal.lineEnd;
        quoteIndex = buildCurlQuoteIndex(text, nextVal.valueStart, lineEnd, outerQuote);
      }
      if (nextVal.valueStart < lineEnd) {
        const valCh = text[nextVal.valueStart]!;
        if (valCh === ';' || valCh === '|' || valCh === '&' || valCh === ')' || isOuterQuoteTerminator(text, nextVal.valueStart, lineEnd, outerQuote)) {
          i = nextVal.valueStart;
          continue;
        }
        if (nextVal.valueStart >= quoteIndex.scopeEnd) quoteIndex = buildCurlQuoteIndex(text, nextVal.valueStart, lineEnd, outerQuote);
        const val = scanAndDecodeShellWord(text, nextVal.valueStart, lineEnd, regionLimit, inFence, outerQuote, quoteIndex, substState, false, true);
        lineEnd = val.lineEnd;
        quoteIndex = val.quoteIndex;
        i = val.end;
        if (val.end > nextVal.valueStart && val.decoded.length > 0 && !ABSENT_ASSIGNMENT_VALUE.test(val.decoded)) {
          if (onSecret(nextVal.valueStart, val.end) === false) return { end: i, stopped: true, hasUnclosedQuote, quoteIndex };
        }
        continue;
      }
      i = nextVal.valueStart;
      continue;
    }
    if (directArgsOut !== null) for (const r of token.directRanges) directArgsOut.push(r);
    i = token.end;
  }
  return { end: i, stopped: false, hasUnclosedQuote, quoteIndex };
}

export function visitCurlBasicAuth(text: string, onSecret: (valueStart: number, valueEnd: number) => boolean | void): void {
  const fences = scanMarkdownFences(text);
  const substState: SubstScanState = { unclosedParenFrom: Infinity, unclosedParenEnd: text.length, unclosedBacktickFrom: Infinity, closeMap: new Map() };
  const directArgRanges: DirectArgRange[] = [];
  const curl = new RegExp(CURL_COMMAND_START.source, 'gi');
  let lineEnd = -1;
  let quoteLineStart = 0;
  let quoteLineEnd = -1;
  let quotePos = 0;
  let activeQuote: '"' | "'" | null = null;
  let cachedQuoteIndex: CurlQuoteIndex | null = null;
  let match: RegExpExecArray | null;

  while ((match = curl.exec(text)) !== null) {
    const fence = fenceAt(fences, match.index);
    const regionLimit = fence !== null ? fence.contentEnd : text.length;
    const argStart = match.index + match[0].length;
    if (argStart > lineEnd) {
      lineEnd = lineEndWithin(text, argStart, regionLimit);
      cachedQuoteIndex = null;
    }
    if (match.index > quoteLineEnd) {
      quoteLineStart = lineStartAt(text, match.index);
      quoteLineEnd = lineEnd;
      quotePos = quoteLineStart;
      activeQuote = null;
    }
    while (quotePos < match.index) {
      const qch = text[quotePos]!;
      if (qch === '\\' && quotePos + 1 < match.index && activeQuote !== "'") { quotePos += 2; continue; }
      if (activeQuote !== null) { if (qch === activeQuote) activeQuote = null; }
      else if (qch === '"') activeQuote = '"';
      else if (qch === "'" && (quotePos === quoteLineStart || !/[A-Za-z0-9_]/.test(text[quotePos - 1]!))) activeQuote = "'";
      quotePos += 1;
    }
    let lastRedactedEnd = argStart;
    const res = scanCurlArgsInRange(text, argStart, lineEnd, regionLimit, fence !== null, activeQuote, cachedQuoteIndex, substState, directArgRanges, (vs, ve) => {
      if (ve > lastRedactedEnd) lastRedactedEnd = ve;
      return onSecret(vs, ve);
    });
    cachedQuoteIndex = res.quoteIndex;
    if (res.stopped) return;
    curl.lastIndex = res.hasUnclosedQuote ? Math.max(res.end, argStart) : Math.max(lastRedactedEnd, argStart);
  }

  if (directArgRanges.length > 0) {
    directArgRanges.sort((a, b) => a.start - b.start || a.end - b.end);
    let scannedUpTo = 0;
    const probe = new RegExp(CURL_COMMAND_START.source, 'gi');
    let nextInnerCurl = -1;
    for (const item of directArgRanges) {
      let pos = Math.max(item.start, scannedUpTo);
      if (pos >= item.end) continue;
      if (nextInnerCurl < pos) {
        probe.lastIndex = pos;
        const m = probe.exec(text);
        nextInnerCurl = m !== null ? m.index : text.length;
      }
      const limit = Math.min(nextInnerCurl, item.end);
      const itemFence = fenceAt(fences, pos);
      while (pos < limit) {
        const res = scanCurlArgsInRange(text, pos, lineEndWithin(text, pos, limit), limit, itemFence !== null, null, null, substState, null, onSecret);
        if (res.stopped) return;
        pos = res.end > pos ? res.end : pos + 1;
        while (pos < limit && '\n\r;|&'.includes(text[pos]!)) pos += 1;
      }
      if (limit > scannedUpTo) scannedUpTo = limit;
    }
  }
}

export function collectCurlAuthSpans(text: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  visitCurlBasicAuth(text, (start, end) => { spans.push({ start, end }); });
  return spans;
}
