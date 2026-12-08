import type { Nodes, Paragraph } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { sha256Hex } from '../evidence/sha256';
import { planOrderUnits, type PlanBlockV3 } from './plan-block';
import { redactReviewInputText } from './review';
import type { BoardTier } from './review-rules';
import type { RoutingClass } from './seats-settings';
import {
  BOUNDARY_QUESTION_HEADER,
  DECISION_HEADER,
  WRITE_ACCESS,
  commentId,
  field,
  parseDecisionComment,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from './source';
import { ABSENT_ASSIGNMENT_VALUE, isSecretFieldName } from '../security/secret-patterns';

const DISPATCH_INPUT_MARKER = /^<!-- repo-harness-dispatch-input:v1 issue=(?<issue>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;
export const SCOPE_CHANGE_HEADER = 'repo-harness scope change';

export const DEEP_EXECUTION_MODE_LINE =
  'Execution mode: deep (Tier S) — own exploration, root-cause tracing, and convergence within the declared boundaries and acceptance checks.';

export const FAST_EXECUTION_MODE_LINE =
  'Execution mode: fast (bounded) — follow the locked boundaries and skeleton literally, run the declared verification command, and stop with a boundary question on any unclosed design branch.';

/** Tier-aware execution framing appended to the initial worker dispatch packet. */
export function dispatchExecutionModeLine(routeClass: RoutingClass): string {
  switch (routeClass) {
    case 'important_deep':
    case 'simple_deep':
      return DEEP_EXECUTION_MODE_LINE;
    case 'important_fast':
    case 'simple_fast':
    case 'frontend':
      return FAST_EXECUTION_MODE_LINE;
  }
}

export function dispatchInputRelativePath(leadIssue: number): string {
  return `.repo-harness/dispatch-input/${leadIssue}.md`;
}

/** Prefix dispatch-input packets with an integrity-bound ownership marker so existing user/edited files are never overwritten. */
export function withDispatchInputOwnershipMarker(leadIssue: number, body: string): string {
  const normalizedBody = body.replace(/\r\n/gu, '\n');
  return `<!-- repo-harness-dispatch-input:v1 issue=${leadIssue} sha256=${sha256Hex(normalizedBody)} -->\n${normalizedBody}`;
}

/** True only when `content` carries a matching `repo-harness-dispatch-input:v1` header whose SHA-256 matches lines 2..end verbatim. */
export function isHarnessOwnedDispatchInput(content: string, leadIssue: number): boolean {
  const normalized = content.replace(/\r\n/gu, '\n');
  const newline = normalized.indexOf('\n');
  if (newline === -1) return false;
  const match = DISPATCH_INPUT_MARKER.exec(normalized.slice(0, newline));
  if (match === null) return false;
  const body = normalized.slice(newline + 1);
  return Number(match.groups?.issue) === leadIssue && match.groups?.sha === sha256Hex(body);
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

function isSecretAssignmentKey(rawKey: string): boolean {
  const trimmed = rawKey.replace(/[:=]$/u, '').trim();
  return isSecretFieldName(trimmed) || MULTI_WORD_SECRET_LABEL_EXACT.test(trimmed);
}

function makeMaskSentinelPrefix(text: string): string {
  let salt = 0;
  let prefix = '\uE000RHMASK0_';
  while (text.includes(prefix)) {
    salt += 1;
    prefix = `\uE000RHMASK${salt}_`;
  }
  return prefix;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function restoreMaskSentinels(text: string, prefix: string, replacements: readonly string[]): string {
  if (replacements.length === 0) return text;
  const pattern = new RegExp(`${escapeRegExp(prefix)}(\\d+)\uE001`, 'gu');
  return text.replace(pattern, (_match, indexText: string) => replacements[Number(indexText)] ?? '');
}

function hasUnclosedQuote(line: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"') {
      quote = '"';
    } else if (ch === "'" && (i === 0 || !/[A-Za-z0-9_]/u.test(line[i - 1]!))) {
      quote = "'";
    }
  }
  return quote !== null;
}

function scanClosedSingleLineQuote(line: string, openIndex: number): number {
  const quote = line[openIndex];
  if (quote !== '"' && quote !== "'") return -1;
  for (let i = openIndex + 1; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '$' && (line[i + 1] === '(' || line[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(line, i + 2, line[i + 1] === '(' ? ')' : '}');
      if (nestedEnd === -1) return -1;
      i = nestedEnd - 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function isProseTokenBoundary(line: string, index: number, enclosingQuote?: '"' | "'"): boolean {
  if (index >= line.length) return true;
  const ch = line[index]!;
  if (
    ch === ' ' || ch === '\t' || ch === '`' || ch === ';' || ch === ',' || ch === ')' || ch === ']' || ch === '}'
    || ch === '&' || ch === '|' || ch === '<' || ch === '>'
  ) {
    return true;
  }
  if (
    (ch === '.' || ch === '!' || ch === '?')
    && (index + 1 >= line.length || line[index + 1] === ' ' || line[index + 1] === '\t' || line[index + 1] === '`')
  ) {
    return true;
  }
  if (enclosingQuote !== undefined && ch === enclosingQuote && isProseTokenBoundary(line, index + 1)) {
    return true;
  }
  return false;
}

function scanAdjacentSingleLineValueEnd(line: string, start: number, outerQuote: '"' | "'"): number {
  let i = start;
  while (i < line.length) {
    if (isProseTokenBoundary(line, i, outerQuote)) return i;
    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      const close = scanClosedSingleLineQuote(line, i);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * Redact one source field (issue body, title, comment, hold reason, or metadata) using the shared
 * `redactReviewInputText` pipeline (assignments, token literals, curl auth, and `.netrc` passwords)
 * while preserving trailing commands/prose after single-line closed quoted assignments.
 */
export function redactDispatchInputText(text: string): string {
  if (text === '') return '';
  const prefix = makeMaskSentinelPrefix(text);
  const replacements: string[] = [];
  const lineParts: string[] = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const lf = text.indexOf('\n', lineStart);
    const rawLineEnd = lf === -1 ? text.length : lf;
    const hasCr = rawLineEnd > lineStart && text[rawLineEnd - 1] === '\r';
    const contentEnd = hasCr ? rawLineEnd - 1 : rawLineEnd;
    const line = text.slice(lineStart, contentEnd);
    const eol = lf === -1 ? '' : text.slice(contentEnd, lf + 1);

    if (line !== '' && (line.includes('"') || line.includes("'")) && !hasUnclosedQuote(line)) {
      const header = new RegExp(INLINE_QUOTED_ASSIGN_HEADER.source, INLINE_QUOTED_ASSIGN_HEADER.flags);
      let out = '';
      let cursor = 0;
      let match: RegExpExecArray | null;
      while ((match = header.exec(line)) !== null) {
        const keyText = match[2] ?? match[4] ?? match[5] ?? '';
        if (!isSecretAssignmentKey(keyText)) continue;
        const valueStart = match.index + match[0].length;
        const quote = line[valueStart] as '"' | "'";
        const closeIndex = scanClosedSingleLineQuote(line, valueStart);
        if (closeIndex === -1) continue;
        const oppositeQuote: '"' | "'" = quote === '"' ? "'" : '"';
        const valueEnd = isProseTokenBoundary(line, closeIndex + 1, oppositeQuote)
          ? closeIndex + 1
          : scanAdjacentSingleLineValueEnd(line, closeIndex + 1, oppositeQuote);
        if (valueEnd === -1 || /^[ \t]*\+/u.test(line.slice(valueEnd))) continue;

        const rawValue = line.slice(valueStart, valueEnd);
        const replacement = ABSENT_ASSIGNMENT_VALUE.test(rawValue)
          ? line.slice(match.index, valueEnd)
          : `${match[0]}[REDACTED]`;
        const sentinel = `${prefix}${replacements.length}\uE001`;
        replacements.push(replacement);
        out += line.slice(cursor, match.index) + sentinel;
        cursor = valueEnd;
        header.lastIndex = valueEnd;
      }
      lineParts.push(cursor === 0 ? line : out + line.slice(cursor), eol);
    } else {
      lineParts.push(line, eol);
    }

    if (lf === -1) break;
    lineStart = lf + 1;
  }

  const substituted = replacements.length === 0 ? text : lineParts.join('');
  return restoreMaskSentinels(redactReviewInputText(substituted), prefix, replacements);
}

function isShellSeparator(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
    || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '<' || ch === '>';
}

const SHELL_COMMAND_KEYWORDS = new Set(['then', 'do', 'else', 'elif', '{', 'in']);

function scanShellQuotedSegment(command: string, start: number, nesting: number): number {
  const isAnsiSingle = command[start] === '$' && command[start + 1] === "'";
  const quote = isAnsiSingle ? "'" : (command[start] as '"' | "'" | '`');
  const allowsEscape = isAnsiSingle || quote === '"' || quote === '`';
  let i = isAnsiSingle ? start + 2 : start + 1;
  while (i < command.length) {
    const cur = command[i]!;
    if (allowsEscape && cur === '\\' && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (quote === '"' && !isAnsiSingle && cur === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(command, i + 2, command[i + 1] === '(' ? ')' : '}', nesting + 1);
      if (nestedEnd === -1) return -1;
      i = nestedEnd;
      continue;
    }
    if (cur === quote) return i + 1;
    i += 1;
  }
  return -1;
}

function scanBalancedShellGroup(command: string, start: number, closeChar: ')' | '}', nesting = 0): number {
  if (nesting > 64) return -1;
  const openChar = closeChar === ')' ? '(' : '{';
  let depth = 1;
  let caseDepth = 0;
  let atCommandStart = closeChar === ')';
  let i = start;
  while (i < command.length) {
    const ch = command[i]!;
    if (closeChar === ')' && ch === '#' && (i === start || /[\s;&|(]/u.test(command[i - 1]!))) {
      const nl = command.indexOf('\n', i + 1);
      if (nl === -1) return -1;
      i = nl + 1;
      atCommandStart = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 2;
      atCommandStart = false;
      continue;
    }
    if ((ch === '$' && command[i + 1] === "'") || ch === '"' || ch === "'" || ch === '`') {
      const end = scanShellQuotedSegment(command, i, nesting);
      if (end === -1) return -1;
      i = end;
      atCommandStart = false;
      continue;
    }
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      const nestedEnd = scanBalancedShellGroup(command, i + 2, command[i + 1] === '(' ? ')' : '}', nesting + 1);
      if (nestedEnd === -1) return -1;
      i = nestedEnd;
      atCommandStart = false;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
      i += 1;
      if (closeChar === ')') atCommandStart = true;
      continue;
    }
    if (ch === closeChar) {
      if (closeChar === ')' && depth === 1 && caseDepth > 0) {
        i += 1;
        atCommandStart = true;
        continue;
      }
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      atCommandStart = false;
      continue;
    }
    if (closeChar === ')') {
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
        atCommandStart = true;
        i += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      if (/[A-Za-z_]/u.test(ch)) {
        const wordStart = i;
        while (i < command.length && /[A-Za-z0-9_]/u.test(command[i]!)) i += 1;
        const word = command.slice(wordStart, i);
        if (depth === 1 && (i >= command.length || /[\s;&|)]/u.test(command[i]!))) {
          if (atCommandStart && word === 'case') {
            caseDepth += 1;
            atCommandStart = false;
          } else if (caseDepth > 0 && word === 'esac') {
            caseDepth -= 1;
            atCommandStart = false;
          } else {
            atCommandStart = SHELL_COMMAND_KEYWORDS.has(word);
          }
        } else {
          atCommandStart = false;
        }
        continue;
      }
      atCommandStart = false;
    }
    i += 1;
  }
  return -1;
}

function scanShellWord(command: string, start: number): { readonly end: number; readonly unclosed: boolean; readonly singleQuotedSpan: boolean } {
  let i = start;
  let singleQuotedSpan = false;
  let quoteSegments = 0;
  let hasUnquotedChars = false;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{')) {
      hasUnquotedChars = true;
      const groupEnd = scanBalancedShellGroup(command, i + 2, command[i + 1] === '(' ? ')' : '}');
      if (groupEnd === -1) return { end: command.length, unclosed: true, singleQuotedSpan: false };
      i = groupEnd;
      continue;
    }
    if (ch === '$' && command[i + 1] === "'") {
      hasUnquotedChars = true;
      const end = scanShellQuotedSegment(command, i, 0);
      if (end === -1) return { end: command.length, unclosed: true, singleQuotedSpan: false };
      i = end;
      continue;
    }
    if (i > start && (((ch === '<' || ch === '>') && command[i + 1] === '(') || (ch === '(' && command[i - 1] === '='))) {
      hasUnquotedChars = true;
      const groupEnd = scanBalancedShellGroup(command, ch === '(' ? i + 1 : i + 2, ')');
      if (groupEnd === -1) return { end: command.length, unclosed: true, singleQuotedSpan: false };
      i = groupEnd;
      continue;
    }
    if (isShellSeparator(ch)) break;
    if (ch === '"' || ch === "'" || ch === '`') {
      const openAtStart = i === start;
      quoteSegments += 1;
      const end = scanShellQuotedSegment(command, i, 0);
      if (end === -1) return { end: command.length, unclosed: true, singleQuotedSpan: false };
      i = end;
      if (openAtStart && (i >= command.length || isShellSeparator(command[i]!))) {
        singleQuotedSpan = ch === '"' || ch === "'";
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      hasUnquotedChars = true;
      i += 2;
      continue;
    }
    hasUnquotedChars = true;
    i += 1;
  }
  return { end: i, unclosed: false, singleQuotedSpan: singleQuotedSpan && quoteSegments === 1 && !hasUnquotedChars };
}

/**
 * Redact secrets inside one extracted verification command while honoring shell word and closing-quote
 * boundaries (so `API_TOKEN="dummy" bun run check:type` becomes `API_TOKEN=[REDACTED] bun run check:type`).
 */
export function redactDispatchVerificationCommand(command: string): string {
  if (command === '') return '';
  const prefix = makeMaskSentinelPrefix(command);
  const replacements: string[] = [];
  let out = '';
  let i = 0;

  while (i < command.length) {
    if (isShellSeparator(command[i]!)) {
      out += command[i]!;
      i += 1;
      continue;
    }
    const wordStart = i;
    const scanned = scanShellWord(command, wordStart);
    const word = command.slice(wordStart, scanned.end);
    i = scanned.end;

    const assignMatch = SHELL_SECRET_ASSIGN_WORD.exec(word);
    if (assignMatch !== null && isSecretFieldName(assignMatch[2]!)) {
      const keyPrefix = assignMatch[1]!;
      const rawValue = assignMatch[3]!;
      const replacement = !scanned.unclosed && (rawValue === '' || ABSENT_ASSIGNMENT_VALUE.test(rawValue))
        ? word
        : `${keyPrefix}[REDACTED]`;
      const sentinel = `${prefix}${replacements.length}\uE001`;
      replacements.push(replacement);
      out += sentinel;
      continue;
    }

    if (scanned.singleQuotedSpan && word.length >= 2) {
      const quote = word[0]!;
      const inner = word.slice(1, -1);
      const redactedInner = redactDispatchInputText(inner);
      if (redactedInner !== inner) {
        const sentinel = `${prefix}${replacements.length}\uE001`;
        replacements.push(`${quote}${redactedInner}${quote}`);
        out += sentinel;
        continue;
      }
    }

    out += word;
  }

  return restoreMaskSentinels(redactReviewInputText(out), prefix, replacements);
}

export interface DispatchIssueCommentV1 extends BoardCommentV1 {
  readonly author_login?: string | null;
}

export type DispatchIssueDocumentV1 =
  | {
    readonly status: 'observed';
    readonly issue: number;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
    readonly comments?: {
      readonly truncated: boolean;
      readonly comments: readonly DispatchIssueCommentV1[];
    } | null;
  }
  | {
    readonly status: 'unavailable';
    readonly issue: number;
    readonly title?: string;
    readonly reason: string;
  };

export interface DispatchClaimUrlV1 {
  readonly issue: number;
  readonly url: string;
}

export interface DispatchAdrSourceV1 {
  readonly path: string;
  readonly content: string;
}

export interface DispatchInputDocumentV1 {
  readonly parent?: number;
  readonly lead_issue: number;
  readonly bundle_issues: readonly number[];
  readonly route_class: RoutingClass;
  readonly tier: BoardTier | null;
  readonly branch: string;
  readonly claim_urls: readonly DispatchClaimUrlV1[];
  readonly coordinator?: string | null;
  readonly plan: PlanBlockV3;
  readonly plan_comment_url?: string | null;
  readonly parent_comments?: BoardCommentPageV1 | null;
  readonly issues: readonly DispatchIssueDocumentV1[];
  readonly adr_paths: readonly string[];
}

/** Highest tier across a unit's members (`high` > `medium` > `low`), or null when unlabeled. */
export function resolveUnitTier(tiers: readonly (BoardTier | null | undefined)[]): BoardTier | null {
  if (tiers.includes('high')) return 'high';
  if (tiers.includes('medium')) return 'medium';
  if (tiers.includes('low')) return 'low';
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extract validated `appliesTo` architecture node IDs from an `archcontext.adr/v1` YAML frontmatter block. */
export function extractAdrAppliesTo(content: string): readonly string[] {
  const lines = content.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n').split('\n');
  if (lines.length === 0 || !/^--- *$/u.test(lines[0]!)) return [];
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.) *$/u.test(lines[i]!)) {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex < 0) return [];
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(lines.slice(1, closeIndex).join('\n'));
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.appliesTo)) return [];
  const entries: string[] = [];
  for (const item of parsed.appliesTo) {
    if (typeof item === 'string' && item.trim().length > 0 && !/[\r\n]/u.test(item)) {
      entries.push(item.trim());
    }
  }
  return Object.freeze([...new Set(entries)]);
}

function moduleMatchesAppliesTo(rawModule: string, appliesTo: readonly string[]): boolean {
  const normalized = rawModule.trim().replace(/^module:/u, '').toLowerCase();
  if (normalized === '') return false;
  const targets = appliesTo.map(entry => entry.toLowerCase());
  if (targets.includes(normalized)) return true;
  if (!normalized.startsWith('capability.') && normalized.includes('/')) {
    const [domain, capability, ...rest] = normalized.split('/');
    if (rest.length === 0 && domain !== '' && capability !== '' && targets.includes(`capability.${domain}.${capability}`)) {
      return true;
    }
  }
  if (!normalized.includes('.') && !normalized.includes('/')) {
    return targets.some(target => target === normalized || target.endsWith(`.${normalized}`));
  }
  return false;
}

/** Return sorted `docs/adr/ADR-*.md` paths whose frontmatter `appliesTo` matches any declared `module:` label. */
export function matchModuleAdrPaths(adrs: readonly DispatchAdrSourceV1[], modules: readonly string[]): readonly string[] {
  if (modules.length === 0 || adrs.length === 0) return [];
  const matched = new Set<string>();
  for (const adr of adrs) {
    const appliesTo = extractAdrAppliesTo(adr.content);
    if (appliesTo.length === 0) continue;
    if (modules.some(moduleLabel => moduleMatchesAppliesTo(moduleLabel, appliesTo))) {
      matched.add(adr.path);
    }
  }
  return Object.freeze([...matched].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
}

const VERIFY_LABEL_PREFIX = /^\s*(?:test|verify|verification|验证|测试)\s*[:：]\s*/iu;

type PhrasingSegment =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string };

function paragraphLines(paragraph: Paragraph): readonly (readonly PhrasingSegment[])[] {
  const lines: PhrasingSegment[][] = [[]];
  const pushText = (raw: string): void => {
    const parts = raw.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      const part = parts[i]!;
      if (part !== '') lines[lines.length - 1]!.push({ kind: 'text', value: part });
    }
  };
  const visit = (node: Nodes): void => {
    if (node.type === 'html') {
      const visible = node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
      if (visible !== '') pushText(visible);
      return;
    }
    if (node.type === 'text') {
      pushText(node.value);
      return;
    }
    if (node.type === 'break') {
      lines.push([]);
      return;
    }
    if (node.type === 'inlineCode') {
      lines[lines.length - 1]!.push({ kind: 'code', value: node.value });
      return;
    }
    if ('children' in node) {
      for (const child of node.children) visit(child);
    }
  };
  for (const child of paragraph.children) visit(child);
  return lines;
}

function mergeTextSegments(segments: readonly PhrasingSegment[]): readonly PhrasingSegment[] {
  const merged: PhrasingSegment[] = [];
  for (const segment of segments) {
    const previous = merged[merged.length - 1];
    if (segment.kind === 'text' && previous?.kind === 'text') {
      merged[merged.length - 1] = { kind: 'text', value: previous.value + segment.value };
    } else {
      merged.push(segment);
    }
  }
  return merged;
}

function parseVerificationLine(
  rawSegments: readonly PhrasingSegment[],
): { readonly kind: 'bare-label' } | { readonly kind: 'commands'; readonly commands: readonly string[] } | null {
  const segments = mergeTextSegments(rawSegments);
  const first = segments[0];
  if (first === undefined || first.kind !== 'text') return null;
  const labelMatch = VERIFY_LABEL_PREFIX.exec(first.value);
  if (labelMatch === null) return null;

  const rest: PhrasingSegment[] = [];
  const remainder = first.value.slice(labelMatch[0].length);
  if (remainder !== '') rest.push({ kind: 'text', value: remainder });
  for (let i = 1; i < segments.length; i += 1) rest.push(segments[i]!);

  const nonEmpty = rest.filter(seg => seg.kind === 'code' || seg.value.trim() !== '');
  if (nonEmpty.length === 0) return { kind: 'bare-label' };

  const codeSegments = rest.filter(seg => seg.kind === 'code');
  const onlySeparatedCode = codeSegments.length > 0
    && rest.every(seg => seg.kind === 'code' || /^[\s;；]*$/u.test(seg.value));
  if (onlySeparatedCode) {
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
    if (command !== '' && !seen.has(command)) {
      seen.add(command);
      commands.push(command);
    }
  };

  const walkBlocks = (blocks: readonly Nodes[]): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const node = blocks[i]!;
      if (node.type === 'blockquote' || node.type === 'html' || node.type === 'code' || node.type === 'heading') {
        continue;
      }
      if (node.type === 'paragraph') {
        let trailingBareLabel = false;
        for (const line of paragraphLines(node)) {
          if (line.every(seg => seg.kind === 'text' && seg.value.trim() === '')) continue;
          const parsed = parseVerificationLine(line);
          trailingBareLabel = false;
          if (parsed === null) continue;
          if (parsed.kind === 'bare-label') {
            trailingBareLabel = true;
          } else {
            for (const cmd of parsed.commands) addCommand(cmd);
          }
        }
        if (trailingBareLabel) {
          const next = blocks[i + 1];
          if (next !== undefined && next.type === 'code') {
            addCommand(next.value.replace(/\r\n/gu, '\n'));
            i += 1;
          }
        }
        continue;
      }
      if (node.type === 'list') {
        for (const item of node.children) {
          walkBlocks(item.children);
        }
      }
    }
  };

  walkBlocks(tree.children);
  return Object.freeze(commands);
}

function isBotComment(comment: DispatchIssueCommentV1): boolean {
  if (comment.performed_via_github_app !== undefined && comment.performed_via_github_app !== null) {
    return true;
  }
  return typeof comment.author_login === 'string' && comment.author_login.toLowerCase().endsWith('[bot]');
}

const ISSUE_REF_LIST = /^#[1-9][0-9]*(?:,\s*#[1-9][0-9]*)*$/u;

function parseScopeChangeComment(comment: BoardCommentV1): { readonly affects: readonly number[] } | null {
  const header = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  if (header !== SCOPE_CHANGE_HEADER) return null;
  const rawRe = field(comment.body, 'Re');
  const changed = field(comment.body, 'Changed');
  const why = field(comment.body, 'Why');
  const rawAffects = field(comment.body, 'Affects');
  if (rawRe === null || changed === null || changed === '' || why === null || why === '' || rawAffects === null) {
    return null;
  }
  if (rawRe !== 'coordinator decision' && commentId(rawRe) === null) return null;
  if (!ISSUE_REF_LIST.test(rawAffects)) return null;
  const affects = rawAffects.split(/,\s*/u).map(entry => Number(entry.slice(1)));
  if (affects.some(number => !Number.isSafeInteger(number) || number <= 0) || new Set(affects).size !== affects.length) {
    return null;
  }
  return { affects: Object.freeze(affects) };
}

function hasAdvisorSeatTrace(body: string): boolean {
  for (const rawLine of body.replace(/\r\n/gu, '\n').split('\n')) {
    const match = /^Seat:\s+(\S+)(?:\s+\S+)?\s*$/u.exec(rawLine.trim());
    if (match !== null && match[1]!.toLowerCase() === 'advisor') return true;
  }
  return false;
}

type RelevantCommentKind = 'scope change' | 'decision' | 'advisor proposal' | 'boundary question' | 'comment';

interface ClassifiedCommentEntry {
  readonly kind: RelevantCommentKind;
  readonly authority_note: string | null;
  readonly comment: BoardCommentV1;
}

function classifyAuthorityProtocolComment(
  comment: BoardCommentV1,
  bundleSet: ReadonlySet<number>,
): ClassifiedCommentEntry | null {
  const firstLine = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  if (firstLine === DECISION_HEADER) {
    const parsed = parseDecisionComment(comment);
    if (parsed === null || !parsed.applies_to.some(issue => bundleSet.has(issue))) return null;
    const isAdvisor = hasAdvisorSeatTrace(comment.body);
    return {
      kind: isAdvisor ? 'advisor proposal' : 'decision',
      authority_note: 'coordinator authority unverified',
      comment,
    };
  }
  if (firstLine === SCOPE_CHANGE_HEADER) {
    const parsed = parseScopeChangeComment(comment);
    if (parsed === null || !parsed.affects.some(issue => bundleSet.has(issue))) return null;
    const isAdvisor = hasAdvisorSeatTrace(comment.body);
    return {
      kind: isAdvisor ? 'advisor proposal' : 'scope change',
      authority_note: 'coordinator authority unverified',
      comment,
    };
  }
  return null;
}

function classifyRelevantIssueComment(
  comment: DispatchIssueCommentV1,
  bundleSet: ReadonlySet<number>,
): ClassifiedCommentEntry | null {
  if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) return null;
  const trimmed = comment.body.replace(/\r\n/gu, '\n').trim();
  if (trimmed === '') return null;
  const firstLine = trimmed.split('\n', 1)[0]!.trim();
  if (firstLine === DECISION_HEADER || firstLine === SCOPE_CHANGE_HEADER) {
    return classifyAuthorityProtocolComment(comment, bundleSet);
  }
  if (firstLine === BOUNDARY_QUESTION_HEADER) {
    return { kind: 'boundary question', authority_note: null, comment };
  }
  if (firstLine.startsWith('repo-harness ')) return null;
  return { kind: 'comment', authority_note: null, comment };
}

function relevantParentComments(
  parentComments: BoardCommentPageV1 | null | undefined,
  bundleSet: ReadonlySet<number>,
): readonly ClassifiedCommentEntry[] {
  if (parentComments == null) return [];
  const relevant: ClassifiedCommentEntry[] = [];
  for (const comment of parentComments.comments) {
    if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) continue;
    const classified = classifyAuthorityProtocolComment(comment, bundleSet);
    if (classified !== null) relevant.push(classified);
  }
  return relevant;
}

function formatPlanUnit(unit: readonly number[]): string {
  return unit.length === 1 ? `#${unit[0]}` : `[${unit.map(n => `#${n}`).join(', ')}]`;
}

function formatInlineCodeSpan(code: string): string {
  let maxRun = 0;
  for (const match of code.matchAll(/`+/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const ticks = '`'.repeat(maxRun + 1);
  const needsPadding = code.startsWith('`')
    || code.endsWith('`')
    || (code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '');
  return needsPadding ? `${ticks} ${code} ${ticks}` : `${ticks}${code}${ticks}`;
}

function renderVerificationEntry(issue: number, rawCommand: string): readonly string[] {
  const sanitized = redactDispatchVerificationCommand(rawCommand).replace(/\r\n/gu, '\n').trim();
  if (sanitized === '') return [];
  if (!sanitized.includes('\n')) {
    return [`- #${issue}: ${formatInlineCodeSpan(sanitized)}`];
  }
  let maxTicks = 2;
  for (const match of sanitized.matchAll(/`+/gu)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  return [
    `- #${issue}:`,
    `  ${fence}sh`,
    ...sanitized.split('\n').map(line => (line === '' ? '' : `  ${line}`)),
    `  ${fence}`,
  ];
}

function renderCommentEntry(entry: ClassifiedCommentEntry): readonly string[] {
  const safeUrl = redactDispatchInputText(entry.comment.url).replace(/\r\n/gu, '\n').trim();
  const safeBody = redactDispatchInputText(entry.comment.body).replace(/\r\n/gu, '\n').trim();
  const bodyLines = safeBody.split('\n');
  const authoritySuffix = entry.authority_note === null ? '' : ` [${entry.authority_note}]`;
  return [
    `- [${entry.kind}]${authoritySuffix} ${entry.comment.created_at} (${safeUrl})`,
    ...bodyLines.map(line => (line === '' ? '' : `  ${line}`)),
  ];
}

/**
 * Render a deterministic, secret-redacted `.repo-harness/dispatch-input/<leadIssue>.md` bundle
 * prefixed with `<!-- repo-harness:dispatch-input v1 -->`. Each source field is redacted individually
 * before Markdown assembly so redaction inside one field cannot truncate subsequent sections.
 */
export function renderDispatchInputDocument(input: DispatchInputDocumentV1): string {
  const bundleIssues = input.bundle_issues.length > 0 ? input.bundle_issues : [input.lead_issue];
  const bundleSet = new Set(bundleIssues);
  const titleLabel = bundleIssues.length === 1
    ? `Issue #${input.lead_issue}`
    : `Bundle ${bundleIssues.map(issue => `#${issue}`).join(', ')}`;
  const executionModeLabel = input.route_class === 'important_deep' || input.route_class === 'simple_deep'
    ? 'deep (Tier S)'
    : 'fast (bounded)';

  const claimsByIssue = new Map(input.claim_urls.map(entry => [entry.issue, entry.url] as const));
  const orderedClaims: DispatchClaimUrlV1[] = [];
  const seenClaimIssues = new Set<number>();
  for (const issue of bundleIssues) {
    const url = claimsByIssue.get(issue);
    if (url !== undefined) {
      orderedClaims.push({ issue, url });
      seenClaimIssues.add(issue);
    }
  }
  for (const entry of input.claim_urls) {
    if (!seenClaimIssues.has(entry.issue)) orderedClaims.push(entry);
  }

  const orderUnits = planOrderUnits(input.plan);
  const unitPosition = orderUnits.findIndex(unit => unit.includes(input.lead_issue) || unit.some(issue => bundleSet.has(issue)));
  const formattedOrder = orderUnits.map((unit, index) => (
    index === unitPosition ? `**${formatPlanUnit(unit)}**` : formatPlanUnit(unit)
  ));

  const issueByNumber = new Map(input.issues.map(entry => [entry.issue, entry] as const));
  const verificationLines: string[] = [];
  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read?.status !== 'observed') continue;
    for (const command of extractIssueVerificationCommands(read.body)) {
      verificationLines.push(...renderVerificationEntry(issueNumber, command));
    }
  }

  const adrPaths = [...new Set(input.adr_paths)]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map(path => redactDispatchInputText(path).replace(/\r\n/gu, '\n'));
  const parentNotes = relevantParentComments(input.parent_comments, bundleSet);

  const safeBranch = redactDispatchInputText(input.branch).replace(/\r\n/gu, '\n');
  const safeCoordinator = input.coordinator == null ? null : redactDispatchInputText(input.coordinator).replace(/\r\n/gu, '\n');
  const safePlanCommentUrl = input.plan_comment_url == null ? null : redactDispatchInputText(input.plan_comment_url).replace(/\r\n/gu, '\n');

  const sections: string[] = [
    `# Dispatch Input: ${titleLabel}`,
    '',
    '## Unit Metadata',
    '',
    `- Lead issue: #${input.lead_issue}`,
    `- Bundle issues: ${bundleIssues.map(issue => `#${issue}`).join(', ')}`,
    ...(input.parent === undefined ? [] : [`- Parent: #${input.parent}`]),
    `- Route class: ${input.route_class}`,
    `- Execution mode: ${executionModeLabel}`,
    `- Tier: ${input.tier ?? 'unknown'}`,
    `- Branch: ${safeBranch}`,
    ...(safeCoordinator === null ? [] : [`- Coordinator: ${safeCoordinator}`]),
    '- Claim URLs:',
    ...(orderedClaims.length === 0
      ? ['  - (none)']
      : orderedClaims.map(claim => `  - #${claim.issue}: ${redactDispatchInputText(claim.url).replace(/\r\n/gu, '\n')}`)),
    '',
    '## Parent Plan Slice',
    '',
    ...(safePlanCommentUrl === null ? [] : [`- Plan comment: ${safePlanCommentUrl}`]),
    `- Merge order position: ${unitPosition === -1 ? 'unlisted' : `${unitPosition + 1} of ${orderUnits.length}`}`,
    `- Merge order: ${formattedOrder.length === 0 ? '(empty)' : formattedOrder.join(', ')}`,
    ...(input.plan.holds.length === 0
      ? ['- Active holds: none']
      : ['- Active holds:', ...input.plan.holds.map(hold => `  - #${hold.issue}: ${redactDispatchInputText(hold.reason).replace(/\r\n/gu, '\n')}`)]),
    ...(input.parent_comments?.truncated === true
      ? [`- Parent comments: unavailable: older parent comments truncated${input.parent === undefined ? '' : `; run \`gh issue view ${input.parent} --comments\` for full history`}`]
      : []),
    ...(parentNotes.length === 0
      ? []
      : ['', '### Relevant Parent Decisions and Scope Changes', '', ...parentNotes.flatMap(entry => renderCommentEntry(entry))]),
    '',
    '## Matching ADRs',
    '',
    ...(adrPaths.length === 0 ? ['None.'] : adrPaths.map(path => `- ${formatInlineCodeSpan(path)}`)),
    '',
    '## Verification Commands',
    '',
    ...(verificationLines.length === 0 ? ['None declared in issue body.'] : verificationLines),
    '',
    '## Bundle Issues',
  ];

  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read === undefined) {
      sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue document not available');
      continue;
    }
    const safeTitle = read.title ? redactDispatchInputText(read.title).replace(/\r\n/gu, '\n') : '';
    if (read.status === 'unavailable') {
      const safeReason = redactDispatchInputText(read.reason).replace(/\r\n/gu, '\n');
      sections.push('', `### Issue #${issueNumber}${safeTitle ? `: ${safeTitle}` : ''}`, '', `unavailable: ${safeReason}`);
      continue;
    }
    sections.push('', `### Issue #${issueNumber}${safeTitle ? `: ${safeTitle}` : ''}`, '', '#### Body', '');
    const safeBody = redactDispatchInputText(read.body).replace(/\r\n/gu, '\n').trim();
    sections.push(safeBody === '' ? '(empty issue body)' : safeBody);
    sections.push('', '#### Relevant Comments', '');
    if (read.comments == null) {
      sections.push('unavailable: issue comments not available');
    } else {
      if (read.comments.truncated) {
        sections.push(`unavailable: older comments truncated; run \`gh issue view ${issueNumber} --comments\` for full history`);
      }
      const relevant = read.comments.comments
        .map(comment => classifyRelevantIssueComment(comment, bundleSet))
        .filter((entry): entry is ClassifiedCommentEntry => entry !== null);
      if (relevant.length === 0) {
        sections.push('None.');
      } else {
        for (const entry of relevant) {
          sections.push(...renderCommentEntry(entry));
        }
      }
    }
  }

  sections.push('');
  return withDispatchInputOwnershipMarker(input.lead_issue, sections.join('\n'));
}
