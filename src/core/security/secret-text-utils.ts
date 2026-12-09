export interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement?: string;
}

const DIGEST_FIELD_PREFIX = /^   (?:Question|Recommendation|Default): /;
const DIGEST_STRUCTURAL_LINE = /^(?:   (?:Question|Recommendation|Default|Deadline|URL): |[1-9][0-9]*\. \[(?:high_security_uncertain|deployment_request|owner_question|blocking_hold|release_set_go)\] (?:parent|issue|PR) #[1-9][0-9]* \(parent #[1-9][0-9]*\)$|Reply in one message in the orchestrator or advisor pane\.)/;

/**
 * Apply redaction spans to `text` in one pass.
 * Handles already-sorted non-overlapping spans in O(K) without allocation overhead,
 * and sorts/merges overlapping spans deterministically when composed across scanners.
 */
export function applyRedactionSpans(
  text: string,
  spans: readonly RedactionSpan[],
  defaultReplacement = '[REDACTED]',
): string {
  if (spans.length === 0) return text;
  let ordered = true;
  let prevEnd = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i]!;
    if (s.start < 0 || s.end <= s.start || s.start < prevEnd || s.end > text.length) {
      ordered = false;
      break;
    }
    prevEnd = s.end;
  }
  if (ordered) {
    let out = '';
    let cursor = 0;
    for (let i = 0; i < spans.length; i += 1) {
      const s = spans[i]!;
      out += text.slice(cursor, s.start);
      out += s.replacement ?? defaultReplacement;
      cursor = s.end;
    }
    return out + text.slice(cursor);
  }
  const normalized = spans
    .filter(s => s.end > s.start && s.end > 0 && s.start < text.length)
    .map(s => ({
      start: Math.max(0, s.start),
      end: Math.min(text.length, s.end),
      replacement: s.replacement ?? defaultReplacement,
    }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  if (normalized.length === 0) return text;
  let out = '';
  let cursor = 0;
  let curStart = normalized[0]!.start;
  let curEnd = normalized[0]!.end;
  let curReplacement = normalized[0]!.replacement;
  for (let i = 1; i < normalized.length; i += 1) {
    const next = normalized[i]!;
    if (next.start < curEnd) {
      if (next.end > curEnd) curEnd = next.end;
      continue;
    }
    out += text.slice(cursor, curStart);
    out += curReplacement;
    cursor = curEnd;
    curStart = next.start;
    curEnd = next.end;
    curReplacement = next.replacement;
  }
  out += text.slice(cursor, curStart);
  out += curReplacement;
  return out + text.slice(curEnd);
}

export function lineStartAt(text: string, from: number): number {
  for (let i = from - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i + 1;
  }
  return 0;
}

export function lineEndAt(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return text.length;
}

export function lineEndWithin(text: string, from: number, limit: number): number {
  for (let i = from; i < limit; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return i;
  }
  return limit;
}

export function nextLineStartAt(text: string, lineEnd: number): number {
  if (lineEnd >= text.length) return text.length;
  if (text[lineEnd] === '\r' && text[lineEnd + 1] === '\n') return lineEnd + 2;
  return lineEnd + 1;
}

export function lineIndentWidth(text: string, lineStart: number, lineEnd: number): number {
  let i = lineStart;
  while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
  return i - lineStart;
}

export function endsWithUnescapedBackslash(text: string, lineStart: number, lineEnd: number): boolean {
  let backslashes = 0;
  for (let i = lineEnd - 1; i >= lineStart && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

export function isDigestBoundaryLine(text: string, lineStart: number, lineEnd: number): boolean {
  return DIGEST_STRUCTURAL_LINE.test(text.slice(lineStart, lineEnd));
}

export function headerIndentWidth(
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
