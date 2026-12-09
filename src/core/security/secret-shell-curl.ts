import { ABSENT_ASSIGNMENT_VALUE } from './secret-tokens';
import {
  endsWithUnescapedBackslash,
  isDigestBoundaryLine,
  lineEndAt,
  lineEndWithin,
  lineStartAt,
  nextLineStartAt,
  type RedactionSpan,
} from './secret-text-utils';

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
  for (;;) {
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
    if (quote === "'" && i === curLineEnd && curLineEnd < text.length) {
      const nextStart = nextLineStartAt(text, curLineEnd);
      const nextEnd = lineEndAt(text, nextStart);
      if (isDigestBoundaryLine(text, nextStart, nextEnd)) break;
      curLineEnd = nextEnd;
      curQuoteIndex = buildCurlQuoteIndex(text, nextStart, curLineEnd, outerQuote);
      i = nextStart;
      continue;
    }
    break;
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
    if (quote === "'" && i === curLineEnd && curLineEnd < end) {
      const nextStart = Math.min(end, nextLineStartAt(text, curLineEnd));
      for (let k = curLineEnd; k < nextStart; k += 1) {
        decoded += text[k]!;
        rawOffsets.push(pendingQuoteStart ?? k);
        pendingQuoteStart = null;
      }
      i = nextStart;
      curLineEnd = lineEndWithin(text, nextStart, end);
      curQuoteIndex = buildCurlQuoteIndex(text, nextStart, curLineEnd, outerQuote);
      continue;
    }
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
  if (k >= decoded.length || (decoded[k] !== 'u' && decoded[k] !== 'U' && decoded[k] !== 'b')) return null;
  const valueIdx = k + 1;
  if (valueIdx === decoded.length) return { kind: 'next_token' };
  return { kind: 'inline', valueStart: rawOffsets[valueIdx]!, decodedValue: decoded.slice(valueIdx) };
}

export function visitCurlBasicAuth(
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

export function collectCurlAuthSpans(text: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  visitCurlBasicAuth(text, (start, end) => {
    spans.push({ start, end });
  });
  return spans;
}
