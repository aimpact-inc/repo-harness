import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { ACCEPTANCE_RECORD_HEADER, type BoardRequiredCheckV1 } from '../board-contract';
import { readPmWorkContract } from '../pm-work-intent';
import { sha256Hex } from '../../evidence/sha256';
import { acceptanceReviewRound, isReviewThreadId } from '../../review/review-publish';
import type { InstallProfile } from '../../skill-surface/plugin-manifest';
import { redactReviewInputText } from '../../security/review-input-redaction';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  parseAcceptanceDisposition,
  parseAcceptanceRecord,
  parseRecordFindingEntries,
  protocolComments,
  WRITE_ACCESS,
  type BoardCommentPageV1,
  type BoardCommentV1,
} from '../source';

export interface ReviewOpenThreadV1 {
  readonly id: string;
  readonly round: number;
  readonly finding: string | null;
  readonly url: string | null;
}

export type ReviewOpenThreadsStateV1 =
  | { readonly status: 'observed'; readonly threads: readonly ReviewOpenThreadV1[] }
  | { readonly status: 'unavailable'; readonly reason: string };

const REVIEW_THREAD_FINDING = /^\*\*(P[0-2]\s+[^*\r\n]+)\*\*/u;

/**
 * Open earlier-round `review publish` threads eligible for `confirmed_fixed`:
 * unresolved threads (`PRRT_...` node IDs on `local`, REST root comment IDs on `cloud`)
 * whose first comment belongs to a write-access acceptance review from a round strictly
 * before `beforeRound`. Duplicate finding headers remain separate entries under their
 * distinct thread IDs.
 */
export interface ReviewPublishThreadSourceV1 {
  readonly id: string;
  readonly resolved: boolean;
  readonly body: string;
  readonly url: string;
  readonly review_body: string;
  readonly author_association: string;
}

export function extractOpenReviewPublishThreads(
  rawThreads: readonly ReviewPublishThreadSourceV1[],
  beforeRound: number,
  profile: InstallProfile = 'local',
): ReviewOpenThreadV1[] {
  if (!Number.isSafeInteger(beforeRound) || beforeRound < 1) return [];
  const threads: ReviewOpenThreadV1[] = [];
  const seenIds = new Set<string>();
  for (const node of rawThreads) {
    if (node.resolved || !isReviewThreadId(node.id, profile) || seenIds.has(node.id)) continue;
    const { id, review_body: reviewBody, author_association: association } = node;
    if (!WRITE_ACCESS.has(association)) continue;
    const round = acceptanceReviewRound(reviewBody);
    if (round === null || !Number.isSafeInteger(round) || round < 1 || round >= beforeRound) continue;
    const firstLine = node.body.split(/\r?\n/u).find(line => line.trim() !== '')?.trim() ?? '';
    const findingMatch = REVIEW_THREAD_FINDING.exec(firstLine);
    const finding = findingMatch === null ? null : findingMatch[1]!.trim();
    const rawUrl = node.url.trim();
    const url = rawUrl !== '' && !/[\r\n]/u.test(rawUrl) ? rawUrl : null;
    seenIds.add(id);
    threads.push(Object.freeze({ id, round, finding, url }));
  }
  return threads.sort((left, right) => left.round - right.round || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export type ReviewTextReadV1 =
  | { readonly status: 'observed'; readonly text: string }
  | { readonly status: 'unavailable'; readonly reason: string };

export type ReviewIssueCommentsV1 =
  | { readonly status: 'observed'; readonly page: BoardCommentPageV1 }
  | { readonly status: 'unavailable'; readonly reason: string };
export type ReviewIssueReadV1 =
  | { readonly status: 'observed'; readonly issue: number; readonly title: string | null; readonly body: string; readonly comments?: ReviewIssueCommentsV1 }
  | { readonly status: 'unavailable'; readonly issue: number; readonly reason: string };

export interface ReviewInputDocumentV1 {
  readonly pr: number;
  readonly round: number;
  readonly head_sha: string;
  readonly base_ref?: string;
  readonly base_sha?: string;
  readonly closed_issues: readonly number[];
  readonly issue_reads: readonly ReviewIssueReadV1[];
  readonly pr_body: ReviewTextReadV1;
  readonly comments?: BoardCommentPageV1 | null;
  readonly open_threads?: ReviewOpenThreadsStateV1;
  readonly required_check?: BoardRequiredCheckV1;
}

const ISSUE_REVIEW_SECTIONS = ['Goal', 'Do', 'Acceptance', 'Out of scope'] as const;
const REVIEW_INPUT_MARKER = /^<!-- repo-harness-review-input:v1 pr=(?<pr>[1-9][0-9]*) round=(?<round>[1-9][0-9]*) sha256=(?<sha>[0-9a-f]{64}) -->$/u;

export function reviewInputRelativePath(pr: number, round: number): string {
  return `.repo-harness/review-input/${pr}-${round}.md`;
}

/** Prefix review-input packets with an integrity-bound ownership marker so existing user/edited files are never overwritten. */
export function withReviewInputOwnershipMarker(pr: number, round: number, body: string): string {
  const normalizedBody = body.replace(/\r\n/gu, '\n');
  return `<!-- repo-harness-review-input:v1 pr=${pr} round=${round} sha256=${sha256Hex(normalizedBody)} -->\n${normalizedBody}`;
}

/** True only when `content` carries a matching `repo-harness-review-input:v1` header whose SHA-256 matches lines 2..end verbatim. */
export function isHarnessOwnedReviewInput(content: string, pr: number, round: number): boolean {
  const normalized = content.replace(/\r\n/gu, '\n');
  const newline = normalized.indexOf('\n');
  if (newline === -1) return false;
  const match = REVIEW_INPUT_MARKER.exec(normalized.slice(0, newline));
  if (match === null) return false;
  const body = normalized.slice(newline + 1);
  return Number(match.groups?.pr) === pr
    && Number(match.groups?.round) === round
    && match.groups?.sha === sha256Hex(body);
}

function headingPlainText(node: Nodes): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node && Array.isArray(node.children)) return node.children.map(headingPlainText).join('');
  return '';
}

const ISSUE_REVIEW_SECTION_ALIASES: Readonly<Record<(typeof ISSUE_REVIEW_SECTIONS)[number], readonly string[]>> = {
  Goal: ['goal', '目标'],
  Do: ['do', '要做的'],
  Acceptance: ['acceptance', '验收'],
  'Out of scope': ['out of scope', '不做'],
};

export function matchIssueReviewSection(title: string): (typeof ISSUE_REVIEW_SECTIONS)[number] | null {
  const parts = title
    .split('/')
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0);
  if (parts.length === 0) return null;
  const last = parts[parts.length - 1]!;
  const first = parts.length === 2 ? parts[0]! : null;
  return ISSUE_REVIEW_SECTIONS.find(section => {
    const aliases = ISSUE_REVIEW_SECTION_ALIASES[section];
    return aliases.includes(last) || (first !== null && aliases.includes(first));
  }) ?? null;
}

const ISSUE_SECTION_BLOCK_ONLY_EXTENSIONS = [
  { disable: { null: ['attention', 'labelStartLink', 'labelStartImage', 'labelEnd'] } },
];
const CANDIDATE_INLINE_HEADING_MARKERS = /[*_\[\]]/u;
const MAX_CANDIDATE_HEADING_CHARS = 160;
const MAX_CANDIDATE_HEADING_BYTES = 256;
const MAX_ISSUE_SECTION_CONTAINER_DEPTH = 2;
const MAX_ISSUE_SECTION_INDENT_COLS = 4;

function matchContainerMarker(
  normalized: string,
  pos: number,
  lineEnd: number,
): { readonly nextPos: number; readonly punctIdx: number; readonly isList: boolean } | null {
  let spaces = 0;
  while (spaces < 3 && pos + spaces < lineEnd && normalized[pos + spaces] === ' ') spaces++;
  const cur = pos + spaces;
  if (cur >= lineEnd) return null;
  const ch = normalized[cur]!;
  if (ch === '>') {
    const after = cur + 1;
    const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
    return { nextPos, punctIdx: cur, isList: false };
  }
  if (ch === '-' || ch === '+' || ch === '*') {
    const after = cur + 1;
    if (after >= lineEnd || normalized[after] === ' ' || normalized[after] === '\t') {
      const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
      return { nextPos, punctIdx: cur, isList: true };
    }
    return null;
  }
  if (ch >= '0' && ch <= '9') {
    let dEnd = cur;
    while (dEnd < lineEnd && dEnd - cur < 9 && normalized[dEnd]! >= '0' && normalized[dEnd]! <= '9') dEnd++;
    if (dEnd < lineEnd && (normalized[dEnd] === '.' || normalized[dEnd] === ')')) {
      const after = dEnd + 1;
      if (after >= lineEnd || normalized[after] === ' ' || normalized[after] === '\t') {
        const nextPos = after < lineEnd && (normalized[after] === ' ' || normalized[after] === '\t') ? after + 1 : after;
        return { nextPos, punctIdx: dEnd, isList: true };
      }
    }
  }
  return null;
}

function boundIssueSectionBlockNesting(normalized: string): string {
  const out: string[] = [];
  let changed = false;
  let inList = false;
  let lineStart = 0;
  while (lineStart <= normalized.length) {
    const nl = normalized.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? normalized.length : nl;
    let contentStart = lineStart;
    let indentCols = 0;
    while (contentStart < lineEnd && (normalized[contentStart] === ' ' || normalized[contentStart] === '\t')) {
      indentCols += normalized[contentStart] === '\t' ? 4 : 1;
      contentStart++;
    }
    const maskIndices: number[] = [];
    if (contentStart >= lineEnd) {
      inList = false;
    } else if (inList && indentCols >= 2) {
      let pos = contentStart;
      let keptQuote = false;
      while (pos < lineEnd) {
        const marker = matchContainerMarker(normalized, pos, lineEnd);
        if (marker === null) break;
        if (!marker.isList && !keptQuote) {
          keptQuote = true;
        } else {
          maskIndices.push(marker.punctIdx);
        }
        pos = marker.nextPos;
      }
    } else if (indentCols < MAX_ISSUE_SECTION_INDENT_COLS) {
      let markers = 0;
      let firstWasList = false;
      let pos = lineStart;
      while (pos < lineEnd) {
        const marker = matchContainerMarker(normalized, pos, lineEnd);
        if (marker === null) break;
        if (markers === 0) firstWasList = marker.isList;
        if (markers >= MAX_ISSUE_SECTION_CONTAINER_DEPTH) {
          maskIndices.push(marker.punctIdx);
        }
        markers++;
        pos = marker.nextPos;
      }
      if (indentCols < 2) {
        inList = firstWasList;
      }
    }
    if (maskIndices.length > 0) {
      if (!changed) {
        if (lineStart > 0) out.push(normalized.slice(0, lineStart));
        changed = true;
      }
      let prev = lineStart;
      for (const idx of maskIndices) {
        if (idx > prev) out.push(normalized.slice(prev, idx));
        out.push('x');
        prev = idx + 1;
      }
      if (prev < lineEnd) out.push(normalized.slice(prev, lineEnd));
    } else if (changed) {
      out.push(normalized.slice(lineStart, lineEnd));
    }
    if (nl === -1) break;
    if (changed) out.push('\n');
    lineStart = nl + 1;
  }
  return changed ? out.join('') : normalized;
}

function resolveCandidateHeadingTitle(normalized: string, node: Nodes, start: number, end: number): (typeof ISSUE_REVIEW_SECTIONS)[number] | null {
  const rawTitle = headingPlainText(node);
  const direct = matchIssueReviewSection(rawTitle);
  if (direct !== null) return direct;
  if (rawTitle.length > MAX_CANDIDATE_HEADING_CHARS || (end - start) > MAX_CANDIDATE_HEADING_BYTES || !CANDIDATE_INLINE_HEADING_MARKERS.test(rawTitle)) {
    return null;
  }
  const reparsed = fromMarkdown(normalized.slice(start, end)).children[0];
  return reparsed?.type === 'heading' ? matchIssueReviewSection(headingPlainText(reparsed)) : null;
}

/** Extract only Goal, Do, Acceptance, and Out of scope markdown sections from top-level AST headings (ATX, closing-hash, Setext). */
export function extractIssueReviewSections(body: string): Readonly<Record<(typeof ISSUE_REVIEW_SECTIONS)[number], string | null>> {
  const normalized = body.replace(/\r\n/gu, '\n');
  const parseInput = boundIssueSectionBlockNesting(normalized);
  // Disable document-wide inline emphasis/link matching and deep block container nesting so adversarial inputs stay linear, then re-parse only short candidate headings.
  const tree = fromMarkdown(parseInput, { extensions: ISSUE_SECTION_BLOCK_ONLY_EXTENSIONS });
  const headings = new Map<string, string>();
  let active: (typeof ISSUE_REVIEW_SECTIONS)[number] | null = null;
  let contentStart = 0;
  const flush = (endOffset: number) => {
    if (active !== null) {
      const text = normalized.slice(contentStart, endOffset).trim();
      if (text !== '') headings.set(active, text);
    }
    active = null;
  };
  for (const node of tree.children) {
    if (node.type !== 'heading' || node.depth > 2) continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    flush(start);
    active = resolveCandidateHeadingTitle(normalized, node, start, end);
    contentStart = end;
  }
  flush(normalized.length);
  return {
    Goal: headings.get('Goal') ?? null,
    Do: headings.get('Do') ?? null,
    Acceptance: headings.get('Acceptance') ?? null,
    'Out of scope': headings.get('Out of scope') ?? null,
  };
}

function renderCheckStatusLines(check?: BoardRequiredCheckV1): readonly string[] {
  if (check === undefined) return [`Required / CI: unavailable: status not queried`];
  if (check.status === 'unavailable') return [`Required / CI: unavailable: ${check.reason}`];
  const completed = 'completed_at' in check ? ` (completed ${check.completed_at})` : '';
  return [
    `Required / CI: ${check.status}${completed}`,
    ...check.contexts.map(ctx => `- ${ctx.name}: ${ctx.status}`),
  ];
}

function renderProtocolFindingsLines(input: ReviewInputDocumentV1): readonly string[] {
  const lines: string[] = ['### Acceptance Records and Findings'];
  if (input.comments == null) {
    lines.push('unavailable: PR comments not available');
  } else {
    const startLen = lines.length;
    if (input.comments.truncated) {
      lines.push('unavailable: older PR comments truncated; protocol records may be incomplete');
    }
    for (const record of protocolComments(input.comments, ACCEPTANCE_RECORD_HEADER)) {
      const rows = parseAcceptanceRecord(record);
      if (rows === null) {
        lines.push(`- Record ${record.url}: unavailable: acceptance record unparsed`);
        continue;
      }
      const earlier = rows.filter(row => row.round < input.round || row.subject_sha !== input.head_sha);
      if (earlier.length === 0) continue;
      for (const row of earlier) {
        lines.push(`- Round ${row.round} | ${row.seat ?? 'unknown'} | ${row.verdict} | Subject ${row.subject_sha} | Record ${row.claim ?? 'none'} | ${record.url}`);
      }
      const entries = parseRecordFindingEntries(record);
      if (entries !== null) {
        const bodyLines = record.body.replace(/\r\n/gu, '\n').split('\n');
        const idx = bodyLines.findIndex(line => line.trim() === 'Findings:');
        if (idx >= 0) {
          for (const rawLine of bodyLines.slice(idx + 1)) {
            if (/^- P[0-3]\s+/u.test(rawLine.trim())) lines.push(`  ${rawLine.trim()}`);
          }
        }
      }
    }
    for (const dispComment of protocolComments(input.comments, ACCEPTANCE_DISPOSITION_HEADER)) {
      const disp = parseAcceptanceDisposition(dispComment);
      if (disp !== null) {
        lines.push(`- Disposition ${dispComment.url} | Record ${disp.record} | Subject ${disp.subject_sha} | Findings: ${disp.findings.join(', ')}`);
      }
    }
    if (lines.length === startLen) lines.push('None.');
  }
  lines.push('', '### Open Review-Publish Threads');
  if (input.open_threads === undefined) {
    lines.push(`None (round ${input.round}; open thread lookup applies to delta checks).`);
  } else if (input.open_threads.status === 'unavailable') {
    lines.push(`unavailable: ${input.open_threads.reason}`);
  } else if (input.open_threads.threads.length === 0) {
    lines.push('None.');
  } else {
    for (const thread of input.open_threads.threads) {
      lines.push(`- ${thread.id} | ${thread.finding ?? '(no finding header)'} (round ${thread.round})${thread.url === null ? '' : ` | ${thread.url}`}`);
    }
  }
  return lines;
}

/** Only the same complete, verified issue thread that the PM/worker contract parser reads. */
function renderIssueWorkContract(read: Extract<ReviewIssueReadV1, {status:'observed'}>, linkedComments: readonly BoardCommentV1[], incompleteIssues: readonly number[]): string[] {
  const lines = ['', '#### PM Work Contract (issue thread, observed evidence)'];
  if (read.comments === undefined || read.comments.status === 'unavailable') {
    lines.push(`unknown: ${read.comments?.status === 'unavailable' ? read.comments.reason : 'issue comments not available'}. Read this issue's comments before judging PM intent; do not infer no instruction.`);
    return lines;
  }
  if (read.comments.page.truncated) {
    lines.push('unknown: issue comments were truncated; current PM instruction/scope cannot be established. Read the complete issue thread before judging PM intent.');
    return lines;
  }
  const contract = readPmWorkContract(linkedComments, read.issue);
  const scopeIncomplete = incompleteIssues.length > 0;
  if (scopeIncomplete) lines.push(`Scope observation incomplete: comments of linked issues ${incompleteIssues.map(issue => `#${issue}`).join(", ")} are unavailable or truncated; they may affect this issue.`);
  const instruction=contract.instruction;
  if (!instruction) {
    lines.push('No recognized PM instruction in the complete observed issue thread. Review the issue body and applicable acceptance evidence.');
  } else {
    lines.push(`Latest PM instruction: ${instruction.url} (created ${instruction.created_at}; author association ${instruction.author_association})`, '', instruction.body);
  }
  lines.push('', 'Subsequent material scope changes:');
  if (contract.scope_changes.length === 0) lines.push(scopeIncomplete ? 'None observed in available complete issue threads; other scope changes unknown.' : 'None observed in the complete linked issue threads.');
  for (const change of contract.scope_changes) lines.push('', `Scope change: ${change.url} (created ${change.created_at}; author association ${change.author_association})`, '', change.body);
  if (contract.work_intent !== null) lines.push('', `${scopeIncomplete ? 'Observed work intent (linked scope incomplete)' : 'Current work intent'}: ${JSON.stringify(contract.work_intent)}`);
  else lines.push('', 'Current work intent: not specified by a recognized PM contract.');
  return lines;
}

/**
 * Render `.repo-harness/review-input/<pr>-<round>.md` with strictly 4 structured parts:
 * 1. Closed issues (body and latest observed PM instruction/scope),
 * 2. PR body,
 * 3. Earlier-round protocol findings, dispositions, and open review-publish threads (no third-party comments or emails),
 * 4. CI status (`Required / CI`) for the subject SHA,
 * redacted over the entire document before leaving this function.
 */
export function renderReviewInputDocument(input: ReviewInputDocumentV1): string {
  const sections: string[] = [
    `# Review Input: PR #${input.pr} (Round ${input.round})`,
    '',
    `Subject SHA: ${input.head_sha}`,
    ...(input.base_ref === undefined ? [] : [`Base ref: ${input.base_ref}`]),
    ...(input.base_sha === undefined ? [] : [
      `Base SHA: ${input.base_sha}`,
      `Full PR diff base: ${input.base_ref ? `${input.base_ref} (${input.base_sha})` : input.base_sha} — use \`git diff ${input.base_sha}...${input.head_sha}\` for the full PR diff.`,
    ]),
    '',
    '## 1. Closed Issues',
  ];
  if (input.closed_issues.length === 0) {
    sections.push('', `unavailable: no closed issues linked on PR #${input.pr}`);
  } else {
    const byNumber = new Map(input.issue_reads.map(read => [read.issue, read] as const));
    const linkedComments: BoardCommentV1[] = [];
    const incompleteIssues: number[] = [];
    for (const number of new Set(input.closed_issues)) {
      const read = byNumber.get(number);
      if (read?.status === 'observed' && read.comments?.status === 'observed' && !read.comments.page.truncated) linkedComments.push(...read.comments.page.comments);
      else incompleteIssues.push(number);
    }
    for (const issueNumber of input.closed_issues) {
      const read = byNumber.get(issueNumber);
      if (read === undefined) {
        sections.push('', `### Issue #${issueNumber}`, '', 'unavailable: issue read not available');
        continue;
      }
      if (read.status === 'unavailable') {
        sections.push('', `### Issue #${issueNumber}`, '', `unavailable: ${read.reason}`);
        continue;
      }
      sections.push('', `### Issue #${issueNumber}${read.title ? `: ${read.title}` : ''}`);
      const extracted = extractIssueReviewSections(read.body);
      for (const section of ISSUE_REVIEW_SECTIONS) {
        sections.push('', `#### ${section}`, extracted[section] ?? '(not specified)');
      }
      sections.push(...renderIssueWorkContract(read,linkedComments,incompleteIssues));
    }
  }
  sections.push('', '## 2. PR Body', '');
  if (input.pr_body.status === 'unavailable') {
    sections.push(`unavailable: ${input.pr_body.reason}`);
  } else {
    const trimmed = input.pr_body.text.trim();
    sections.push(trimmed === '' ? '(empty PR body)' : trimmed);
  }
  sections.push('', '## 3. Earlier-Round Protocol Findings and Dispositions', '', ...renderProtocolFindingsLines(input));
  sections.push('', '## 4. CI Status for Subject SHA', '', `Subject SHA: ${input.head_sha}`);
  sections.push(...renderCheckStatusLines(input.required_check));
  sections.push('');
  return withReviewInputOwnershipMarker(input.pr, input.round, redactReviewInputText(sections.join('\n')));
}
