import { readAdrFrontmatter } from '../../evidence/adr-frontmatter';
import type { Nodes, Paragraph } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { sha256Hex } from '../../evidence/sha256';
import { A12_NO_PR_MS } from '../attention-constants';
import { planOrderUnits, type PlanBlockV3 } from '../plan-block';
import { redactReviewInputText } from '../../security/review-input-redaction';
import type { BoardTier } from '../tier';
import type { RoutingClass } from '../seats-settings';
import {
  BOUNDARY_QUESTION_HEADER, DECISION_HEADER, parseDecisionComment,
  type BoardCommentPageV1, type BoardCommentV1,
} from '../source';

export const DISPATCH_INPUT_VERSION_MARKER = '<!-- repo-harness:dispatch-input v1 -->';
const DISPATCH_INPUT_INTEGRITY_MARKER = /^<!-- repo-harness-dispatch-input:v1 issue=(?<issue>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;
import { readPmWorkContract, parseScopeChangeComment, SCOPE_CHANGE_HEADER, type PmWorkContract } from '../pm-work-intent';
import { isObservedLocalWriteComment, PM_INSTRUCTION_HEADER } from '../protocol-comments';
export { parseScopeChangeComment, SCOPE_CHANGE_HEADER } from '../pm-work-intent';

interface DispatchModeSpec {
  readonly label: string;
  readonly modeLine: string;
  readonly resourcePosture: string;
}

const modeSpec = (label: string, directive: string, resourcePosture: string): DispatchModeSpec =>
  Object.freeze({ label, modeLine: `Execution mode: ${label} — ${directive}`, resourcePosture });

const DEEP_MODE = modeSpec(
  'deep',
  'use available effort for root-cause tracing, design exploration and verified convergence on the assigned intent.',
  'use available time to reach verified convergence; do not stop early for handoff unless blocked.',
);

const DISPATCH_MODES: Readonly<Record<RoutingClass, DispatchModeSpec>> = Object.freeze({
  deep: DEEP_MODE,
  normal: modeSpec(
    'normal',
    'use balanced effort and focus on the assigned intent and acceptance evidence.',
    'converge efficiently and verify the intended outcome.',
  ),
  fast: modeSpec(
    'fast',
    'prefer direct focused work and proportionate verification; follow the assigned intent.',
    'use focused effort and targeted checks; raise a real blocker if needed.',
  ),
  frontend: DEEP_MODE,
});

/** Dispatch time ceiling in minutes, derived from the single-authority `A12_NO_PR_MS` threshold. */
export const DISPATCH_TIME_CEILING_MINUTES = Math.floor(A12_NO_PR_MS / 60_000);

/** Tier-aware execution framing appended to the initial worker dispatch packet. */
export function dispatchExecutionModeLine(routeClass: RoutingClass): string {
  return DISPATCH_MODES[routeClass].modeLine;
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
export function observedDispatchContract(
  issue: number, documents: readonly DispatchIssueDocumentV1[], parentComments?: BoardCommentPageV1 | null,
): PmWorkContract | null {
  const own = documents.find(document => document.issue === issue);
  if (own?.status !== 'observed' || own.comments == null) return null;
  // Shared parser accepts only the issue's own instruction, while targeted
  // scope changes and withdrawals may be on a parent or another bundle member.
  const comments = new Map<string, BoardCommentV1>();
  for (const document of documents) if (document.status === 'observed') {
    for (const comment of document.comments?.comments ?? []) comments.set(comment.url, comment);
  }
  for (const comment of parentComments?.comments ?? []) comments.set(comment.url, comment);
  return readPmWorkContract([...comments.values()], issue);
}

export interface DispatchClaimUrlV1 { readonly issue: number; readonly url: string; }
export interface DispatchAdrSourceV1 { readonly path: string; readonly content: string; }
export interface DispatchInputDocumentV1 {
  readonly parent?: number; readonly lead_issue: number; readonly bundle_issues: readonly number[];
  readonly route_class: RoutingClass; readonly tier: BoardTier | null; readonly branch: string;
  readonly claim_urls: readonly DispatchClaimUrlV1[]; readonly coordinator?: string | null;
  readonly dispatched_at?: string | null;
  readonly plan: PlanBlockV3; readonly plan_comment_url?: string | null;
  readonly parent_comments?: BoardCommentPageV1 | null;
  readonly issues: readonly DispatchIssueDocumentV1[]; readonly adr_paths: readonly string[];
}

/** Highest tier across a unit's members (`high` > `medium` > `low`), or null when unlabeled. */
export const resolveUnitTier = (tiers: readonly (BoardTier | null | undefined)[]): BoardTier | null =>
  tiers.includes('high') ? 'high' : tiers.includes('medium') ? 'medium' : tiers.includes('low') ? 'low' : null;

/** Extract validated `appliesTo` architecture node IDs from an `archcontext.adr/v1` YAML frontmatter block. */
export function extractAdrAppliesTo(content: string): readonly string[] {
  const parsed = readAdrFrontmatter(content);
  if (!parsed || !Array.isArray(parsed.appliesTo)) return [];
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

function plainTextOf(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'html') return node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, '');
  return 'children' in node ? node.children.map(plainTextOf).join('') : '';
}

function paragraphLines(paragraph: Paragraph, source: string): readonly (readonly PhrasingSegment[])[] {
  const lines: PhrasingSegment[][] = [[]];
  const pushText = (raw: string): void => {
    const parts = raw.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      if (parts[i] !== '') lines[lines.length - 1]!.push({ kind: 'text', value: parts[i]! });
    }
  };
  const visit = (node: Nodes): void => {
    if (node.type === 'html') { const visible = node.value.replace(/<!--[\s\S]*?(?:-->|$)/gu, ''); if (visible !== '') pushText(visible); return; }
    if (node.type === 'text') { pushText(node.value); return; }
    if (node.type === 'break') { lines.push([]); return; }
    if (node.type === 'inlineCode') { lines[lines.length - 1]!.push({ kind: 'code', value: node.value }); return; }
    if (node.type === 'emphasis' || node.type === 'strong') {
      const atLineStart = lines[lines.length - 1]!.every(seg => seg.kind === 'text' && seg.value.trim() === '');
      const plain = atLineStart ? plainTextOf(node) : '';
      const formatsLabel = atLineStart && (VERIFY_LABEL_PREFIX.test(plain) || VERIFY_BARE_LABEL.test(plain));
      const delimLen = node.type === 'strong' ? 2 : 1;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (!formatsLabel && start !== undefined && end !== undefined && end - start >= delimLen * 2) {
        pushText(source.slice(start, start + delimLen));
        for (const child of node.children) visit(child);
        pushText(source.slice(end - delimLen, end));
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
  explicitCodeOnly = false,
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
  if (explicitCodeOnly) return null;
  const joined = rest.map(seg => seg.value).join('').trim();
  return joined === '' ? { kind: 'bare-label' } : { kind: 'commands', commands: [joined] };
}

/** Extract visible `Test:` / `Verify:` commands (inline or immediately following code blocks), ignoring code fences and HTML comments. */
export function extractIssueVerificationCommands(body: string, explicitCodeOnly = false): readonly string[] {
  const normalized = body.replace(/\r\n?/gu, '\n');
  if (normalized.trim() === '') return [];
  const tree = fromMarkdown(normalized);
  const commands: string[] = [];
  const seen = new Set<string>();
  const addCommand = (raw: string): void => {
    const command = raw.trim();
    if (command !== '' && !seen.has(command)) { seen.add(command); commands.push(command); }
  };
  const walkBlocks = (blocks: readonly Nodes[]): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const node = blocks[i]!;
      if (node.type === 'paragraph') {
        let trailingBareLabel = false;
        for (const line of paragraphLines(node, normalized)) {
          if (line.every(seg => seg.kind === 'text' && seg.value.trim() === '')) continue;
          const parsed = parseVerificationLine(line, explicitCodeOnly);
          trailingBareLabel = false;
          if (parsed?.kind === 'bare-label') trailingBareLabel = true;
          else if (parsed?.kind === 'commands') for (const cmd of parsed.commands) addCommand(cmd);
        }
        if (trailingBareLabel && blocks[i + 1]?.type === 'code') {
          addCommand((blocks[i + 1] as Extract<Nodes, { type: 'code' }>).value.replace(/\r\n?/gu, '\n'));
          i += 1;
        }
      } else if (node.type === 'list') {
        for (const item of node.children) walkBlocks(item.children);
      }
    }
  };
  walkBlocks(tree.children);
  return Object.freeze(commands);
}

const isBotComment = (comment: DispatchIssueCommentV1): boolean =>
  comment.performed_via_github_app != null || (typeof comment.author_login === 'string' && comment.author_login.toLowerCase().endsWith('[bot]'));

type RelevantCommentKind = 'scope change' | 'decision' | 'boundary question' | 'comment';
interface ClassifiedCommentEntry { readonly kind: RelevantCommentKind; readonly authority_note: string | null; readonly comment: BoardCommentV1; }

function classifyAuthorityProtocolComment(comment: BoardCommentV1, bundleSet: ReadonlySet<number>): ClassifiedCommentEntry | null {
  const firstLine = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  const isDecision = firstLine === DECISION_HEADER;
  if (!isDecision && firstLine !== SCOPE_CHANGE_HEADER) return null;
  const issues = isDecision ? parseDecisionComment(comment)?.applies_to : parseScopeChangeComment(comment)?.affects;
  if (issues === undefined || !issues.some(issue => bundleSet.has(issue))) return null;
  return {
    kind: isDecision ? 'decision' : 'scope change',
    authority_note: 'coordinator authority unverified',
    comment,
  };
}

function classifyRelevantIssueComment(comment: DispatchIssueCommentV1, bundleSet: ReadonlySet<number>): ClassifiedCommentEntry | null {
  if (!isObservedLocalWriteComment(comment)) return null;
  const trimmed = comment.body.replace(/\r\n/gu, '\n').trim();
  if (trimmed === '') return null;
  const firstLine = trimmed.split('\n', 1)[0]!.trim();
  if (firstLine === DECISION_HEADER || firstLine === SCOPE_CHANGE_HEADER) return classifyAuthorityProtocolComment(comment, bundleSet);
  if (firstLine === BOUNDARY_QUESTION_HEADER) return { kind: 'boundary question', authority_note: null, comment };
  if (isBotComment(comment) || firstLine === PM_INSTRUCTION_HEADER) return null;
  return firstLine.startsWith('repo-harness ') ? null : { kind: 'comment', authority_note: null, comment };
}

function relevantParentComments(parentComments: BoardCommentPageV1 | null | undefined, bundleSet: ReadonlySet<number>): readonly ClassifiedCommentEntry[] {
  if (parentComments == null) return [];
  return parentComments.comments.flatMap((comment) => {
    if (!isObservedLocalWriteComment(comment)) return [];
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

const redactField = (value: string): string => redactReviewInputText(value.replace(/\r\n?/gu, '\n'));

const FENCE_OPEN_RE = /^( {0,3})(?:(`{3,})[^`]*|(~{3,}).*)$/u;
const BACKTICK_FENCE_CLOSE_RE = /^( {0,3})(`{3,})[ \t]*$/u;
const TILDE_FENCE_CLOSE_RE = /^( {0,3})(~{3,})[ \t]*$/u;

function makeProbeSentinel(text: string): string {
  let token = 'RHPROBE0';
  while (text.includes(token)) token += 'X';
  return token;
}

/**
 * Redact an issue body strictly via canonical `redactReviewInputText` while preserving Markdown fenced code-block
 * closing delimiters ONLY when canonical redaction confirms the fence lies outside any enclosing or outgoing
 * multiline secret value (so an empty assignment inside a fence cannot consume its closing delimiter under #4213).
 */
function redactMarkdownField(text: string): string {
  const normalized = text.replace(/\r\n?/gu, '\n');
  const lines = normalized.split('\n');
  const maxBtCloseAfter = new Int32Array(lines.length);
  const maxTildeCloseAfter = new Int32Array(lines.length);
  let maxBt = 0;
  let maxTilde = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    maxBtCloseAfter[i] = maxBt;
    maxTildeCloseAfter[i] = maxTilde;
    const bt = BACKTICK_FENCE_CLOSE_RE.exec(lines[i]!);
    if (bt !== null && bt[2]!.length > maxBt) maxBt = bt[2]!.length;
    const ti = TILDE_FENCE_CLOSE_RE.exec(lines[i]!);
    if (ti !== null && ti[2]!.length > maxTilde) maxTilde = ti[2]!.length;
  }
  if (maxBt === 0 && maxTilde === 0) return redactReviewInputText(normalized);

  const sentinel = makeProbeSentinel(normalized);
  let probeBudget = Math.max(262_144, normalized.length * 32);
  const probeRedact = (sample: string): string | null => {
    if (sample.length > probeBudget) { probeBudget = 0; return null; }
    probeBudget -= sample.length;
    return redactReviewInputText(sample);
  };
  const redactsSentinel = (sample: string): boolean => {
    const res = probeRedact(sample);
    return res === null || !res.includes(sentinel);
  };
  const carriesSecretIntoLine = (prefix: string, nextIndent: string): boolean =>
    prefix.trim().length > 0 && (
      redactsSentinel(`${prefix}\n${nextIndent}${sentinel}`)
      || redactsSentinel(`${prefix}\n${nextIndent}${sentinel}"`)
      || redactsSentinel(`${prefix}\n${nextIndent}${sentinel}'`)
      || redactsSentinel(`${prefix}\n${nextIndent}${sentinel}\``)
      || redactsSentinel(`${prefix}\n${sentinel}\n-----END PRIVATE KEY-----`)
    );
  const carriesSecretPastFence = (interior: string, redactedInterior: string, closeIndent: string): boolean => {
    if (interior.trim().length === 0) return false;
    const absorbs = (suffix: string): boolean => {
      const res = probeRedact(`${interior}\n${suffix}`);
      return res === null || (!res.includes(sentinel) && !res.startsWith(`${redactedInterior}\n`));
    };
    return (
      absorbs(`${closeIndent}${sentinel}`)
      || absorbs(`${closeIndent}${sentinel}"`)
      || absorbs(`${closeIndent}${sentinel}'`)
      || absorbs(`${closeIndent}${sentinel}\``)
      || redactsSentinel(`${interior}\nrh_probe_key: ${sentinel}`)
      || redactsSentinel(`${interior}\n\n${sentinel}\n-----END PRIVATE KEY-----`)
    );
  };

  const out: string[] = [];
  let prose: string[] = [];
  const flushProse = (): void => {
    if (prose.length === 0) return;
    out.push(redactReviewInputText(prose.join('\n')));
    prose = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (probeBudget === 0) { prose.push(...lines.slice(i)); break; }
    const line = lines[i]!;
    const open = FENCE_OPEN_RE.exec(line);
    if (open === null) { prose.push(line); continue; }
    const openIndent = open[1]!;
    const fence = open[2] ?? open[3]!;
    const isBacktick = fence[0] === '`';
    if ((isBacktick ? maxBtCloseAfter[i]! : maxTildeCloseAfter[i]!) < fence.length) {
      prose.push(line);
      continue;
    }
    const closeRe = isBacktick ? BACKTICK_FENCE_CLOSE_RE : TILDE_FENCE_CLOSE_RE;
    let closeIdx = -1;
    let closeIndent = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const m = closeRe.exec(lines[j]!);
      if (m !== null && m[2]!.length >= fence.length) { closeIdx = j; closeIndent = m[1]!; break; }
    }
    if (closeIdx === -1) { prose.push(line); continue; }
    const prefix = prose.join('\n');
    const fenceEnd = openIndent.length + fence.length;
    const openInfo = line.slice(fenceEnd);
    const interior = lines.slice(i + 1, closeIdx).join('\n');
    if (
      carriesSecretIntoLine(prefix, openIndent)
      || (openInfo.trim().length > 0 && (carriesSecretIntoLine(openInfo, '') || carriesSecretIntoLine(line, `${openIndent} `)))
    ) {
      prose.push(line);
      continue;
    }
    const redactedInterior = closeIdx > i + 1 ? redactReviewInputText(interior) : '';
    if (carriesSecretPastFence(interior, redactedInterior, closeIndent)) {
      prose.push(line);
      continue;
    }
    flushProse();
    out.push(line.slice(0, fenceEnd) + redactReviewInputText(openInfo));
    if (closeIdx > i + 1) out.push(redactedInterior);
    out.push(lines[closeIdx]!);
    i = closeIdx;
  }
  flushProse();
  return out.join('\n');
}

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
  const mode = DISPATCH_MODES[input.route_class];
  const dispatchedAt = input.dispatched_at == null ? '' : redactField(input.dispatched_at).replace(/\n+/gu, ' ').trim();
  const claimsByIssue = new Map(input.claim_urls.map(entry => [entry.issue, entry.url] as const));
  const orderedClaims: DispatchClaimUrlV1[] = [
    ...bundleIssues.flatMap(issue => (claimsByIssue.has(issue) ? [{ issue, url: claimsByIssue.get(issue)! }] : [])),
    ...input.claim_urls.filter(entry => !bundleSet.has(entry.issue)),
  ];
  const orderUnits = planOrderUnits(input.plan);
  const unitPosition = orderUnits.findIndex(unit => unit.includes(input.lead_issue) || unit.some(issue => bundleSet.has(issue)));
  const formattedOrder = orderUnits.map((unit, idx) => (idx === unitPosition ? `**${formatPlanUnit(unit)}**` : formatPlanUnit(unit)));
  const issueByNumber = new Map(input.issues.map(entry => [entry.issue, entry] as const));
  const redactedBodyByIssue = new Map<number, string>();
  for (const [issueNumber, read] of issueByNumber) {
    if (read.status === 'observed') redactedBodyByIssue.set(issueNumber, redactMarkdownField(read.body));
  }
  const contracts = new Map(bundleIssues.map(issue => [issue, observedDispatchContract(issue, input.issues, input.parent_comments)]));
  const verificationLines = bundleIssues.flatMap(issue => {
    const contract = contracts.get(issue);
    if (contract?.instruction || contract?.work_intent != null || contract?.modules != null) {
      // Provenance is attached to PM statements; remove only that rendered
      // suffix before extracting explicit, code-formatted verification commands.
      return [...(contract.instruction ? [contract.instruction] : []), ...contract.scope_changes].flatMap(entry => {
        const text = redactMarkdownField(entry.body).replace(/ \(\[source\]\(https?:\/\/[^\s)]+\)\)$/gmu, '');
        return extractIssueVerificationCommands(text, true).flatMap(command => renderVerificationEntry(issue, command));
      });
    }
    const safeBody = redactedBodyByIssue.get(issue);
    return safeBody === undefined ? [] : extractIssueVerificationCommands(safeBody).flatMap(command => renderVerificationEntry(issue, command));
  });
  const hasPmInstruction = [...contracts.values()].some(contract => contract?.instruction != null || contract?.work_intent != null || contract?.modules != null);
  const adrPaths = [...new Set(input.adr_paths)].sort((l, r) => (l < r ? -1 : l > r ? 1 : 0)).map(redactField);
  const observedContractUrls = new Set<string>();
  const contractPreface: string[] = [];
  for (const issue of bundleIssues) {
    const read = issueByNumber.get(issue);
    if (read?.status !== 'observed' || read.comments == null) continue;
    const contract = contracts.get(issue);
    if (contract == null) continue;
    if (contract.instruction == null && contract.work_intent == null && contract.modules == null) continue;
    const entries = [...(contract.instruction ? [contract.instruction] : []), ...contract.scope_changes];
    for (const entry of entries) observedContractUrls.add(entry.url);
    contractPreface.push('', `### Issue #${issue} — observed PM contract`, '',
      'Read this before the historical issue body. These are observed write-access protocol comments; PM/coordinator authority is not independently verified.',
      ...(contract.work_intent == null ? [] : [`- Effective observed work intent: ${contract.work_intent}`]),
      ...(contract.modules == null ? [] : [`- Effective observed modules: ${contract.modules.length === 0 ? '(none declared)' : contract.modules.map(redactField).join(', ')}`]),
      ...(contract.instruction == null ? ['No initial PM instruction was observed; only the explicit scope changes below are current evidence.'] : []),
      ...(contract.scope_confirmations.map(({ scope_url, comment }) => `- Observed scope confirmation (worker identity unverified): ${redactField(scope_url)} — ${redactField(comment.url)}`)),
      ...(read.comments.truncated || input.parent_comments?.truncated ? ['Some older comments were truncated; the shown contract may be incomplete.'] : []),
      ...entries.flatMap((entry, index) => [
        '', `**${index === 0 && contract.instruction != null ? 'Latest instruction' : 'Subsequent scope change'}** — ${redactField(entry.created_at)} (${redactField(entry.url)})`, '',
        redactMarkdownField(entry.body).trim(),
      ]));
  }
  const parentNotes = relevantParentComments(input.parent_comments, bundleSet).filter(entry => !observedContractUrls.has(entry.comment.url));

  const sections: string[] = [
    `# Dispatch Input: ${titleLabel}`,
    ...(contractPreface.length === 0 ? [] : ['', '## Current Work Contract', ...contractPreface]),
    '', '## Unit Metadata', '',
    `- Lead issue: #${input.lead_issue}`,
    `- Bundle issues: ${bundleIssues.map(n => `#${n}`).join(', ')}`,
    ...(input.parent === undefined ? [] : [`- Parent: #${input.parent}`]),
    `- Route class: ${input.route_class}`,
    `- Execution mode: ${mode.label}`,
    `- Time ceiling: ${DISPATCH_TIME_CEILING_MINUTES} min (A12)`,
    ...(dispatchedAt === '' ? [] : [`- Dispatched at: ${dispatchedAt}`]),
    `- Resource posture: ${mode.resourcePosture}`,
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
    '', '## Verification Commands', '', ...(verificationLines.length === 0 ? [hasPmInstruction ? 'No explicit code-formatted verification commands in the observed PM contract; verify the stated acceptance outcomes.' : 'None declared in issue body.'] : verificationLines),
    '', '## Bundle Issues',
  ];

  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read === undefined) { sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue document not available'); continue; }
    const safeTitle = read.title ? redactField(read.title) : '';
    const heading = `### Issue #${issueNumber}${safeTitle ? `: ${safeTitle}` : ''}`;
    if (read.status === 'unavailable') { sections.push('', heading, '', `unavailable: ${redactField(read.reason)}`); continue; }
    const safeBody = redactedBodyByIssue.get(issueNumber)!.trim();
    sections.push('', heading, '', '#### Body', '', safeBody === '' ? '(empty issue body)' : safeBody, '', '#### Relevant Comments', '');
    if (read.comments == null) { sections.push('unavailable: issue comments not available'); continue; }
    if (read.comments.truncated) sections.push(`unavailable: older comments truncated; run \`gh issue view ${issueNumber} --comments\` for full history`);
    const relevant = read.comments.comments.map(c => classifyRelevantIssueComment(c, bundleSet)).filter((e): e is ClassifiedCommentEntry => e !== null && !observedContractUrls.has(e.comment.url));
    if (relevant.length === 0) sections.push('None.');
    else for (const entry of relevant) sections.push(...renderCommentEntry(entry));
  }

  sections.push('');
  return withDispatchInputOwnershipMarker(input.lead_issue, sections.join('\n'));
}
