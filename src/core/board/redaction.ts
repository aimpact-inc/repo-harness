import { redactSecretAssignments, replaceSecrets } from '../security/secret-patterns';

const NETRC_KEYWORDS = new Set(['machine', 'default', 'login', 'user', 'account', 'macdef', 'password']);
const NETRC_DEFAULT_FOLLOWERS = new Set(['login', 'user', 'password', 'account', 'machine', 'macdef']);
const NETRC_ARG_KEYWORDS = new Set(['machine', 'login', 'user', 'account', 'macdef']);
const NETRC_ENTRY_KEYWORDS = new Set(['machine', 'default', 'login', 'account', 'password']);
const NETRC_OUTER_PROSE_PUNCT = new Set(['(', ')', '[', ']', '{', '}', '"', "'", ',', ';', '<', '>']);

function isHorizWs(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isLineBreak(ch: string): boolean {
  return ch === '\n' || ch === '\r';
}

const NETRC_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/u;
const NETRC_FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u;
const NETRC_LIST_MARKER_RE = /^[ ]{0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+/u;
const NETRC_SINGLE_QUOTE_MARKER_RE = /^[ ]{0,3}>[ \t]?/u;
const NETRC_ATX_HEADING_RE = /^#{1,6}[ \t]/u;
const NETRC_THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/u;
const NETRC_SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/u;
const NETRC_MARKDOWN_FENCE_LANGS = new Set(['', 'md', 'markdown', 'gfm', 'mdx', 'commonmark', 'mkd', 'mdown', 'mkdn', 'text', 'txt']);
const MAX_NETRC_MARKDOWN_FENCE_DEPTH = 8;

interface NetrcLineMeta {
  readonly start: number;
  readonly contentEnd: number;
  readonly eolEnd: number;
  readonly quotePrefixEnds: readonly number[];
  readonly maxQuoteDepth: number;
  readonly isBlankAtMaxDepth: boolean;
}

interface NetrcFenceMarker {
  readonly char: '`' | '~';
  readonly len: number;
  readonly info: string;
}

interface NetrcLexerState {
  inStanza: boolean;
  stanzaEndsAtEol: boolean;
  stanzaCrossedBlankLine: boolean;
  expectValue: 'none' | 'consume' | 'redact';
  pendingDefault: boolean;
  pendingEntryKeyword: boolean;
  atLineStart: boolean;
  afterColon: boolean;
  afterDelimiter: boolean;
  lineHasContent: boolean;
}

function createNetrcLexerState(): NetrcLexerState {
  return {
    inStanza: false,
    stanzaEndsAtEol: false,
    stanzaCrossedBlankLine: false,
    expectValue: 'none',
    pendingDefault: false,
    pendingEntryKeyword: false,
    atLineStart: true,
    afterColon: false,
    afterDelimiter: true,
    lineHasContent: false,
  };
}

function resetNetrcLexerState(state: NetrcLexerState): void {
  state.inStanza = false;
  state.stanzaEndsAtEol = false;
  state.stanzaCrossedBlankLine = false;
  state.expectValue = 'none';
  state.pendingDefault = false;
  state.pendingEntryKeyword = false;
}

function skipHorizWhitespace(text: string, start: number, limit = text.length): number {
  let j = start;
  while (j < limit && isHorizWs(text[j]!)) j++;
  return j;
}

function parseLineQuotePrefixEnds(text: string, start: number, contentEnd: number): readonly number[] {
  const ends = [0];
  let rel = 0;
  const maxRel = contentEnd - start;
  while (rel < maxRel) {
    let spaces = 0;
    while (spaces < 3 && rel + spaces < maxRel && text[start + rel + spaces] === ' ') {
      spaces++;
    }
    if (rel + spaces >= maxRel || text[start + rel + spaces] !== '>') break;
    rel += spaces + 1;
    if (rel < maxRel && isHorizWs(text[start + rel]!)) {
      rel++;
    }
    ends.push(rel);
  }
  return ends;
}

function splitNetrcLines(text: string): readonly NetrcLineMeta[] {
  const lines: NetrcLineMeta[] = [];
  let i = 0;
  while (i < text.length) {
    const start = i;
    while (i < text.length && !isLineBreak(text[i]!)) i++;
    const contentEnd = i;
    if (i < text.length) {
      i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
    }
    const quotePrefixEnds = parseLineQuotePrefixEnds(text, start, contentEnd);
    const maxQuoteDepth = quotePrefixEnds.length - 1;
    const contentStart = start + quotePrefixEnds[maxQuoteDepth]!;
    const isBlankAtMaxDepth = skipHorizWhitespace(text, contentStart, contentEnd) >= contentEnd;
    lines.push({ start, contentEnd, eolEnd: i, quotePrefixEnds, maxQuoteDepth, isBlankAtMaxDepth });
  }
  return lines;
}

function absLineStart(lines: readonly NetrcLineMeta[], lineIdx: number, depth: number): number {
  const line = lines[lineIdx]!;
  return line.start + line.quotePrefixEnds[depth]!;
}

function strippedLineText(text: string, lines: readonly NetrcLineMeta[], lineIdx: number, depth: number): string {
  return text.slice(absLineStart(lines, lineIdx, depth), lines[lineIdx]!.contentEnd);
}

function parseNetrcFenceOpen(line: string): NetrcFenceMarker | null {
  const match = NETRC_FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const fence = match[1]!;
  const char = fence[0] as '`' | '~';
  const info = match[2] ?? '';
  if (char === '`' && info.includes('`')) return null;
  return { char, len: fence.length, info };
}

function parseNetrcFenceClose(line: string): { readonly char: '`' | '~'; readonly len: number } | null {
  const match = NETRC_FENCE_CLOSE_RE.exec(line);
  if (match === null) return null;
  const fence = match[1]!;
  return { char: fence[0] as '`' | '~', len: fence.length };
}

function buildSegTree(values: readonly number[], combine: (left: number, right: number) => number): Int32Array {
  const n = values.length;
  const tree = new Int32Array(Math.max(1, 4 * n));
  if (n === 0) return tree;
  const build = (node: number, l: number, r: number): void => {
    if (r - l === 1) {
      tree[node] = values[l]!;
      return;
    }
    const mid = (l + r) >> 1;
    build(node * 2, l, mid);
    build(node * 2 + 1, mid, r);
    tree[node] = combine(tree[node * 2]!, tree[node * 2 + 1]!);
  };
  build(1, 0, n);
  return tree;
}

function findFirstInSegTree(
  tree: Int32Array,
  leafCount: number,
  ql: number,
  qr: number,
  matchesSubtree: (nodeValue: number) => boolean,
): number {
  if (ql >= qr || ql >= leafCount || qr <= 0) return -1;
  const search = (node: number, l: number, r: number): number => {
    if (r <= ql || l >= qr || !matchesSubtree(tree[node]!)) return -1;
    if (r - l === 1) return l;
    const mid = (l + r) >> 1;
    const left = search(node * 2, l, mid);
    return left !== -1 ? left : search(node * 2 + 1, mid, r);
  };
  return search(1, 0, leafCount);
}

function escapedAdvance(text: string, j: number): number {
  if (j + 1 >= text.length) return 1;
  return text[j + 1] === '\r' && text[j + 2] === '\n' ? 3 : 2;
}

function scanQuotedNetrcToken(
  text: string,
  start: number,
): { readonly end: number; readonly token: string } {
  let j = start + 1;
  while (j < text.length && text[j] !== '"' && !isLineBreak(text[j]!)) {
    if (text[j] === '\\') {
      j += escapedAdvance(text, j);
      continue;
    }
    j++;
  }
  if (j < text.length && text[j] === '"') j++;
  return { end: j, token: text.slice(start, j) };
}

function scanNetrcWordToken(text: string, start: number): { readonly end: number; readonly token: string; readonly quoted: boolean } {
  const ch = text[start];
  if (ch === '"') {
    let j = start + 1;
    const chars: string[] = [];
    while (j < text.length && text[j] !== '"' && !isLineBreak(text[j]!)) {
      if (text[j] === '\\' && j + 1 < text.length && !isLineBreak(text[j + 1]!)) {
        chars.push(text[j + 1]!);
        j += 2;
        continue;
      }
      chars.push(text[j]!);
      j++;
    }
    if (j < text.length && text[j] === '"') j++;
    return { end: j, token: chars.join(''), quoted: true };
  }
  if (ch === ':') {
    return { end: start + 1, token: ':', quoted: false };
  }
  if (ch === '`') {
    let j = start;
    while (j < text.length && text[j] === '`') j++;
    return { end: j, token: text.slice(start, j), quoted: false };
  }
  let j = start;
  const chars: string[] = [];
  while (j < text.length && !isHorizWs(text[j]!) && !isLineBreak(text[j]!) && text[j] !== ':' && text[j] !== '`') {
    if (text[j] === '\\' && j + 1 < text.length && !isLineBreak(text[j + 1]!)) {
      chars.push(text[j + 1]!);
      j += 2;
      continue;
    }
    chars.push(text[j]!);
    j++;
  }
  return { end: j, token: chars.join(''), quoted: false };
}

function tryScanQuotedEntryKeyword(
  text: string,
  start: number,
): { readonly end: number; readonly token: string; readonly quoted: true } | null {
  if (text[start] !== '"') return null;
  let j = start + 1;
  const chars: string[] = [];
  while (j < text.length) {
    const ch = text[j]!;
    if (ch === '"') {
      const decoded = chars.join('');
      return NETRC_ENTRY_KEYWORDS.has(decoded)
        ? { end: j + 1, token: decoded, quoted: true }
        : null;
    }
    if (isLineBreak(ch) || ch === '`') return null;
    if (ch === '\\') {
      if (j + 1 >= text.length || isLineBreak(text[j + 1]!)) return null;
      chars.push(text[j + 1]!);
      j += 2;
    } else {
      chars.push(ch);
      j++;
    }
    if (chars.length > 8) return null;
  }
  return null;
}

function scanOuterProseWordToken(text: string, start: number): { readonly end: number; readonly token: string } {
  let j = start;
  const chars: string[] = [];
  while (j < text.length) {
    const ch = text[j]!;
    if (isHorizWs(ch) || isLineBreak(ch) || ch === ':' || ch === '`' || NETRC_OUTER_PROSE_PUNCT.has(ch)) break;
    if (ch === '\\') {
      const next = text[j + 1];
      if (
        next !== undefined
        && !isLineBreak(next)
        && !isHorizWs(next)
        && next !== '`'
        && next !== ':'
        && !NETRC_OUTER_PROSE_PUNCT.has(next)
      ) {
        chars.push(next);
        j += 2;
        continue;
      }
      chars.push('\\');
      j++;
      continue;
    }
    chars.push(ch);
    j++;
  }
  return { end: j, token: chars.join('') };
}

function isStandalonePasswordSuffixValid(
  text: string,
  valueEnd: number,
  allowStanzaFollowers = false,
  wasQuoted = false,
): boolean {
  const after = skipHorizWhitespace(text, valueEnd);
  if (after >= text.length || isLineBreak(text[after]!)) return true;
  if (!wasQuoted && after === valueEnd) return false;
  if (text[after] === '#') return true;
  const next = scanNetrcWordToken(text, after);
  if (
    next.token !== 'login'
    && (!allowStanzaFollowers || (next.token !== 'user' && next.token !== 'password'))
    && next.token !== 'account'
    && next.token !== 'machine'
    && next.token !== 'default'
    && next.token !== 'macdef'
  ) {
    return false;
  }
  const afterKw = skipHorizWhitespace(text, next.end);
  return next.quoted || afterKw >= text.length || isLineBreak(text[afterKw]!) || afterKw > next.end;
}

function recordSegRedaction(
  redactions: Array<readonly [number, number]>,
  offsets: readonly number[],
  segStart: number,
  segEnd: number,
): void {
  if (segEnd > segStart) {
    redactions.push([offsets[segStart]!, offsets[segEnd - 1]! + 1]);
  }
}

interface OuterBacktickRun {
  readonly line: number;
  readonly absStart: number;
}

function buildOuterBacktickRuns(text: string, lines: readonly NetrcLineMeta[]): ReadonlyMap<number, readonly OuterBacktickRun[]> {
  const byLen = new Map<number, OuterBacktickRun[]>();
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    let p = absLineStart(lines, lineIdx, line.maxQuoteDepth);
    while (p < line.contentEnd) {
      if (text[p] !== '`') {
        p++;
        continue;
      }
      const start = p;
      while (p < line.contentEnd && text[p] === '`') p++;
      const runLen = p - start;
      let bucket = byLen.get(runLen);
      if (bucket === undefined) {
        bucket = [];
        byLen.set(runLen, bucket);
      }
      bucket.push({ line: lineIdx, absStart: start });
    }
  }
  return byLen;
}

interface FenceDepthRunCache {
  readonly runStart: number;
  readonly runEnd: number;
  readonly backtickTree: Int32Array;
  readonly tildeTree: Int32Array;
}

interface OuterTokenSpan {
  readonly startAbs: number;
  readonly endLine: number;
  readonly endCol: number;
  readonly endDepth: number;
  readonly nextDepth: number;
  readonly quoted: boolean;
}

function extractLinesRangeWithDepth(
  text: string,
  lines: readonly NetrcLineMeta[],
  startLine: number,
  endLine: number,
  depth: number,
): { readonly seg: string; readonly offsets: readonly number[] } {
  const chunks: string[] = [];
  const offsets: number[] = [];
  for (let lineIdx = startLine; lineIdx < endLine; lineIdx++) {
    const line = lines[lineIdx]!;
    const abs = absLineStart(lines, lineIdx, depth);
    chunks.push(text.slice(abs, line.eolEnd));
    for (let p = abs; p < line.eolEnd; p++) offsets.push(p);
  }
  return { seg: chunks.join(''), offsets };
}

function extractInlineSpanWithDepth(
  text: string,
  lines: readonly NetrcLineMeta[],
  startLine: number,
  startCol: number,
  closeLine: number,
  closeAbs: number,
  startDepth: number,
  contDepth = startDepth,
): { readonly seg: string; readonly offsets: readonly number[]; readonly closeDepth: number; readonly closeCol: number } {
  const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
  if (startLine === closeLine) {
    const offsets: number[] = [];
    for (let p = startAbs; p < closeAbs; p++) offsets.push(p);
    return {
      seg: text.slice(startAbs, closeAbs),
      offsets,
      closeDepth: startDepth,
      closeCol: closeAbs - absLineStart(lines, closeLine, startDepth),
    };
  }
  const chunks: string[] = [text.slice(startAbs, lines[startLine]!.eolEnd)];
  const offsets: number[] = [];
  for (let p = startAbs; p < lines[startLine]!.eolEnd; p++) offsets.push(p);
  let curDepth = contDepth;
  for (let lineIdx = startLine + 1; lineIdx < closeLine; lineIdx++) {
    curDepth = Math.min(curDepth, lines[lineIdx]!.maxQuoteDepth);
    const abs = absLineStart(lines, lineIdx, curDepth);
    chunks.push(text.slice(abs, lines[lineIdx]!.eolEnd));
    for (let p = abs; p < lines[lineIdx]!.eolEnd; p++) offsets.push(p);
  }
  curDepth = Math.min(curDepth, lines[closeLine]!.maxQuoteDepth);
  const finalAbsStart = absLineStart(lines, closeLine, curDepth);
  chunks.push(text.slice(finalAbsStart, closeAbs));
  for (let p = finalAbsStart; p < closeAbs; p++) offsets.push(p);
  return {
    seg: chunks.join(''),
    offsets,
    closeDepth: curDepth,
    closeCol: closeAbs - finalAbsStart,
  };
}

/** Unified single-pass line-aware `.netrc` scanner coordinating blockquote depth, continuation lines, paired fences, and inline code spans in sub-quadratic time. */
function scanNetrcOuter(
  text: string,
  redactions: Array<readonly [number, number]>,
  options: {
    readonly fenceDepth?: number;
    readonly allowBlankWrappedStandalone?: boolean;
    readonly parseMarkdownStructures?: boolean;
  } = {},
): void {
  const fenceDepth = options.fenceDepth ?? 0;
  const allowBlankWrappedStandalone = options.allowBlankWrappedStandalone ?? false;
  const parseMarkdownStructures = options.parseMarkdownStructures ?? true;
  const lines = splitNetrcLines(text);
  if (lines.length === 0) return;
  const lineCount = lines.length;
  const minDepthTree = parseMarkdownStructures
    ? buildSegTree(lines.map(line => line.maxQuoteDepth * 2), (a, b) => Math.min(a, b))
    : null;
  let nextBlankOrRise: Int32Array | null = null;
  if (parseMarkdownStructures) {
    nextBlankOrRise = new Int32Array(lineCount);
    nextBlankOrRise[lineCount - 1] = lineCount;
    for (let idx = lineCount - 2; idx >= 0; idx--) {
      const next = lines[idx + 1]!;
      nextBlankOrRise[idx] = (next.isBlankAtMaxDepth || next.maxQuoteDepth > lines[idx]!.maxQuoteDepth)
        ? idx + 1
        : nextBlankOrRise[idx + 1]!;
    }
  }
  const fenceCacheByDepth = parseMarkdownStructures ? new Map<number, FenceDepthRunCache>() : null;

  const findMatchingClosingFenceLine = (k: number, depth: number, open: NetrcFenceMarker): number => {
    if (minDepthTree === null || fenceCacheByDepth === null) return -1;
    let cache = fenceCacheByDepth.get(depth);
    if (cache === undefined || k < cache.runStart || k >= cache.runEnd) {
      const nextDrop = findFirstInSegTree(minDepthTree, lineCount, k + 1, lineCount, minWeight => minWeight < depth * 2);
      const runStart = k;
      const runEnd = nextDrop === -1 ? lineCount : nextDrop;
      const size = runEnd - runStart;
      const btVals = new Int32Array(size);
      const tildeVals = new Int32Array(size);
      for (let idx = 0; idx < size; idx++) {
        const lineIdx = runStart + idx;
        if (lines[lineIdx]!.maxQuoteDepth < depth) continue;
        const close = parseNetrcFenceClose(strippedLineText(text, lines, lineIdx, depth));
        if (close !== null) {
          if (close.char === '`') btVals[idx] = close.len;
          else tildeVals[idx] = close.len;
        }
      }
      cache = {
        runStart,
        runEnd,
        backtickTree: buildSegTree(Array.from(btVals), (a, b) => Math.max(a, b)),
        tildeTree: buildSegTree(Array.from(tildeVals), (a, b) => Math.max(a, b)),
      };
      fenceCacheByDepth.set(depth, cache);
    }
    const size = cache.runEnd - cache.runStart;
    const tree = open.char === '`' ? cache.backtickTree : cache.tildeTree;
    const relHit = findFirstInSegTree(tree, size, (k - cache.runStart) + 1, size, maxLen => maxLen >= open.len);
    return relHit === -1 ? -1 : cache.runStart + relHit;
  };

  const paragraphLimitLine = (lineIdx: number, depth: number): number => {
    if (nextBlankOrRise === null || lineIdx + 1 >= lineCount) return lineCount;
    const next = lines[lineIdx + 1]!;
    if (next.isBlankAtMaxDepth || next.maxQuoteDepth > depth) return lineIdx + 1;
    return nextBlankOrRise[lineIdx + 1]!;
  };

  const backtickRuns = parseMarkdownStructures ? buildOuterBacktickRuns(text, lines) : null;
  const backtickCursors = parseMarkdownStructures ? new Map<number, number>() : null;
  const findClosingBacktickRun = (lineIdx: number, openAbs: number, runLen: number, depth: number): OuterBacktickRun | null => {
    if (backtickRuns === null || backtickCursors === null) return null;
    const runs = backtickRuns.get(runLen);
    if (runs === undefined) return null;
    let c = backtickCursors.get(runLen) ?? 0;
    while (c < runs.length && runs[c]!.absStart < openAbs) c++;
    backtickCursors.set(runLen, c);
    if (c >= runs.length || runs[c]!.absStart !== openAbs || c + 1 >= runs.length) return null;
    const next = runs[c + 1]!;
    return next.line < paragraphLimitLine(lineIdx, depth) ? next : null;
  };

  const noCloseUntilLineByDepth = new Map<number, number>();
  const scanOuterDoubleQuotedValue = (
    startLine: number,
    startCol: number,
    startDepth: number,
    nextLineDepth: number,
  ): OuterTokenSpan => {
    const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
    const memoKey = (depth: number, lazy: boolean): number => (lazy ? -1 - depth : depth);
    const memoUntil = noCloseUntilLineByDepth.get(memoKey(startDepth, false)) ?? -1;
    if (startLine >= memoUntil) {
      let m = startLine;
      let c = startCol + 1;
      let curDepth = startDepth;
      let inLazyContinuation = false;
      let prevBlank = false;
      const visitedSegments: Array<readonly [number, number]> = [];
      while (m < lineCount) {
        const lineMeta = lines[m]!;
        if (m > startLine) {
          const baseDepth = m === startLine + 1 ? nextLineDepth : curDepth;
          if (inLazyContinuation && lineMeta.isBlankAtMaxDepth && lineMeta.maxQuoteDepth <= baseDepth) break;
          if (lineMeta.maxQuoteDepth < baseDepth) {
            if (prevBlank || lineMeta.isBlankAtMaxDepth) break;
            visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
            curDepth = lineMeta.maxQuoteDepth;
            inLazyContinuation = true;
            const memoM = noCloseUntilLineByDepth.get(memoKey(curDepth, true)) ?? -1;
            if (m < memoM) {
              curDepth = -1;
              break;
            }
          } else if (baseDepth !== curDepth) {
            visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
            curDepth = baseDepth;
            const memoM = noCloseUntilLineByDepth.get(memoKey(curDepth, inLazyContinuation)) ?? -1;
            if (m < memoM) {
              curDepth = -1;
              break;
            }
          }
        }
        const lineStr = strippedLineText(text, lines, m, curDepth);
        while (c < lineStr.length) {
          if (lineStr[c] === '"') {
            return {
              startAbs,
              endLine: m,
              endCol: c + 1,
              endDepth: curDepth,
              nextDepth: m === startLine ? nextLineDepth : curDepth,
              quoted: true,
            };
          }
          if (lineStr[c] === '\\') {
            if (c + 1 < lineStr.length) {
              c += 2;
              continue;
            }
            break;
          }
          c++;
        }
        prevBlank = skipHorizWhitespace(lineStr, 0) >= lineStr.length;
        m++;
        c = 0;
      }
      if (curDepth !== -1) {
        visitedSegments.push([memoKey(curDepth, inLazyContinuation), m]);
      }
      for (const [key, segEnd] of visitedSegments) {
        const prev = noCloseUntilLineByDepth.get(key) ?? -1;
        if (segEnd > prev) noCloseUntilLineByDepth.set(key, segEnd);
      }
    }
    const lineStr = strippedLineText(text, lines, startLine, startDepth);
    let j = startCol + 1;
    while (j < lineStr.length && lineStr[j] !== '"') {
      if (lineStr[j] === '\\') {
        j += lineStr[j + 1] === undefined ? 1 : 2;
        continue;
      }
      j++;
    }
    if (j < lineStr.length && lineStr[j] === '"') j++;
    return {
      startAbs,
      endLine: startLine,
      endCol: j,
      endDepth: startDepth,
      nextDepth: nextLineDepth,
      quoted: true,
    };
  };

  const scanOuterValueToken = (
    startLine: number,
    startCol: number,
    startDepth: number,
    nextLineDepth: number,
    allowMultiline: boolean,
  ): OuterTokenSpan => {
    const startLineStr = strippedLineText(text, lines, startLine, startDepth);
    const ch = startLineStr[startCol];
    if (ch === '"') {
      if (allowMultiline) return scanOuterDoubleQuotedValue(startLine, startCol, startDepth, nextLineDepth);
      const q = scanQuotedNetrcToken(startLineStr, startCol);
      return {
        startAbs: absLineStart(lines, startLine, startDepth) + startCol,
        endLine: startLine,
        endCol: q.end,
        endDepth: startDepth,
        nextDepth: nextLineDepth,
        quoted: true,
      };
    }
    const startAbs = absLineStart(lines, startLine, startDepth) + startCol;
    let m = startLine;
    let c = startCol;
    let curDepth = startDepth;
    while (true) {
      const lineStr = strippedLineText(text, lines, m, curDepth);
      let continued = false;
      while (c < lineStr.length && !isHorizWs(lineStr[c]!)) {
        if (lineStr[c] === '\\') {
          if (c + 1 < lineStr.length) {
            c += 2;
            continue;
          }
          if (lines[m]!.eolEnd > lines[m]!.contentEnd && m + 1 < lineCount) {
            const nextDepth = m === startLine ? nextLineDepth : curDepth;
            const nextMeta = lines[m + 1]!;
            const canContinue = nextMeta.maxQuoteDepth >= nextDepth
              || (!nextMeta.isBlankAtMaxDepth && skipHorizWhitespace(lineStr, 0) < lineStr.length);
            if (canContinue) {
              curDepth = nextMeta.maxQuoteDepth < nextDepth ? nextMeta.maxQuoteDepth : nextDepth;
              m++;
              c = 0;
              continued = true;
              break;
            }
          }
          c++;
          continue;
        }
        c++;
      }
      if (!continued) {
        return {
          startAbs,
          endLine: m,
          endCol: c,
          endDepth: curDepth,
          nextDepth: m === startLine ? nextLineDepth : curDepth,
          quoted: false,
        };
      }
    }
  };

  const state = createNetrcLexerState();
  const resetAll = () => resetNetrcLexerState(state);
  let activeQuoteDepth = 0;
  let previousLineWasBlank = true;
  let k = 0;

  const tryConsumePairedFence = (lineIdx: number, depth: number, candidate: string): boolean => {
    const open = parseNetrcFenceOpen(candidate);
    if (open === null) return false;
    const closeLine = findMatchingClosingFenceLine(lineIdx, depth, open);
    if (closeLine === -1) return false;
    resetAll();
    const { seg, offsets } = extractLinesRangeWithDepth(text, lines, lineIdx + 1, closeLine, depth);
    if (seg.length > 0) {
      const lang = open.info.trim().split(/\s+/u)[0]?.toLowerCase() ?? '';
      const recurseAsMarkdown = NETRC_MARKDOWN_FENCE_LANGS.has(lang) && fenceDepth < MAX_NETRC_MARKDOWN_FENCE_DEPTH;
      const innerRedactions: Array<readonly [number, number]> = [];
      scanNetrcOuter(seg, innerRedactions, {
        fenceDepth: fenceDepth + 1,
        parseMarkdownStructures: recurseAsMarkdown,
        allowBlankWrappedStandalone: !recurseAsMarkdown || lang === '' || lang === 'text' || lang === 'txt',
      });
      for (const [innerStart, innerEnd] of innerRedactions) {
        recordSegRedaction(redactions, offsets, innerStart, innerEnd);
      }
    }
    state.atLineStart = true;
    state.afterColon = false;
    state.afterDelimiter = true;
    state.lineHasContent = false;
    previousLineWasBlank = true;
    k = closeLine + 1;
    return true;
  };

  while (k < lineCount) {
    const isContinuation = state.expectValue !== 'none' || state.pendingEntryKeyword;
    const hasActiveStanza = state.inStanza || state.pendingDefault || isContinuation;
    const meta = lines[k]!;
    if (meta.maxQuoteDepth < activeQuoteDepth) {
      if (hasActiveStanza && !previousLineWasBlank && !meta.isBlankAtMaxDepth) {
        activeQuoteDepth = meta.maxQuoteDepth;
      } else {
        resetAll();
        activeQuoteDepth = meta.maxQuoteDepth;
      }
    } else if (meta.maxQuoteDepth > activeQuoteDepth && !isContinuation) {
      resetAll();
      activeQuoteDepth = meta.maxQuoteDepth;
    }

    let lineQuoteDepth = activeQuoteDepth;
    let col = 0;
    let lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
    let baseAbs = absLineStart(lines, k, lineQuoteDepth);

    if (parseMarkdownStructures && !isContinuation) {
      if (tryConsumePairedFence(k, activeQuoteDepth, lineStr)) continue;
      if (!hasActiveStanza || NETRC_LIST_MARKER_RE.test(lineStr)) {
        let matchedListMarker = false;
        while (true) {
          const listMatch = NETRC_LIST_MARKER_RE.exec(lineStr.slice(col));
          if (listMatch !== null) {
            col += listMatch[0].length;
            matchedListMarker = true;
            continue;
          }
          if (matchedListMarker) {
            const quoteMatch = NETRC_SINGLE_QUOTE_MARKER_RE.exec(lineStr.slice(col));
            if (quoteMatch !== null) {
              col += quoteMatch[0].length;
              activeQuoteDepth++;
              continue;
            }
          }
          break;
        }
        if (col > 0) {
          resetAll();
          state.atLineStart = true;
          state.afterDelimiter = true;
          if (tryConsumePairedFence(k, activeQuoteDepth, lineStr.slice(col))) continue;
        }
      }
    }

    const recordOuterSpan = (span: OuterTokenSpan) => {
      const endAbs = absLineStart(lines, span.endLine, span.endDepth) + span.endCol;
      if (endAbs > span.startAbs) {
        redactions.push([span.startAbs, endAbs]);
      }
    };

    const advanceToOuterSpanEnd = (span: OuterTokenSpan, startLineIdx: number) => {
      activeQuoteDepth = span.nextDepth;
      lineQuoteDepth = span.endDepth;
      const movedLines = span.endLine > startLineIdx;
      k = span.endLine;
      col = span.endCol;
      if (movedLines) {
        lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
        baseAbs = absLineStart(lines, k, lineQuoteDepth);
      }
      if (movedLines && col === 0) {
        state.lineHasContent = false;
        state.atLineStart = true;
      } else {
        state.lineHasContent = true;
        state.atLineStart = false;
      }
      state.afterColon = false;
      state.afterDelimiter = span.quoted;
    };

    const handleStanzaPasswordKeyword = (keywordWasQuoted: boolean) => {
      if (!state.stanzaCrossedBlankLine) {
        state.inStanza = true;
        state.stanzaEndsAtEol = false;
        state.expectValue = 'redact';
        return;
      }
      const valueStartCol = skipHorizWhitespace(lineStr, col);
      if (valueStartCol >= lineStr.length) {
        state.inStanza = true;
        state.stanzaEndsAtEol = false;
        state.stanzaCrossedBlankLine = false;
        state.expectValue = 'redact';
        return;
      }
      if (keywordWasQuoted || valueStartCol > col) {
        const span = scanOuterValueToken(k, valueStartCol, lineQuoteDepth, activeQuoteDepth, true);
        const endLineStr = span.endLine === k ? lineStr : strippedLineText(text, lines, span.endLine, span.endDepth);
        if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, true, span.quoted)) {
          recordOuterSpan(span);
          const startLineIdx = k;
          state.inStanza = true;
          state.stanzaEndsAtEol = false;
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'none';
          advanceToOuterSpanEnd(span, startLineIdx);
          return;
        }
      }
      resetAll();
    };

    while (col < lineStr.length) {
      const ch = lineStr[col]!;
      if (isHorizWs(ch)) {
        col = skipHorizWhitespace(lineStr, col);
        state.afterDelimiter = true;
        continue;
      }
      if (ch === '`' && !state.pendingEntryKeyword && state.expectValue === 'none') {
        resetAll();
        const openCol = col;
        const openAbs = baseAbs + openCol;
        while (col < lineStr.length && lineStr[col] === '`') col++;
        if (parseMarkdownStructures) {
          const runLen = col - openCol;
          const closeRun = findClosingBacktickRun(k, openAbs, runLen, activeQuoteDepth);
          if (closeRun !== null) {
            const { seg, offsets, closeDepth, closeCol } = extractInlineSpanWithDepth(
              text,
              lines,
              k,
              openCol + runLen,
              closeRun.line,
              closeRun.absStart,
              lineQuoteDepth,
              activeQuoteDepth,
            );
            if (seg.length > 0) {
              const innerRedactions: Array<readonly [number, number]> = [];
              scanNetrcOuter(seg, innerRedactions, {
                fenceDepth: fenceDepth + 1,
                parseMarkdownStructures: false,
                allowBlankWrappedStandalone: true,
              });
              for (const [innerStart, innerEnd] of innerRedactions) {
                recordSegRedaction(redactions, offsets, innerStart, innerEnd);
              }
            }
            if (closeRun.line > k) {
              activeQuoteDepth = closeDepth;
              lineQuoteDepth = closeDepth;
            }
            k = closeRun.line;
            col = closeCol + runLen;
            lineStr = strippedLineText(text, lines, k, lineQuoteDepth);
            baseAbs = absLineStart(lines, k, lineQuoteDepth);
          }
        }
        state.lineHasContent = true;
        state.atLineStart = false;
        state.afterDelimiter = true;
        state.afterColon = false;
        continue;
      }
      if (state.expectValue !== 'none' || state.pendingEntryKeyword) {
        if (state.expectValue !== 'none' && state.atLineStart && ch === '#') {
          const afterHashWs = skipHorizWhitespace(lineStr, col + 1);
          if (afterHashWs > col + 1 && afterHashWs < lineStr.length) {
            col = lineStr.length;
            state.lineHasContent = true;
            break;
          }
        }
        const startLineIdx = k;
        const span = scanOuterValueToken(k, col, lineQuoteDepth, activeQuoteDepth, state.expectValue !== 'none');
        const singleLineToken = span.endLine === startLineIdx ? lineStr.slice(col, span.endCol) : null;
        advanceToOuterSpanEnd(span, startLineIdx);
        if (state.expectValue === 'redact') {
          recordOuterSpan(span);
          state.expectValue = 'none';
        } else if (state.expectValue === 'consume') {
          state.expectValue = 'none';
        } else {
          state.pendingEntryKeyword = false;
          if (!span.quoted && singleLineToken !== null && NETRC_KEYWORDS.has(singleLineToken)) {
            resetAll();
          } else {
            state.inStanza = true;
          }
        }
        continue;
      }
      if (ch === '#' && state.afterDelimiter && (!parseMarkdownStructures || state.inStanza || state.pendingDefault)) {
        col = lineStr.length;
        state.lineHasContent = true;
        break;
      }
      let preScannedEntryKw: { readonly end: number; readonly token: string; readonly quoted: true } | null = null;
      if (!state.inStanza && !state.pendingDefault) {
        if (ch === ':') {
          col++;
          state.lineHasContent = true;
          state.atLineStart = false;
          state.afterColon = true;
          state.afterDelimiter = true;
          continue;
        }
        if (ch === '"') {
          preScannedEntryKw = tryScanQuotedEntryKeyword(lineStr, col);
        }
        if (preScannedEntryKw === null && NETRC_OUTER_PROSE_PUNCT.has(ch)) {
          col++;
          state.lineHasContent = true;
          state.atLineStart = false;
          state.afterColon = false;
          state.afterDelimiter = true;
          continue;
        }
      }
      const wasLineStart = state.atLineStart;
      const wasLineOrColon = state.atLineStart || state.afterColon;
      const wasBoundary = state.afterDelimiter;
      const tok = preScannedEntryKw !== null
        ? preScannedEntryKw
        : state.inStanza || state.pendingDefault
          ? scanNetrcWordToken(lineStr, col)
          : (() => {
            const word = scanOuterProseWordToken(lineStr, col);
            return { end: word.end, token: word.token, quoted: false };
          })();
      col = tok.end;
      state.lineHasContent = true;
      state.atLineStart = false;
      state.afterDelimiter = tok.quoted;
      if (!tok.quoted && tok.token === ':') {
        state.afterColon = true;
        state.afterDelimiter = true;
        continue;
      }
      state.afterColon = false;
      if (state.pendingDefault) {
        state.pendingDefault = false;
        if (tok.token.startsWith('#')) {
          state.pendingDefault = true;
          col = lineStr.length;
          break;
        }
        if (tok.token === 'default') {
          state.pendingDefault = true;
          state.stanzaCrossedBlankLine = false;
          continue;
        }
        if (tok.token === 'password') {
          handleStanzaPasswordKeyword(tok.quoted);
          continue;
        }
        if (NETRC_DEFAULT_FOLLOWERS.has(tok.token)) {
          state.inStanza = true;
          state.stanzaEndsAtEol = false;
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'consume';
          continue;
        }
        state.stanzaCrossedBlankLine = false;
      }
      if (state.inStanza) {
        if (tok.token.startsWith('#')) {
          col = lineStr.length;
          break;
        }
        if (tok.token === 'password') {
          handleStanzaPasswordKeyword(tok.quoted);
          continue;
        }
        if (NETRC_ARG_KEYWORDS.has(tok.token)) {
          state.stanzaCrossedBlankLine = false;
          state.expectValue = 'consume';
          continue;
        }
        if (tok.token === 'default') {
          state.stanzaCrossedBlankLine = false;
          continue;
        }
        resetAll();
        continue;
      }
      if (tok.token === 'machine' && wasBoundary) {
        state.inStanza = true;
        state.stanzaEndsAtEol = !wasLineOrColon;
        state.expectValue = 'consume';
      } else if (tok.token === 'default' && wasLineStart) {
        state.pendingDefault = true;
      } else if ((tok.token === 'login' || tok.token === 'account') && wasLineStart) {
        state.pendingEntryKeyword = true;
      } else if (tok.token === 'password' && wasLineStart) {
        const valueStartCol = skipHorizWhitespace(lineStr, col);
        if ((tok.quoted || valueStartCol > col) && valueStartCol < lineStr.length) {
          const span = scanOuterValueToken(k, valueStartCol, lineQuoteDepth, activeQuoteDepth, true);
          const endLineStr = span.endLine === k ? lineStr : strippedLineText(text, lines, span.endLine, span.endDepth);
          if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, false, span.quoted)) {
            recordOuterSpan(span);
            advanceToOuterSpanEnd(span, k);
          }
        } else if (valueStartCol >= lineStr.length) {
          let m = k + 1;
          let curDepth = activeQuoteDepth;
          let prevBlank = false;
          while (m < lineCount) {
            const lineMeta = lines[m]!;
            if (lineMeta.maxQuoteDepth < curDepth) {
              if (prevBlank || lineMeta.isBlankAtMaxDepth) break;
              curDepth = lineMeta.maxQuoteDepth;
            }
            const candLine = strippedLineText(text, lines, m, curDepth);
            const candCol = skipHorizWhitespace(candLine, 0);
            if (candCol >= candLine.length) {
              if (!allowBlankWrappedStandalone) break;
              prevBlank = true;
              m++;
              continue;
            }
            if (candLine[candCol] === '#') {
              const afterHashWs = skipHorizWhitespace(candLine, candCol + 1);
              if (afterHashWs > candCol + 1 && afterHashWs < candLine.length) {
                prevBlank = false;
                m++;
                continue;
              }
            }
            if (parseMarkdownStructures) {
              const openFence = parseNetrcFenceOpen(candLine);
              if (openFence !== null && findMatchingClosingFenceLine(m, curDepth, openFence) !== -1) break;
              if (
                NETRC_LIST_MARKER_RE.test(candLine)
                || NETRC_ATX_HEADING_RE.test(candLine.slice(candCol))
                || NETRC_THEMATIC_BREAK_RE.test(candLine)
                || NETRC_SETEXT_UNDERLINE_RE.test(candLine)
              ) {
                break;
              }
              if (m + 1 < lineCount && lines[m + 1]!.maxQuoteDepth >= curDepth) {
                const nextLine = strippedLineText(text, lines, m + 1, curDepth);
                if (NETRC_SETEXT_UNDERLINE_RE.test(nextLine)) break;
              }
            }
            const span = scanOuterValueToken(m, candCol, curDepth, curDepth, true);
            const endLineStr = span.endLine === m ? candLine : strippedLineText(text, lines, span.endLine, span.endDepth);
            if (isStandalonePasswordSuffixValid(endLineStr, span.endCol, false, span.quoted)) {
              recordOuterSpan(span);
              advanceToOuterSpanEnd(span, k);
            }
            break;
          }
        }
      }
    }

    previousLineWasBlank = !state.lineHasContent;
    if (lines[k]!.eolEnd > lines[k]!.contentEnd) {
      if (!state.lineHasContent) {
        if (state.expectValue !== 'none' || state.pendingEntryKeyword) {
          // Keep incomplete keyword/value expectations across blank lines.
        } else if (state.stanzaEndsAtEol) {
          resetAll();
        } else if (state.inStanza || state.pendingDefault) {
          state.stanzaCrossedBlankLine = true;
        }
      } else if (state.stanzaEndsAtEol) {
        resetAll();
      }
      state.atLineStart = true;
      state.afterColon = false;
      state.afterDelimiter = true;
      state.lineHasContent = false;
    }
    k++;
  }
}

/** Unified linear/sub-quadratic `.netrc` password redactor coordinating Markdown blockquotes, continuation lines, paired fences, inline code spans, and Python `_netrclex` parity. */
function redactNetrcPasswordFields(text: string): string {
  const redactions: Array<readonly [number, number]> = [];
  scanNetrcOuter(text, redactions);
  if (redactions.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of redactions) {
    parts.push(text.slice(cursor, start), '[REDACTED]');
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Redact credential assignments (including case-insensitive keys such as `demo_secret_*`), `.netrc` password fields, and secret token literals. */
export function redactReviewInputText(text: string): string {
  const redactedAssignments = redactSecretAssignments(text, {
    caseInsensitiveKeys: true,
    allowQuotedKeys: true,
    notificationProse: true,
  });
  return redactNetrcPasswordFields(replaceSecrets(redactedAssignments));
}
