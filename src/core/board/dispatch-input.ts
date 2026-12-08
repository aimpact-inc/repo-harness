import { planOrderUnits, type PlanBlockV3 } from './plan-block';
import type { BoardTier } from './review-rules';
import type { RoutingClass } from './seats-settings';
import {
  BOUNDARY_QUESTION_HEADER,
  DECISION_HEADER,
  WRITE_ACCESS,
  field,
  parseDecisionComment,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from './source';
import { redactSecretAssignments, replaceSecrets } from '../security/secret-patterns';

export const DISPATCH_INPUT_MARKER = '<!-- repo-harness:dispatch-input v1 -->';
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

/** True only when `content` starts with the `<!-- repo-harness:dispatch-input v1 -->` header line. */
export function isHarnessOwnedDispatchInput(content: string): boolean {
  const normalized = content.replace(/\r\n/gu, '\n');
  const newline = normalized.indexOf('\n');
  const firstLine = newline === -1 ? normalized : normalized.slice(0, newline);
  return firstLine === DISPATCH_INPUT_MARKER;
}

/** Redact credential assignments and secret token literals across the offline dispatch-input document. */
export function redactDispatchInputText(text: string): string {
  const redactedAssignments = redactSecretAssignments(text, {
    caseInsensitiveKeys: true,
    allowQuotedKeys: true,
    notificationProse: true,
  });
  return replaceSecrets(redactedAssignments);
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

function stripYamlScalarQuotes(raw: string): string {
  const trimmed = raw.replace(/\s+#.*$/u, '').trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Extract `appliesTo` architecture node IDs from an `archcontext.adr/v1` YAML frontmatter block. */
export function extractAdrAppliesTo(content: string): readonly string[] {
  const lines = content.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return [];
  const entries: string[] = [];
  let inAppliesTo = false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === '---' || trimmed === '...') break;
    if (inAppliesTo) {
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const itemMatch = /^\s*-\s+(.+)$/u.exec(line);
      if (itemMatch !== null) {
        const value = stripYamlScalarQuotes(itemMatch[1]!);
        if (value !== '') entries.push(value);
        continue;
      }
      if (!/^\s/u.test(line)) {
        inAppliesTo = false;
      } else {
        continue;
      }
    }
    const keyMatch = /^appliesTo\s*:\s*(.*)$/u.exec(line);
    if (keyMatch === null) continue;
    const inlineValue = keyMatch[1]!.replace(/\s+#.*$/u, '').trim();
    if (inlineValue === '') {
      inAppliesTo = true;
      continue;
    }
    if (inlineValue.startsWith('[') && inlineValue.endsWith(']')) {
      const inner = inlineValue.slice(1, -1);
      for (const part of inner.split(',')) {
        const value = stripYamlScalarQuotes(part);
        if (value !== '') entries.push(value);
      }
    } else {
      const value = stripYamlScalarQuotes(inlineValue);
      if (value !== '') entries.push(value);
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

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})/u;
const VERIFY_LINE = /^\s*(?:[-*•]\s+)?(?:\*\*|__)?(?:test|verify|verification|验证|测试)(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(.+)$/iu;

function isClosingFence(line: string, fenceChar: '`' | '~', fenceLen: number): boolean {
  let i = 0;
  while (i < 3 && i < line.length && line[i] === ' ') i += 1;
  const start = i;
  while (i < line.length && line[i] === fenceChar) i += 1;
  if (i - start < fenceLen) return false;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i === line.length;
}

function unwrapSingleBackticks(value: string): string {
  if (value.length >= 2 && value.startsWith('`') && value.endsWith('`') && !value.slice(1, -1).includes('`')) {
    return value.slice(1, -1).trim();
  }
  return value;
}

/** Extract `Test:` / `Verify:` verification command lines from an issue body, ignoring fenced code blocks. */
export function extractIssueVerificationCommands(body: string): readonly string[] {
  const lines = body.replace(/\r\n/gu, '\n').split('\n');
  const commands: string[] = [];
  const seen = new Set<string>();
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    if (fenceChar !== null) {
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openMatch = FENCE_OPEN.exec(line);
    if (openMatch !== null) {
      const marker = openMatch[1]!;
      const char = marker[0] as '`' | '~';
      const rest = line.slice(openMatch[0].length);
      if (char !== '`' || !rest.includes('`')) {
        fenceChar = char;
        fenceLen = marker.length;
        continue;
      }
    }
    const match = VERIFY_LINE.exec(line);
    if (match === null) continue;
    const command = unwrapSingleBackticks(match[1]!.trim());
    if (command !== '' && !seen.has(command)) {
      seen.add(command);
      commands.push(command);
    }
  }
  return Object.freeze(commands);
}

function isBotComment(comment: DispatchIssueCommentV1): boolean {
  if (comment.performed_via_github_app !== undefined && comment.performed_via_github_app !== null) {
    return true;
  }
  return typeof comment.author_login === 'string' && comment.author_login.toLowerCase().endsWith('[bot]');
}

type RelevantCommentKind = 'scope change' | 'decision' | 'boundary question' | 'comment';

function classifyRelevantIssueComment(comment: DispatchIssueCommentV1): RelevantCommentKind | null {
  if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) return null;
  const trimmed = comment.body.replace(/\r\n/gu, '\n').trim();
  if (trimmed === '') return null;
  const firstLine = trimmed.split('\n', 1)[0]!.trim();
  if (firstLine === SCOPE_CHANGE_HEADER) return 'scope change';
  if (firstLine === DECISION_HEADER) return 'decision';
  if (firstLine === BOUNDARY_QUESTION_HEADER) return 'boundary question';
  if (firstLine.startsWith('repo-harness ')) return null;
  return 'comment';
}

function scopeChangeAffectsBundle(body: string, bundleSet: ReadonlySet<number>): boolean {
  const affects = field(body, 'Affects');
  if (affects === null) return false;
  for (const match of affects.matchAll(/#([1-9][0-9]*)/gu)) {
    if (bundleSet.has(Number(match[1]))) return true;
  }
  return false;
}

function relevantParentComments(
  parentComments: BoardCommentPageV1 | null | undefined,
  bundleSet: ReadonlySet<number>,
): readonly { readonly kind: 'scope change' | 'decision'; readonly comment: BoardCommentV1 }[] {
  if (parentComments == null) return [];
  const relevant: { readonly kind: 'scope change' | 'decision'; readonly comment: BoardCommentV1 }[] = [];
  for (const comment of parentComments.comments) {
    if (!WRITE_ACCESS.has(comment.author_association) || isBotComment(comment)) continue;
    const firstLine = comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
    if (firstLine === DECISION_HEADER) {
      const parsed = parseDecisionComment(comment);
      if (parsed !== null && parsed.applies_to.some(issue => bundleSet.has(issue))) {
        relevant.push({ kind: 'decision', comment });
      }
      continue;
    }
    if (firstLine === SCOPE_CHANGE_HEADER && scopeChangeAffectsBundle(comment.body, bundleSet)) {
      relevant.push({ kind: 'scope change', comment });
    }
  }
  return relevant;
}

function formatPlanUnit(unit: readonly number[]): string {
  return unit.length === 1 ? `#${unit[0]}` : `[${unit.map(n => `#${n}`).join(', ')}]`;
}

function renderCommentEntry(kind: RelevantCommentKind, comment: BoardCommentV1): readonly string[] {
  const bodyLines = comment.body.replace(/\r\n/gu, '\n').trim().split('\n');
  return [
    `- [${kind}] ${comment.created_at} (${comment.url})`,
    ...bodyLines.map(line => (line === '' ? '' : `  ${line}`)),
  ];
}

/**
 * Render a deterministic, secret-redacted `.repo-harness/dispatch-input/<leadIssue>.md` bundle
 * prefixed with `<!-- repo-harness:dispatch-input v1 -->`.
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
  const verificationEntries: { readonly issue: number; readonly command: string }[] = [];
  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read?.status !== 'observed') continue;
    for (const command of extractIssueVerificationCommands(read.body)) {
      verificationEntries.push({ issue: issueNumber, command });
    }
  }

  const adrPaths = [...new Set(input.adr_paths)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const parentNotes = relevantParentComments(input.parent_comments, bundleSet);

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
    `- Branch: ${input.branch}`,
    ...(input.coordinator == null ? [] : [`- Coordinator: ${input.coordinator}`]),
    '- Claim URLs:',
    ...(orderedClaims.length === 0
      ? ['  - (none)']
      : orderedClaims.map(claim => `  - #${claim.issue}: ${claim.url}`)),
    '',
    '## Parent Plan Slice',
    '',
    ...(input.plan_comment_url == null ? [] : [`- Plan comment: ${input.plan_comment_url}`]),
    `- Merge order position: ${unitPosition === -1 ? 'unlisted' : `${unitPosition + 1} of ${orderUnits.length}`}`,
    `- Merge order: ${formattedOrder.length === 0 ? '(empty)' : formattedOrder.join(', ')}`,
    ...(input.plan.holds.length === 0
      ? ['- Active holds: none']
      : ['- Active holds:', ...input.plan.holds.map(hold => `  - #${hold.issue}: ${hold.reason}`)]),
    ...(input.parent_comments?.truncated === true
      ? [`- Parent comments: unavailable: older parent comments truncated${input.parent === undefined ? '' : `; run \`gh issue view ${input.parent} --comments\` for full history`}`]
      : []),
    ...(parentNotes.length === 0
      ? []
      : ['', '### Relevant Parent Decisions and Scope Changes', '', ...parentNotes.flatMap(entry => renderCommentEntry(entry.kind, entry.comment))]),
    '',
    '## Matching ADRs',
    '',
    ...(adrPaths.length === 0 ? ['None.'] : adrPaths.map(path => `- \`${path}\``)),
    '',
    '## Verification Commands',
    '',
    ...(verificationEntries.length === 0
      ? ['None declared in issue body.']
      : verificationEntries.map(entry => `- #${entry.issue}: ${entry.command.includes('`') ? entry.command : `\`${entry.command}\``}`)),
    '',
    '## Bundle Issues',
  ];

  for (const issueNumber of bundleIssues) {
    const read = issueByNumber.get(issueNumber);
    if (read === undefined) {
      sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue document not available');
      continue;
    }
    if (read.status === 'unavailable') {
      sections.push('', `### Issue #${issueNumber}${read.title ? `: ${read.title}` : ''}`, '', `unavailable: ${read.reason}`);
      continue;
    }
    sections.push('', `### Issue #${issueNumber}${read.title ? `: ${read.title}` : ''}`, '', '#### Body', '');
    const trimmedBody = read.body.replace(/\r\n/gu, '\n').trim();
    sections.push(trimmedBody === '' ? '(empty issue body)' : trimmedBody);
    sections.push('', '#### Relevant Comments', '');
    if (read.comments == null) {
      sections.push('unavailable: issue comments not available');
    } else {
      if (read.comments.truncated) {
        sections.push(`unavailable: older comments truncated; run \`gh issue view ${issueNumber} --comments\` for full history`);
      }
      const relevant = read.comments.comments
        .map(comment => ({ kind: classifyRelevantIssueComment(comment), comment }))
        .filter((entry): entry is { readonly kind: RelevantCommentKind; readonly comment: DispatchIssueCommentV1 } => entry.kind !== null);
      if (relevant.length === 0) {
        sections.push('None.');
      } else {
        for (const entry of relevant) {
          sections.push(...renderCommentEntry(entry.kind, entry.comment));
        }
      }
    }
  }

  sections.push('');
  const normalizedBody = sections.join('\n').replace(/\r\n/gu, '\n');
  return `${DISPATCH_INPUT_MARKER}\n${redactDispatchInputText(normalizedBody)}`;
}
