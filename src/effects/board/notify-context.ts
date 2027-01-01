import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { bodyLinks } from '../../core/board/board-contract';
import { readMergeHold, type BoardMergeHoldV1 } from '../../core/board/merge-hold';
import { classifyBoardBlockedContext, type BlockedBoardContextV1 } from '../../core/board/notify-policy';
import { githubRemoteRepository, type BoardCommentPageV1 } from '../../core/board/source';
import type { NotifyChannel } from '../../core/decision/notify-relay-record';
import { isRecord } from '../../core/evidence/is-record';
import { readRegisteredRepoHarnessRepos } from '../repo-registry';
import { seatBranch } from './board-snapshot/collect-seat-observations';
import { readGhJson, type GhCallResult } from './collect-gh';
import { readIssueComments, readLocalRepositoryId } from './github-reads';

const BLOCKED_CLASSIFY_TIMEOUT_MS = 4_000;
const MAX_LINKED_ISSUES_FOR_BLOCKED_CLASSIFY = 12;
const PR_API_REPO_PATTERN = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\//i;
const PR_HTML_REPO_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/[1-9][0-9]*(?:$|[/?#])/i;

export interface OwnerNotifyDeliveryV1 {
  readonly status: 'sent' | 'failed' | 'not_configured';
  readonly succeeded_channels: readonly NotifyChannel[];
  readonly failed_channels: readonly NotifyChannel[];
  readonly channel_chunks_sent?: Readonly<Partial<Record<NotifyChannel, number>>>;
  readonly channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  readonly channel_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

/** Core notify port; composition root (`src/cli/index.ts`) supplies `postNotifyEventDetailed` when `peer-runtime` is selected. */
export type OwnerDigestNotify = (
  env: NodeJS.ProcessEnv,
  event: {
    readonly repository: string | null;
    readonly kind: string;
    readonly data: Record<string, unknown>;
    readonly text: string;
    readonly skip_channels?: readonly NotifyChannel[];
    readonly skip_chunks?: Readonly<Partial<Record<NotifyChannel, number>>>;
    readonly skip_channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
    readonly skip_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
  },
) => Promise<OwnerNotifyDeliveryV1>;

export interface BlockedTurnBoardClassifyPorts {
  readonly env?: NodeJS.ProcessEnv;
  readonly gh_bin?: string;
  readonly timeout_ms?: number;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  readonly resolve_repo_root?: (facts: { readonly cwd: string | null; readonly repository: string | null }) => string | null;
  readonly read_branch?: (cwd: string | null) => string | null;
  readonly resolve_open_pr?: (repoRoot: string, input: { readonly issue_number: number | null; readonly branch: string | null }) => number | null;
  readonly read_comments?: (repoRoot: string, number: number) => BoardCommentPageV1;
  readonly read_pr?: (repoRoot: string, prNumber: number) => {
    readonly head_sha: string | null;
    readonly files: readonly string[] | null;
    readonly labels: readonly string[];
    readonly linked_issues?: readonly number[];
  } | null;
  readonly read_issue_labels?: (repoRoot: string, issueNumber: number) => readonly string[];
  readonly read_issue_metadata?: (repoRoot: string, issueNumber: number) => {
    readonly state: 'open' | 'closed' | null;
    readonly labels: readonly string[];
  };
}

function positiveInteger(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9][0-9]*$/u.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const registeredRepoIdCache = new Map<string, string | null>();

function resolveRepoRootForBlockedTerminal(
  facts: { readonly cwd: string | null; readonly repository: string | null },
  env: NodeJS.ProcessEnv,
): string | null {
  if (facts.cwd !== null && existsSync(facts.cwd)) {
    try {
      if (statSync(facts.cwd).isDirectory()) return facts.cwd;
    } catch { /* fall through to registered repos */ }
  }
  if (facts.repository === null) return null;
  const repos = readRegisteredRepoHarnessRepos({ env });
  for (const repo of repos) {
    if (basename(repo.path) === facts.repository) return repo.path;
  }
  if (/^[1-9][0-9]*$/u.test(facts.repository)) {
    for (const repo of repos) {
      let repoId = registeredRepoIdCache.get(repo.path);
      if (repoId === undefined) {
        try {
          const resolved = readLocalRepositoryId(
            { repo_root: repo.path, timeout_ms: BLOCKED_CLASSIFY_TIMEOUT_MS },
            url => githubRemoteRepository(url) !== null,
          );
          repoId = resolved === null ? null : String(resolved);
        } catch {
          repoId = null;
        }
        registeredRepoIdCache.set(repo.path, repoId);
      }
      if (repoId === facts.repository) return repo.path;
    }
  }
  return null;
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const names: string[] = [];
  for (const entry of rawLabels) {
    if (typeof entry === 'string') names.push(entry);
    else if (isRecord(entry) && typeof entry.name === 'string') names.push(entry.name);
  }
  return names;
}

function pullRequestRepositoryFullName(pr: Record<string, unknown>): string {
  if (isRecord(pr.base) && isRecord(pr.base.repo) && typeof pr.base.repo.full_name === 'string' && pr.base.repo.full_name.trim() !== '') {
    return pr.base.repo.full_name.trim();
  }
  if (typeof pr.url === 'string') {
    const apiMatch = PR_API_REPO_PATTERN.exec(pr.url.trim());
    if (apiMatch !== null) return apiMatch[1]!;
  }
  if (typeof pr.html_url === 'string') {
    const htmlMatch = PR_HTML_REPO_PATTERN.exec(pr.html_url.trim());
    if (htmlMatch !== null) return htmlMatch[1]!;
  }
  return '';
}

function defaultReadPullRequestMetadata(
  repoRoot: string,
  prNumber: number,
  ports: BlockedTurnBoardClassifyPorts,
) {
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const pr = readGhJson(ghInput, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/pulls/${prNumber}`]);
  if (!isRecord(pr)) return null;
  const head = isRecord(pr.head) && typeof pr.head.sha === 'string' ? pr.head.sha : null;
  const labels = extractLabelNames(pr.labels);
  const repoFullName = pullRequestRepositoryFullName(pr);
  const body = typeof pr.body === 'string' ? pr.body : '';
  const links = bodyLinks(repoFullName, body);
  const linked_issues = [...new Set([...links.closes, ...links.refs])];
  const changedFilesCount = typeof pr.changed_files === 'number' ? pr.changed_files : null;
  let files: string[] | null = null;
  try {
    const filePages = readGhJson(ghInput, ['api', '--hostname', 'github.com', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100`]);
    if (Array.isArray(filePages) && filePages.every(Array.isArray)) {
      const paths = new Set<string>();
      const entries = filePages.flat();
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        if (typeof entry.filename === 'string' && entry.filename !== '') paths.add(entry.filename);
        if (typeof entry.previous_filename === 'string' && entry.previous_filename !== '') paths.add(entry.previous_filename);
      }
      if (changedFilesCount === null || entries.length >= changedFilesCount) {
        files = [...paths];
      }
    }
  } catch {
    files = null;
  }
  return { head_sha: head, files, labels, linked_issues };
}

function defaultResolveOpenPullRequest(
  repoRoot: string,
  input: { readonly issue_number: number | null; readonly branch: string | null },
  ports: BlockedTurnBoardClassifyPorts,
): number | null {
  const branch = input.branch !== null && input.branch !== '' && input.branch !== 'main' && input.branch !== 'master'
    ? input.branch
    : null;
  if (input.issue_number === null && branch === null) return null;
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const pages = readGhJson(ghInput, ['api', '--hostname', 'github.com', '--paginate', '--slurp', 'repos/{owner}/{repo}/pulls?state=open&per_page=100']);
  if (!Array.isArray(pages)) return null;
  const rawPrs = pages.every(Array.isArray) ? pages.flat() : pages;
  const both: number[] = [];
  const byBranch: number[] = [];
  const byIssue: number[] = [];
  for (const entry of rawPrs) {
    if (!isRecord(entry) || typeof entry.number !== 'number' || !Number.isSafeInteger(entry.number) || entry.number < 1) continue;
    const headRef = isRecord(entry.head) && typeof entry.head.ref === 'string' ? entry.head.ref : null;
    const headRepoFullName = isRecord(entry.head) && isRecord(entry.head.repo) && typeof entry.head.repo.full_name === 'string'
      ? entry.head.repo.full_name
      : null;
    const baseRef = isRecord(entry.base) && typeof entry.base.ref === 'string' ? entry.base.ref : null;
    const repoFullName = pullRequestRepositoryFullName(entry);
    const body = typeof entry.body === 'string' ? entry.body : '';
    const isSameRepoHead = headRepoFullName === null || repoFullName === '' || headRepoFullName.toLowerCase() === repoFullName.toLowerCase();
    const matchesBranch = branch !== null && isSameRepoHead && headRef === branch && headRef !== baseRef;
    let linksIssue = false;
    if (input.issue_number !== null) {
      const links = bodyLinks(repoFullName, body);
      linksIssue = links.closes.includes(input.issue_number) || links.refs.includes(input.issue_number);
    }
    if (matchesBranch && linksIssue) both.push(entry.number);
    else if (matchesBranch) byBranch.push(entry.number);
    else if (linksIssue) byIssue.push(entry.number);
  }
  const pick = (numbers: number[]): number | null => (numbers.length === 0 ? null : Math.max(...numbers));
  return pick(both) ?? pick(byBranch) ?? (branch !== null ? null : pick(byIssue));
}

function defaultReadIssueMetadata(
  repoRoot: string,
  issueNumber: number,
  ports: BlockedTurnBoardClassifyPorts,
): { readonly state: 'open' | 'closed' | null; readonly labels: readonly string[] } {
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const issue = readGhJson(ghInput, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/issues/${issueNumber}`]);
  if (!isRecord(issue)) return { state: null, labels: [] };
  const rawState = typeof issue.state === 'string' ? issue.state.trim().toLowerCase() : '';
  const state = rawState === 'open' || rawState === 'closed' ? rawState : null;
  return { state, labels: extractLabelNames(issue.labels) };
}

/** Board-derived park / I1-I2 classifier for `agent.blocked` turns in `rh herdr notify relay`. */
export function classifyBlockedTurnFromBoard(
  facts: {
    readonly terminal: string;
    readonly cwd: string | null;
    readonly repository: string | null;
    readonly task: string | undefined;
    readonly labels: Readonly<Record<string, string | undefined>>;
    readonly blocked_kind: string | null;
  },
  ports: BlockedTurnBoardClassifyPorts = {},
): BlockedBoardContextV1 | null {
  let prNumber = positiveInteger(facts.labels['repo-harness.pr']);
  const issueNumber = positiveInteger(facts.labels['repo-harness.issue']) ?? positiveInteger(facts.task);
  const parentNumber = positiveInteger(facts.labels['repo-harness.parent']);
  if (prNumber === null && issueNumber === null && parentNumber === null) return null;

  const env = ports.env ?? process.env;
  const repoRoot = ports.resolve_repo_root
    ? ports.resolve_repo_root({ cwd: facts.cwd, repository: facts.repository })
    : resolveRepoRootForBlockedTerminal({ cwd: facts.cwd, repository: facts.repository }, env);
  if (repoRoot === null) return null;

  if (prNumber === null) {
    let branch: string | null = null;
    try {
      branch = ports.read_branch ? ports.read_branch(facts.cwd) : seatBranch(facts.cwd);
    } catch {
      branch = null;
    }
    try {
      prNumber = ports.resolve_open_pr
        ? ports.resolve_open_pr(repoRoot, { issue_number: issueNumber, branch })
        : defaultResolveOpenPullRequest(repoRoot, { issue_number: issueNumber, branch }, ports);
    } catch {
      prNumber = null;
    }
  }

  const readComments = (number: number): BoardCommentPageV1 | null => {
    try {
      return ports.read_comments
        ? ports.read_comments(repoRoot, number)
        : readIssueComments(
            { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner },
            '{owner}/{repo}',
            number,
          );
    } catch {
      return null;
    }
  };

  let prHold = null;
  let prFiles: readonly string[] | null | undefined = undefined;
  let prLabels: readonly string[] | undefined = undefined;
  let linkedIssues: readonly number[] = [];
  if (prNumber !== null) {
    let meta: {
      readonly head_sha: string | null;
      readonly files: readonly string[] | null;
      readonly labels: readonly string[];
      readonly linked_issues?: readonly number[];
    } | null = null;
    try {
      meta = ports.read_pr ? ports.read_pr(repoRoot, prNumber) : defaultReadPullRequestMetadata(repoRoot, prNumber, ports);
    } catch {
      meta = null;
    }
    if (meta !== null) {
      prFiles = meta.files;
      prLabels = meta.labels;
      linkedIssues = meta.linked_issues ?? [];
    }
    const prComments = readComments(prNumber);
    if (prComments !== null) prHold = readMergeHold(prComments, false, meta?.head_sha ?? null);
  }

  const issueNumbers = [...new Set([
    ...(issueNumber === null ? [] : [issueNumber]),
    ...linkedIssues.filter(number => Number.isSafeInteger(number) && number > 0),
  ])].slice(0, MAX_LINKED_ISSUES_FOR_BLOCKED_CLASSIFY);
  const openIssueNumbers: number[] = [];
  const issueHolds: BoardMergeHoldV1[] = [];
  const issueLabels: string[] = [];
  for (const linkedIssueNumber of issueNumbers) {
    let issueState: 'open' | 'closed' | null = null;
    let labels: readonly string[] = [];
    try {
      if (ports.read_issue_metadata) {
        const meta = ports.read_issue_metadata(repoRoot, linkedIssueNumber);
        issueState = meta.state;
        labels = meta.labels;
      } else if (ports.read_issue_labels) {
        labels = ports.read_issue_labels(repoRoot, linkedIssueNumber);
      } else {
        const meta = defaultReadIssueMetadata(repoRoot, linkedIssueNumber, ports);
        issueState = meta.state;
        labels = meta.labels;
      }
    } catch {
      // Metadata read failure on one linked issue does not discard holds/labels from sibling issues.
    }
    if (issueState === 'closed') continue;
    openIssueNumbers.push(linkedIssueNumber);
    issueLabels.push(...labels);
    const issueComments = readComments(linkedIssueNumber);
    if (issueComments !== null) issueHolds.push(readMergeHold(issueComments, false));
  }

  let parentHold = null;
  if (parentNumber !== null) {
    const parentComments = readComments(parentNumber);
    if (parentComments !== null) parentHold = readMergeHold(parentComments, true);
  }

  return classifyBoardBlockedContext({
    pr_hold: prHold,
    pr_files: prFiles,
    pr_labels: prLabels,
    issue_holds: issueHolds,
    issue_labels: issueLabels.length > 0 ? issueLabels : undefined,
    parent_hold: parentHold,
    issue_numbers: openIssueNumbers.length > 0 ? openIssueNumbers : issueNumbers,
  });
}
