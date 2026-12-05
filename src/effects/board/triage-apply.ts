import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AutopilotStateV1 } from '../../core/board/autopilot';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { checkPlanAdopts, checkPlanSupersedes, checkPostBody } from '../../core/board/post';
import { withSeatLine } from '../../core/board/seat-line';
import { decodeRestIssue, githubRemoteRepository, type BoardCommentPageV1 } from '../../core/board/source';
import {
  computeLabelDelta,
  decodeTriageManifest,
  planTriageApply,
  TriageApplyValidationError,
  type TriageOperation,
} from '../../core/board/triage-apply';
import { isRecord } from '../../core/evidence/is-record';
import { gitSpawnSync } from '../git/runner';
import { readAutopilotStateIfGitRepo } from './autopilot-store';
import { BoardCollectError, readGhJson, type GhCallResult, type GhInput } from './collect';

const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export interface TriageApplyResultV1 {
  readonly dry_run: boolean;
  readonly operations: readonly TriageOperation[];
  readonly rendered_plan: string;
  readonly plan_comment_url: string | null;
}

export interface IssuePreflightMetadata {
  readonly id: number;
  readonly labels: readonly string[];
}

export interface TriageApplyPorts {
  readonly comments: (repository: string, target: number) => BoardCommentPageV1;
  readonly read_issue_metadata: (repository: string, numbers: readonly number[]) => ReadonlyMap<number, IssuePreflightMetadata>;
  readonly set_labels: (repository: string, issue: number, add: readonly string[], remove: readonly string[]) => void;
  readonly add_sub_issue: (repository: string, parent: number, childId: number) => void;
  readonly bind_refactor?: (repository: string, issue: number, body: string) => void;
  readonly close_duplicate: (repository: string, issue: number, comment: string) => void;
  readonly post_plan: (repository: string, parent: number, body: string) => string;
}

export function readTriageManifestFile(manifestPath: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch {
    throw new TriageApplyValidationError(`manifest file ${manifestPath} cannot be read`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new TriageApplyValidationError(`manifest file ${manifestPath} is not valid JSON`);
  }
}

function runGhTextWithRunner(input: GhInput, args: readonly string[], stdin?: string): string {
  let result: GhCallResult;
  if (input.gh_runner !== undefined) {
    result = input.gh_runner(args);
  } else {
    const run = spawnSync(input.gh_bin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
      cwd: input.repo_root,
      env: { ...process.env, GH_HOST: 'github.com' },
      encoding: 'utf-8',
      input: stdin,
      timeout: GH_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GH_MAX_BUFFER_BYTES,
    });
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') {
      throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
    }
    result = run;
  }
  if (result.error !== undefined || result.status !== 0) {
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.error?.message || '').trim().slice(0, 300)}`);
  }
  return result.stdout.trim();
}

function readRepositoryComments(input: GhInput, repository: string, target: number): BoardCommentPageV1 {
  const printed = runGhTextWithRunner(input, [
    'api', '--hostname', 'github.com', '--paginate', '--slurp',
    `repos/${repository}/issues/${target}/comments?per_page=100`,
  ]);
  let pages: { html_url: string; created_at: string; author_association: string; body: string }[][];
  try {
    pages = JSON.parse(printed) as typeof pages;
  } catch {
    throw new BoardCollectError(`gh api printed no comment page list for ${repository}#${target}`);
  }
  return {
    truncated: false,
    comments: pages.flat().map(({ html_url, created_at, author_association, body }) => ({
      url: html_url,
      created_at,
      author_association,
      body,
    })),
  };
}

function resolveIssueMetadata(
  input: GhInput,
  repository: string,
  numbers: readonly number[],
): ReadonlyMap<number, IssuePreflightMetadata> {
  const metadata = new Map<number, IssuePreflightMetadata>();
  for (const number of [...new Set(numbers)].sort((left, right) => left - right)) {
    const value = readGhJson(input, ['api', '--hostname', 'github.com', `repos/${repository}/issues/${number}`]);
    if (!isRecord(value) || typeof value.id !== 'number' || !Number.isSafeInteger(value.id) || value.id < 1) {
      throw new BoardCollectError(`issue #${number} has no database ID in ${repository}`);
    }
    const { issue } = decodeRestIssue(value, repository, number);
    metadata.set(number, { id: value.id, labels: issue.labels });
  }
  return metadata;
}

export function gitHubTriageApplyPorts(
  repoRoot: string,
  ghInput: GhInput = { repo_root: repoRoot },
): TriageApplyPorts {
  const postComment = (repository: string, number: number, body: string): string => runGhTextWithRunner(ghInput, [
    'api', '--hostname', 'github.com', '--method', 'POST', `repos/${repository}/issues/${number}/comments`,
    '--input', '-', '--jq', '.html_url',
  ], JSON.stringify({ body }));
  return {
    comments: (repository, target) => readRepositoryComments(ghInput, repository, target),
    read_issue_metadata: (repository, numbers) => resolveIssueMetadata(ghInput, repository, numbers),
    set_labels: (repository, issue, add, remove) => {
      const path = `repos/${repository}/issues/${issue}/labels`;
      if (add.length > 0) {
        runGhTextWithRunner(ghInput, ['api', '--hostname', 'github.com', '--method', 'POST', path, '--input', '-'],
          JSON.stringify({ labels: add }));
      }
      for (const label of remove) {
        runGhTextWithRunner(ghInput, ['api', '--hostname', 'github.com', '--method', 'DELETE', `${path}/${encodeURIComponent(label)}`]);
      }
    },
    add_sub_issue: (repository, parent, childId) => {
      const response = readGhJson(ghInput, [
        'api', '--hostname', 'github.com', '--method', 'POST', `repos/${repository}/issues/${parent}/sub_issues`,
        '-F', `sub_issue_id=${childId}`, '-F', 'replace_parent=true',
      ]);
      if (!isRecord(response) || response.id !== childId) {
        throw new BoardCollectError(`GitHub did not confirm attachment of sub-issue ID ${childId} to #${parent}`);
      }
    },
    bind_refactor: postComment,
    close_duplicate: (repository, issue, comment) => {
      const path = `repos/${repository}/issues/${issue}`;
      const current = readGhJson(ghInput, ['api', '--hostname', 'github.com', path, '--jq', '{number,state,pull_request}']);
      if (!isRecord(current) || current.number !== issue || current.pull_request != null
        || (current.state !== 'open' && current.state !== 'closed')) {
        throw new BoardCollectError(`GitHub did not confirm the state of issue #${issue} in ${repository}`);
      }
      if (current.state === 'closed') return;
      postComment(repository, issue, comment);
      runGhTextWithRunner(ghInput, ['api', '--hostname', 'github.com', '--method', 'PATCH', path,
        '-f', 'state=closed', '-f', 'state_reason=not_planned']);
    },
    post_plan: postComment,
  };
}

const REMOTE_URL_KEY = /^remote\.(.+)\.url$/u;
const REMOTE_URL_QUERY = ['config', '--local', '--null', '--get-regexp', '^remote\\..*\\.url$'] as const;

/**
 * Local checkout GitHub repository (`owner/name`, lowercased) from git remotes, or null when
 * unavailable or ambiguous. `origin` wins; otherwise one distinct GitHub remote decides. Raw remote
 * URLs never leave this function (I1).
 */
export function readCheckoutGitHubRepository(repoRoot: string): string | null {
  const result = gitSpawnSync(['-C', repoRoot, ...REMOTE_URL_QUERY], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined || (result.status !== 0 && result.status !== 1)) return null;
  if (result.status === 1 && result.stdout === '') return null;
  const parsed = new Map<string, string>();
  for (const record of result.stdout.split('\0')) {
    const split = record.indexOf('\n');
    const name = split < 0 ? null : REMOTE_URL_KEY.exec(record.slice(0, split))?.[1];
    if (name === undefined || name === null) continue;
    const github = githubRemoteRepository(record.slice(split + 1));
    if (github !== null) parsed.set(name, github);
  }
  const origin = parsed.get('origin');
  if (origin !== undefined) return origin;
  const distinct = new Set(parsed.values());
  return distinct.size === 1 ? [...distinct][0]! : null;
}

/**
 * Default GitHub repository (`owner/name`) for this checkout (#3833): honors `gh` selection
 * (including `gh repo set-default` upstream) and falls back to checkout git remotes
 * when the GitHub repository read is unavailable.
 */
export function readDefaultGitHubRepository(
  input: Pick<GhInput, 'repo_root' | 'gh_bin' | 'gh_runner' | 'timeout_ms'>,
): string | null {
  try {
    const data = readGhJson(input, ['api', '--hostname', 'github.com', 'repos/{owner}/{repo}']);
    const nameWithOwner = isRecord(data) ? data.full_name : null;
    if (typeof nameWithOwner === 'string' && GITHUB_REPOSITORY.test(nameWithOwner)) {
      return nameWithOwner;
    }
  } catch (error) {
    if (!(error instanceof BoardCollectError)) throw error;
  }
  return readCheckoutGitHubRepository(input.repo_root);
}

function resolveTriageAutopilot(input: {
  readonly repo_root: string;
  readonly manifest_repository: string;
  readonly explicit_max_parallel: number | undefined;
  readonly autopilot?: AutopilotStateV1 | null;
  readonly checkout_repository?: string | null;
}): AutopilotStateV1 | null {
  if (input.explicit_max_parallel !== undefined) return null;
  const checkoutRepo = input.checkout_repository !== undefined
    ? input.checkout_repository
    : readCheckoutGitHubRepository(input.repo_root);
  if (checkoutRepo === null || checkoutRepo.toLowerCase() !== input.manifest_repository.toLowerCase()) {
    return null;
  }
  return input.autopilot !== undefined
    ? input.autopilot
    : readAutopilotStateIfGitRepo(input.repo_root)?.state ?? null;
}

export function runTriageApply(input: {
  readonly repo_root: string;
  readonly manifest: unknown;
  readonly dry_run: boolean;
  readonly ports?: TriageApplyPorts;
  readonly env?: NodeJS.ProcessEnv;
  readonly autopilot?: AutopilotStateV1 | null;
  readonly checkout_repository?: string | null;
}): TriageApplyResultV1 {
  const manifest = decodeTriageManifest(input.manifest);
  const autopilot = resolveTriageAutopilot({
    repo_root: input.repo_root,
    manifest_repository: manifest.repository,
    explicit_max_parallel: manifest.max_parallel_writers,
    autopilot: input.autopilot,
    checkout_repository: input.checkout_repository,
  });
  const plan = planTriageApply(input.manifest, { autopilot });
  const env = input.env ?? process.env;
  const rendered = withSeatLine(plan.rendered_plan, env);
  checkPostBody({ kind: 'plan', fields: plan.post_fields }, rendered);
  const operations = plan.operations.map((op): TriageOperation => {
    if (op.kind === 'post_plan') return { ...op, body: rendered };
    if (op.kind === 'bind_refactor') return { ...op, comment: withSeatLine(op.comment, env) };
    return op;
  });

  if (input.dry_run) {
    return {
      dry_run: true,
      operations,
      rendered_plan: rendered,
      plan_comment_url: null,
    };
  }

  const ports = input.ports ?? gitHubTriageApplyPorts(input.repo_root);
  const thread = ports.comments(plan.manifest.repository, plan.manifest.parent);
  checkPlanSupersedes(plan.post_fields, thread);
  checkPlanAdopts(plan.post_fields, thread);

  const labelNumbers = operations
    .filter((op): op is Extract<TriageOperation, { readonly kind: 'set_labels' }> => op.kind === 'set_labels')
    .map(op => op.issue);
  const subIssueNumbers = operations
    .filter((op): op is Extract<TriageOperation, { readonly kind: 'add_sub_issue' }> => op.kind === 'add_sub_issue')
    .map(op => op.issue);
  const preflightNumbers = [...new Set([
    ...labelNumbers,
    ...(subIssueNumbers.length > 0 ? [plan.manifest.parent, ...subIssueNumbers] : []),
  ])];
  const issueMetadata = preflightNumbers.length > 0
    ? ports.read_issue_metadata(plan.manifest.repository, preflightNumbers)
    : new Map<number, IssuePreflightMetadata>();

  let planCommentUrl: string | null = null;
  for (const op of operations) {
    switch (op.kind) {
      case 'set_labels': {
        const current = issueMetadata.get(op.issue);
        if (current === undefined) {
          throw new BoardCollectError(`missing GitHub metadata for #${op.issue}`);
        }
        const delta = computeLabelDelta(current.labels, op.labels);
        ports.set_labels(plan.manifest.repository, op.issue, delta.add, delta.remove);
        break;
      }
      case 'add_sub_issue': {
        const parentMeta = issueMetadata.get(op.parent);
        const childMeta = issueMetadata.get(op.issue);
        if (parentMeta === undefined || childMeta === undefined) {
          throw new BoardCollectError(`missing GitHub metadata for #${op.parent} or #${op.issue}`);
        }
        ports.add_sub_issue(plan.manifest.repository, op.parent, childMeta.id);
        break;
      }
      case 'bind_refactor':
        if (ports.bind_refactor !== undefined) {
          ports.bind_refactor(plan.manifest.repository, op.issue, op.comment);
        } else {
          ports.post_plan(plan.manifest.repository, op.issue, op.comment);
        }
        break;
      case 'close_duplicate':
        ports.close_duplicate(plan.manifest.repository, op.issue, op.comment);
        break;
      case 'post_plan':
        planCommentUrl = ports.post_plan(plan.manifest.repository, op.parent, op.body);
        break;
    }
  }

  return {
    dry_run: false,
    operations,
    rendered_plan: rendered,
    plan_comment_url: planCommentUrl,
  };
}
