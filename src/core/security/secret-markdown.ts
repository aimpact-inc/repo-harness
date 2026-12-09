import { lineEndAt, nextLineStartAt } from './secret-text-utils';

export interface MarkdownFenceSpan { readonly openStart: number; readonly contentStart: number; readonly contentEnd: number; readonly closeEnd: number; readonly bqDepth: number; }
export interface InlineCodeSpan { readonly openStart: number; readonly closeStart: number; readonly closeEnd: number; }
export interface InlineCodeLineCache { lineStart: number; spans: readonly InlineCodeSpan[]; }

export function stripBlockquotePrefix(text: string, lineStart: number, lineEnd: number, maxDepth = Infinity): { bqDepth: number; pos: number } {
  let bqDepth = 0;
  let i = lineStart;
  while (i < lineEnd && bqDepth < maxDepth) {
    let sp = 0;
    while (i + sp < lineEnd && text[i + sp] === ' ' && sp < 3) sp += 1;
    if (i + sp < lineEnd && text[i + sp] === '>') {
      bqDepth += 1;
      i += sp + 1;
      if (i < lineEnd && text[i] === ' ') i += 1;
      continue;
    }
    break;
  }
  return { bqDepth, pos: i };
}

function parseLineContainer(text: string, lineStart: number, lineEnd: number): { bqDepth: number; spaces: number; hasTab: boolean; pos: number } {
  const { bqDepth, pos: afterBq } = stripBlockquotePrefix(text, lineStart, lineEnd);
  let i = afterBq;
  let spaces = 0;
  let hasTab = false;
  while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) {
    if (text[i] === '\t') hasTab = true; else spaces += 1;
    i += 1;
  }
  return { bqDepth, spaces, hasTab, pos: i };
}

function listMarkerContentIndent(text: string, pos: number, lineEnd: number, spacesBefore: number): number | null {
  if (pos >= lineEnd) return null;
  const ch = text[pos]!;
  let after = -1;
  if (ch === '-' || ch === '*' || ch === '+') after = pos + 1;
  else if (ch >= '0' && ch <= '9') {
    let k = pos;
    while (k < lineEnd && text[k]! >= '0' && text[k]! <= '9' && k - pos < 9) k += 1;
    if (k < lineEnd && (text[k] === '.' || text[k] === ')')) after = k + 1;
  }
  if (after === -1 || after >= lineEnd || (text[after] !== ' ' && text[after] !== '\t')) return null;
  let s = after;
  while (s < lineEnd && text[s] === ' ') s += 1;
  return spacesBefore + (s - pos);
}

/** Single-pass CommonMark fenced code block scanner (O(N)) with container-relative indentation tracking. */
export function scanMarkdownFences(text: string): readonly MarkdownFenceSpan[] {
  if (!text.includes('```') && !text.includes('~~~')) return [];
  const fences: MarkdownFenceSpan[] = [];
  let listIndent = 0;
  let listBq = 0;
  let open: { openStart: number; contentStart: number; ch: '`' | '~'; len: number; bq: number; base: number } | null = null;

  for (let pos = 0; pos < text.length;) {
    const lineEnd = lineEndAt(text, pos);
    const nextPos = nextLineStartAt(text, lineEnd);
    const { bqDepth, spaces, hasTab, pos: content } = parseLineContainer(text, pos, lineEnd);

    if (open !== null) {
      if (bqDepth < open.bq) {
        fences.push({ openStart: open.openStart, contentStart: open.contentStart, contentEnd: pos, closeEnd: pos, bqDepth: open.bq });
        open = null;
      } else {
        if (bqDepth === open.bq && !hasTab && spaces >= open.base && spaces - open.base <= 3 && content < lineEnd && text[content] === open.ch) {
          let run = content;
          while (run < lineEnd && text[run] === open.ch) run += 1;
          let tail = run;
          while (tail < lineEnd && (text[tail] === ' ' || text[tail] === '\t')) tail += 1;
          if (run - content >= open.len && tail === lineEnd) {
            fences.push({ openStart: open.openStart, contentStart: open.contentStart, contentEnd: pos, closeEnd: lineEnd, bqDepth: open.bq });
            open = null;
          }
        }
        pos = nextPos;
        continue;
      }
    }
    if (content >= lineEnd) { pos = nextPos; continue; }
    if (bqDepth !== listBq || (!hasTab && spaces < listIndent)) { listIndent = 0; listBq = bqDepth; }
    const base = bqDepth === listBq ? listIndent : 0;
    if (!hasTab && spaces >= base && spaces - base <= 3) {
      const ch = text[content]!;
      if (ch === '`' || ch === '~') {
        let run = content;
        while (run < lineEnd && text[run] === ch) run += 1;
        const len = run - content;
        const info = len >= 3 ? text.slice(run, lineEnd) : '';
        if (len >= 3 && (ch === '~' || !info.includes('`'))) {
          open = { openStart: pos, contentStart: nextPos, ch, len, bq: bqDepth, base };
          pos = nextPos;
          continue;
        }
      }
      const listCol = listMarkerContentIndent(text, content, lineEnd, spaces);
      if (listCol !== null) { listIndent = listCol; listBq = bqDepth; }
    }
    pos = nextPos;
  }
  if (open !== null) {
    fences.push({ openStart: open.openStart, contentStart: open.contentStart, contentEnd: text.length, closeEnd: text.length, bqDepth: open.bq });
  }
  return fences;
}

export function fenceAt(fences: readonly MarkdownFenceSpan[], pos: number): MarkdownFenceSpan | null {
  let lo = 0;
  let hi = fences.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const f = fences[mid]!;
    if (pos < f.contentStart) hi = mid - 1;
    else if (pos >= f.contentEnd) lo = mid + 1;
    else return f;
  }
  return null;
}

export function isMarkdownHeadingLine(text: string, lineStart: number, lineEnd: number): boolean {
  let i = lineStart;
  while (i < lineEnd && i - lineStart < 3 && text[i] === ' ') i += 1;
  const hashStart = i;
  while (i < lineEnd && i - hashStart < 7 && text[i] === '#') i += 1;
  const hashes = i - hashStart;
  return hashes >= 1 && hashes <= 6 && (i === lineEnd || text[i] === ' ' || text[i] === '\t');
}

function scanInlineCodeSpansOnLine(text: string, lineStart: number, lineEnd: number): readonly InlineCodeSpan[] {
  const runs: Array<{ start: number; end: number; len: number }> = [];
  for (let i = lineStart; i < lineEnd;) {
    const ch = text[i]!;
    // Skip shell-quoted literal backticks (`'`'`, `"`"`, including word-attached `x'`'`).
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < lineEnd && text[j] === '`') j += 1;
      i = j > i + 1 && j < lineEnd && text[j] === ch ? j + 1 : i + 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < lineEnd && text[j] === '`') j += 1;
      runs.push({ start: i, end: j, len: j - i });
      i = j;
      continue;
    }
    i += 1;
  }
  if (runs.length < 2) return [];
  const nextByLen = new Map<number, number[]>();
  for (let idx = 0; idx < runs.length; idx += 1) {
    const b = nextByLen.get(runs[idx]!.len);
    if (b === undefined) nextByLen.set(runs[idx]!.len, [idx]); else b.push(idx);
  }
  const cursorByLen = new Map<number, number>();
  const spans: InlineCodeSpan[] = [];
  for (let idx = 0; idx < runs.length;) {
    const openRun = runs[idx]!;
    const bucket = nextByLen.get(openRun.len)!;
    let bPos = cursorByLen.get(openRun.len) ?? 0;
    while (bPos < bucket.length && bucket[bPos]! <= idx) bPos += 1;
    cursorByLen.set(openRun.len, bPos);
    if (bPos < bucket.length) {
      const closeIdx = bucket[bPos]!;
      spans.push({ openStart: openRun.start, closeStart: runs[closeIdx]!.start, closeEnd: runs[closeIdx]!.end });
      idx = closeIdx + 1;
    } else idx += 1;
  }
  return spans;
}

export function closingInlineCodeSpanEnd(text: string, pos: number, lineStart: number, lineEnd: number, inFence: boolean, cache?: InlineCodeLineCache): number {
  if (inFence || pos < lineStart || pos >= lineEnd || text[pos] !== '`') return -1;
  const spans = cache !== undefined && cache.lineStart === lineStart ? cache.spans : scanInlineCodeSpansOnLine(text, lineStart, lineEnd);
  if (cache !== undefined && cache.lineStart !== lineStart) { cache.lineStart = lineStart; cache.spans = spans; }
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = spans[mid]!;
    if (s.closeStart === pos) return s.closeEnd;
    if (s.closeStart < pos) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}
