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

export const DISPATCH_INPUT_VERSION_MARKER = '<!-- repo-harness:dispatch-input v1 -->';
const DISPATCH_INPUT_INTEGRITY_MARKER = /^<!-- repo-harness-dispatch-input:v1 issue=(?<issue>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;
export const SCOPE_CHANGE_HEADER = 'repo-harness scope change';

export const DEEP_EXECUTION_MODE_LINE = 'Execution mode: deep (Tier S) — own exploration, root-cause tracing, and convergence within the declared boundaries and acceptance checks.';
export const FAST_EXECUTION_MODE_LINE = 'Execution mode: fast (bounded) — follow the locked boundaries and skeleton literally, run the declared verification command, and stop with a boundary question on any unclosed design branch.';
/** Tier-aware execution framing appended to the initial worker dispatch packet. */
export function dispatchExecutionModeLine(routeClass: RoutingClass): string {
  return routeClass === 'important_deep' || routeClass === 'simple_deep' ? DEEP_EXECUTION_MODE_LINE : FAST_EXECUTION_MODE_LINE;
}
export const dispatchInputRelativePath = (leadIssue: number): string => `.repo-harness/dispatch-input/${leadIssue}.md`;
/**
 * Prefix dispatch-input packets with `<!-- repo-harness:dispatch-input v1 -->` on line 1 followed immediately
 * by an integrity-bound SHA-256 ownership header on line 2 so existing user/edited files are never overwritten.
 */
export function withDispatchInputOwnershipMarker(leadIssue: number, body: string): string {
  const normalized = body.replace(/\r\n/gu, '\n');
  return `${DISPATCH_INPUT_VERSION_MARKER}\n<!-- repo-harness-dispatch-input:v1 issue=${leadIssue} sha256=${sha256Hex(normalized)} -->\n${normalized}`;
}
/**
 * True only when `content` starts with `<!-- repo-harness:dispatch-input v1 -->` on line 1 followed immediately
 * by a matching `repo-harness-dispatch-input:v1` header on line 2 whose SHA-256 matches lines 3..end verbatim.
 */
export function isHarnessOwnedDispatchInput(content: string, leadIssue: number): boolean {
  const normalized = content.replace(/\r\n/gu, '\n');
  const firstNl = normalized.indexOf('\n');
  if (firstNl === -1 || normalized.slice(0, firstNl) !== DISPATCH_INPUT_VERSION_MARKER) return false;
  const secondNl = normalized.indexOf('\n', firstNl + 1);
  if (secondNl === -1) return false;
  const match = DISPATCH_INPUT_INTEGRITY_MARKER.exec(normalized.slice(firstNl + 1, secondNl));
  return match !== null
    && Number(match.groups?.issue) === leadIssue
    && match.groups?.sha === sha256Hex(normalized.slice(secondNl + 1));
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
interface ParagraphLine { readonly segments: PhrasingSegment[]; start: number; end: number; }

function plainTextOf(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'html') return node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  return 'children' in node ? node.children.map(plainTextOf).join('') : '';
}

function markLineSpan(line: ParagraphLine, start: number | undefined, end: number | undefined): void {
  if (start === undefined || end === undefined || end <= start) return;
  if (line.start === -1 || start < line.start) line.start = start;
  if (end > line.end) line.end = end;
}

function paragraphLines(paragraph: Paragraph, source: string): readonly ParagraphLine[] {
  const newLine = (): ParagraphLine => ({ segments: [], start: -1, end: -1 });
  const lines: ParagraphLine[] = [newLine()];
  const pushText = (raw: string, start?: number, end?: number): void => {
    const parts = raw.split('\n');
    const rawSlice = start !== undefined && end !== undefined && end > start ? source.slice(start, end) : null;
    const rawParts = rawSlice === null ? null : rawSlice.split('\n');
    const exactOffsets = rawParts !== null && rawParts.length === parts.length;
    let rawCursor = start ?? -1;
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push(newLine());
      const partStart = exactOffsets ? rawCursor : start;
      const partEnd = exactOffsets ? rawCursor + rawParts![i]!.length : end;
      if (exactOffsets) rawCursor = partEnd! + 1;
      if (parts[i] !== '') {
        const current = lines[lines.length - 1]!;
        current.segments.push({ kind: 'text', value: parts[i]! });
        markLineSpan(current, partStart, partEnd);
      }
    }
  };
  const visit = (node: Nodes): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === 'html') { const visible = node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, ''); if (visible !== '') pushText(visible, start, end); return; }
    if (node.type === 'text') { pushText(node.value, start, end); return; }
    if (node.type === 'break') { lines.push(newLine()); return; }
    if (node.type === 'inlineCode') {
      const current = lines[lines.length - 1]!;
      current.segments.push({ kind: 'code', value: node.value });
      markLineSpan(current, start, end);
      return;
    }
    if (node.type === 'emphasis' || node.type === 'strong') {
      const current = lines[lines.length - 1]!;
      const atLineStart = current.segments.every(seg => seg.kind === 'text' && seg.value.trim() === '');
      const plain = atLineStart ? plainTextOf(node) : '';
      const formatsLabel = atLineStart && (VERIFY_LABEL_PREFIX.test(plain) || VERIFY_BARE_LABEL.test(plain));
      const delimLen = node.type === 'strong' ? 2 : 1;
      if (formatsLabel) {
        markLineSpan(current, start, end);
      } else if (start !== undefined && end !== undefined && end - start >= delimLen * 2) {
        pushText(source.slice(start, start + delimLen), start, start + delimLen);
        for (const child of node.children) visit(child);
        pushText(source.slice(end - delimLen, end), end - delimLen, end);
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

function walkVerificationBlocks(
  body: string,
  onLine: (line: ParagraphLine, commands: readonly string[], normalized: string) => void,
  onCode: (value: string) => void,
): void {
  const normalized = body.replace(/\r\n/gu, '\n');
  if (normalized.trim() === '') return;
  const tree = fromMarkdown(normalized);
  const walk = (blocks: readonly Nodes[]): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const node = blocks[i]!;
      if (node.type === 'paragraph') {
        let trailingBareLabel = false;
        for (const line of paragraphLines(node, normalized)) {
          if (line.segments.every(seg => seg.kind === 'text' && seg.value.trim() === '')) continue;
          const parsed = parseVerificationLine(line.segments);
          trailingBareLabel = false;
          if (parsed?.kind === 'bare-label') trailingBareLabel = true;
          else if (parsed?.kind === 'commands') onLine(line, parsed.commands, normalized);
        }
        if (trailingBareLabel && blocks[i + 1]?.type === 'code') {
          onCode((blocks[i + 1] as Extract<Nodes, { type: 'code' }>).value.replace(/\r\n/gu, '\n'));
          i += 1;
        }
      } else if (node.type === 'list') {
        for (const item of node.children) walk(item.children);
      }
    }
  };
  walk(tree.children);
}

/** Extract visible `Test:` / `Verify:` commands (inline or immediately following code blocks), ignoring code fences and HTML comments. */
export function extractIssueVerificationCommands(body: string): readonly string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const addCommand = (raw: string): void => {
    const command = raw.trim();
    if (command !== '' && !seen.has(command)) { seen.add(command); commands.push(command); }
  };
  walkVerificationBlocks(body, (_line, parsed) => { for (const cmd of parsed) addCommand(cmd); }, addCommand);
  return Object.freeze(commands);
}

/**
 * Identify verification entry source spans from raw Markdown before whole-body redaction, redact each complete entry
 * via canonical `redactReviewInputText` before splitting its inline code spans into commands, and redact each extracted
 * command after parsing so earlier unrelated empty assignments cannot drop later verification entries while split-span
 * credentials retain full redaction context.
 */
function extractRedactedVerificationCommands(body: string): readonly string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const addCommand = (raw: string): void => {
    const sanitized = redactField(raw).trim();
    if (sanitized !== '' && !seen.has(sanitized)) { seen.add(sanitized); commands.push(sanitized); }
  };
  walkVerificationBlocks(
    body,
    (line, parsed, normalized) => {
      const rawSource = line.start !== -1 && line.end > line.start ? normalized.slice(line.start, line.end).trim() : '';
      if (rawSource === '') { for (const cmd of parsed) addCommand(cmd); return; }
      for (const cmd of extractIssueVerificationCommands(redactField(rawSource))) addCommand(cmd);
    },
    addCommand,
  );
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

const redactField = (value: string): string => redactReviewInputText(value.replace(/\r\n/gu, '\n'));

function renderVerificationEntry(issue: number, rawCommand: string): readonly string[] {
  const sanitized = redactField(rawCommand).trim();
  if (sanitized === '') return [];
  if (!sanitized.includes('\n')) return [`- #${issue}: ${formatInlineCodeSpan(sanitized)}`];
  const fence = '`'.repeat(maxBacktickRun(sanitized, 2) + 1);
  return [`- #${issue}:`, `  ${fence}sh`, ...sanitized.split('\n').map(line => (line === '' ? '' : `  ${line}`)), `  ${fence}`];
}

function renderCommentEntry(entry: ClassifiedCommentEntry): readonly string[] {
  const safeUrl = redactField(entry.comment.url).trim();
  const safeBody = redactField(entry.comment.body).trim();
  const suffix = entry.authority_note === null ? '' : ` [${entry.authority_note}]`;
  return [`- [${entry.kind}]${suffix} ${entry.comment.created_at} (${safeUrl})`, ...safeBody.split('\n').map(line => (line === '' ? '' : `  ${line}`))];
}

/**
 * Render a deterministic, secret-redacted `.repo-harness/dispatch-input/<leadIssue>.md` bundle prefixed with
 * `<!-- repo-harness:dispatch-input v1 -->` on line 1 and `<!-- repo-harness-dispatch-input:v1 issue=<leadIssue> sha256=<sha256> -->`
 * on line 2. Each source field is redacted individually via canonical `redactReviewInputText` before Markdown assembly
 * so redaction inside one field cannot truncate subsequent sections.
 */
export function renderDispatchInputDocument(input: DispatchInputDocumentV1): string {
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
    return read?.status === 'observed'
      ? extractRedactedVerificationCommands(read.body).flatMap(cmd => renderVerificationEntry(n, cmd))
      : [];
  });
  const adrPaths = [...new Set(input.adr_paths)].sort((l, r) => (l < r ? -1 : l > r ? 1 : 0)).map(redactField);
  const parentNotes = relevantParentComments(input.parent_comments, bundleSet);

  const sections: string[] = [
    `# Dispatch Input: ${titleLabel}`, '', '## Unit Metadata', '',
    `- Lead issue: #${input.lead_issue}`,
    `- Bundle issues: ${bundleIssues.map(n => `#${n}`).join(', ')}`,
    ...(input.parent === undefined ? [] : [`- Parent: #${input.parent}`]),
    `- Route class: ${input.route_class}`,
    `- Execution mode: ${executionModeLabel}`,
    `- Tier: ${input.tier ?? 'unknown'}`,
    `- Branch: ${redactField(input.branch)}`,
    ...(input.coordinator == null ? [] : [`- Coordinator: ${redactField(input.coordinator)}`]),
    '- Claim URLs:',
    ...(orderedClaims.length === 0 ? ['  - (none)'] : orderedClaims.map(claim => `  - #${claim.issue}: ${redactField(claim.url)}`)),
    '', '## Parent Plan Slice', '',
    ...(input.plan_comment_url == null ? [] : [`- Plan comment: ${redactField(input.plan_comment_url)}`]),
    `- Merge order position: ${unitPosition === -1 ? 'unlisted' : `${unitPosition + 1} of ${orderUnits.length}`}`,
    `- Merge order: ${formattedOrder.length === 0 ? '(empty)' : formattedOrder.join(', ')}`,
    ...(input.plan.holds.length === 0
      ? ['- Active holds: none']
      : ['- Active holds:', ...input.plan.holds.map(hold => `  - #${hold.issue}: ${redactField(hold.reason)}`)]),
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
    const safeTitle = read.title ? redactField(read.title) : '';
    const heading = `### Issue #${issueNumber}${safeTitle ? `: ${safeTitle}` : ''}`;
    if (read.status === 'unavailable') { sections.push('', heading, '', `unavailable: ${redactField(read.reason)}`); continue; }
    const safeBody = redactField(read.body).trim();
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
