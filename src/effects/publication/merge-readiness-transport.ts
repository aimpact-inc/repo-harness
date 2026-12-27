import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import type { RequiredCheckTestExecutionV1 } from '../../core/evidence/test-execution-evidence';
import type { ClosingIssueReference, LinkedClosingReferences } from '../../core/publication/closing-references';
import type { InstallProfile } from '../../core/skill-surface/plugin-manifest';
import { readIssueTimelinePages } from '../github/command';
import { readRecordedInstallProfile } from '../host-config/install-state';
import { readTestExecutionEvidence } from './test-execution-evidence';

export type ReadinessErrorCode =
  | 'provider_unavailable'
  | 'provider_data_incomplete';

export type ReadinessFail = (
  code: ReadinessErrorCode,
  message: string,
  cause?: unknown,
  detail?: string,
) => never;

export interface ProviderTestExecutionRequest {
  readonly repository: string;
  readonly run_id: number;
  readonly attempt: number;
}

export interface ProviderTransportInput {
  readonly repo_root: string;
  readonly repository?: string;
  readonly gh_bin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly gh_runner?: (args: readonly string[]) => { readonly status: number; readonly stdout: string; readonly stderr?: string };
  readonly test_execution_reader?: (request: ProviderTestExecutionRequest) => RequiredCheckTestExecutionV1;
  readonly fatal_read_error?: (error: unknown) => boolean;
}

export interface ProviderIdentityData {
  readonly provider_repo_id: string;
  readonly repo_name_with_owner: string;
  readonly pr_number: number;
  readonly pr_url: string;
  readonly state: string;
  readonly is_draft: boolean;
  readonly head_sha: string;
  readonly head_ref: string;
  readonly base_sha: string;
  readonly base_ref: string;
  readonly body: string;
  readonly review_decision: string | null;
  readonly changed_files: number;
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
}

export interface ProviderRequest {
  /** Provider read arguments. Exactly one of args and test_execution is set. */
  readonly args?: readonly string[];
  /** Best-effort evidence: a missing annotation feed is not a provider outage. */
  readonly optional?: boolean;
  /** Read test-level execution evidence for one attempt; the transport answers it. */
  readonly test_execution?: ProviderTestExecutionRequest;
}

export type ProviderJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly ProviderJsonValue[]
  | { readonly [key: string]: ProviderJsonValue };

export interface ProviderReader {
  readonly profile: InstallProfile;
  readonly fail: ReadinessFail;
  readonly object: (value: unknown, label: string) => Record<string, unknown>;
  readonly string: (value: unknown, label: string) => string;
  readonly gh: (args: readonly string[], accepted?: readonly number[]) => ProviderJsonValue;
  readonly ghOptional: (args: readonly string[]) => ProviderJsonValue | null;
  readonly driveRequests: <T>(protocol: Generator<ProviderRequest, T, unknown>) => T;
}

const PROVIDER_SYNCHRONOUS_TIMEOUT_MS = 30_000;

function githubArguments(input: ProviderTransportInput, args: readonly string[]): readonly string[] {
  if (args[0] === 'api') return [...args, '--hostname', 'github.com'];
  if (input.repository) {
    const repository = `github.com/${input.repository}`;
    if (args[0] === 'repo' && args[1] === 'view') return [...args.slice(0, 2), repository, ...args.slice(2)];
    if (args[0] === 'pr') return [...args, '--repo', repository];
  }
  return args;
}

interface GhObservation {
  readonly status: number;
  readonly value: ProviderJsonValue;
}

function spawnProviderRead(bin: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) {
  if (!args.includes('--slurp')) return spawnSync(bin, args, options);

  // Paginated reviews, comments and checks can exceed the subprocess pipe limit.
  const dir = mkdtempSync(join(tmpdir(), 'rh-publication-read-'));
  const path = join(dir, 'stdout.json');
  try {
    const fd = openSync(path, 'wx', 0o600);
    let result;
    try {
      result = spawnSync(bin, args, { ...options, stdio: ['ignore', fd, 'pipe'] });
    } finally {
      closeSync(fd);
    }
    return { ...result, stdout: result.error ? '' : readFileSync(path, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ghObserve(
  input: ProviderTransportInput,
  args: readonly string[],
  accepted: readonly number[],
  fail: ReadinessFail,
): GhObservation {
  args = githubArguments(input, args);
  const injected = input.gh_runner?.(args);
  const result = injected ?? spawnProviderRead(input.gh_bin ?? process.env.REPO_HARNESS_GH_BIN ?? 'gh', args, {
    cwd: input.repo_root,
    env: { ...process.env, GH_HOST: 'github.com' },
    encoding: 'utf-8',
    timeout: PROVIDER_SYNCHRONOUS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (('error' in result && result.error) || result.status === null || !accepted.includes(result.status)) {
    const cause = 'error' in result ? result.error : undefined;
    const cloudGraphqlRefused = args[1] === 'graphql' && result.stderr?.includes('GraphQL is not available from Claude Code');
    fail(
      'provider_unavailable',
      `provider observation failed: gh ${args.join(' ')}: ${(result.stderr || cause?.message || `exit ${result.status}`).trim()}`,
      cause,
      cloudGraphqlRefused ? CLOUD_PROFILE_HINT : undefined,
    );
  }
  try {
    return { status: result.status, value: JSON.parse(result.stdout) };
  } catch (error) {
    fail(
      'provider_data_incomplete',
      `provider returned invalid JSON: gh ${args.join(' ')}`,
      error,
      'provider response is not valid JSON',
    );
  }
}

function readTestExecutionSync(
  input: ProviderTransportInput,
  request: ProviderTestExecutionRequest,
): RequiredCheckTestExecutionV1 {
  try {
    if (input.test_execution_reader !== undefined) return input.test_execution_reader(request);
    return readTestExecutionEvidence({
      repository: request.repository,
      run_id: request.run_id,
      attempt: request.attempt,
      repo_root: input.repo_root,
      gh_bin: input.gh_bin,
    });
  } catch {
    // Test-level evidence is best effort: a failed read is unavailable, never a pass.
    return Object.freeze({ status: 'unavailable' });
  }
}

export function createProviderReader(input: ProviderTransportInput, fail: ReadinessFail): ProviderReader {
  const profile = readRecordedInstallProfile(input.env);
  const object = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      fail('provider_data_incomplete', `${label} must be an object`);
    }
    return value as Record<string, unknown>;
  };

  const string = (value: unknown, label: string): string => {
    if (typeof value !== 'string' || value.trim() === '') {
      fail('provider_data_incomplete', `${label} is required`);
    }
    return value;
  };

  const gh = (args: readonly string[], accepted: readonly number[] = [0]): ProviderJsonValue => {
    const observed = ghObserve(input, args, accepted, fail);
    if (args[0] === 'api' && accepted.includes(1)) {
      if (observed.status !== 0 && (observed.value as { status?: unknown } | null)?.status !== '404') {
        fail('provider_unavailable', 'rollback reporter activation unavailable');
      }
      if (observed.status === 0 && (observed.value as { status?: unknown } | null)?.status === '404') {
        fail('provider_data_incomplete', 'rollback reporter activation HTTP status is inconsistent');
      }
    }
    return observed.value;
  };

  /** A provider read where 404 is a real answer: a missing policy file, not a provider outage. */
  const ghOptional = (args: readonly string[]): ProviderJsonValue | null => {
    const observed = ghObserve(input, args, [0, 1], fail);
    if (observed.status === 0) {
      if ((observed.value as { status?: unknown } | null)?.status === '404') {
        fail('provider_data_incomplete', 'provider returned a 404 with a success status');
      }
      return observed.value;
    }
    if ((observed.value as { status?: unknown } | null)?.status === '404') return null;
    fail('provider_unavailable', `provider observation failed: gh ${args.join(' ')}: HTTP ${observed.status}`);
  };

  /** The one read driver: a protocol yields requests, the transport answers them. */
  const driveRequests = <T>(protocol: Generator<ProviderRequest, T, unknown>): T => {
    let request = protocol.next();
    while (!request.done) {
      let value: unknown = null;
      try {
        value = request.value.test_execution !== undefined
          ? readTestExecutionSync(input, request.value.test_execution)
          : gh(request.value.args!);
      } catch (error) {
        if (!request.value.optional || input.fatal_read_error?.(error)) throw error;
      }
      request = protocol.next(value);
    }
    return request.value;
  };

  return { profile, fail, object, string, gh, ghOptional, driveRequests };
}

const REPOSITORY_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
/** Fixed text: a refusal shows it, and provider text stays out of the verdict. */
const CLOUD_PROFILE_HINT = 'GitHub refused GraphQL in a Claude cloud session that does not record the cloud install profile. '
  + 'Run rh install --target claude --profile cloud, then run this command again.';
export const CLOUD_CLOSING_REFERENCES_LIMIT = 'GitHub REST cannot establish the full closing issue set on the cloud profile. '
  + 'Run this step on the local host or through Remote Control.';
const CLOSING_ISSUES_QUERY = 'query($owner:String!,$name:String!,$number:Int!,$manualOnly:Boolean!,$endCursor:String)'
  + '{repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){number headRefOid baseRefOid'
  + ' closingIssuesReferences(first:100,after:$endCursor,userLinkedOnly:$manualOnly)'
  + '{pageInfo{hasNextPage endCursor} nodes{number repository{nameWithOwner}}}}}}';

interface ClosingIssueSelection {
  readonly repository: string;
  readonly number: number;
  readonly head: string;
  readonly base: string;
  readonly manualOnly?: boolean;
}

type SelectedPullRequest = Pick<ClosingIssueSelection, 'repository' | 'number' | 'head' | 'base'>;

function requireSelectedPullRequest(
  pr: unknown,
  selection: SelectedPullRequest,
  invalid: (message: string) => never,
): Record<string, unknown> {
  const base = isRecord(pr) && isRecord(pr.base) ? pr.base : null;
  if (!isRecord(pr) || pr.number !== selection.number || !isRecord(pr.head) || pr.head.sha !== selection.head
    || base === null || base.sha !== selection.base
    || !isRecord(base.repo) || typeof base.repo.full_name !== 'string'
    || base.repo.full_name.toLowerCase() !== selection.repository.toLowerCase()) {
    invalid('provider closing issues do not match the selected PR');
  }
  return pr;
}

/** Fold the PR timeline into the active Development sidebar connections. */
function readDevelopmentTimeline(
  read: (args: readonly string[]) => unknown,
  selection: SelectedPullRequest,
  invalid: (message: string) => never,
): { readonly connected: readonly ClosingIssueReference[]; readonly base_changed: boolean } {
  const timelineEvents = 'if type == "array" then map(if type != "object" then . '
    + 'elif .event == "connected" or .event == "disconnected" then '
    + '{event, subject: {number: .subject.number, repository: {full_name: .subject.repository.full_name}}} '
    + 'else {event} end) else . end';
  const readTimeline = (endpoint: string) => read(['api', endpoint, '--jq', timelineEvents]);
  const active = new Map<string, ClosingIssueReference>();
  let baseChanged = false;
  for (const rows of readIssueTimelinePages(readTimeline, `repos/${selection.repository}/issues/${selection.number}/timeline`, invalid)) {
    for (const row of rows) {
      if (!isRecord(row) || typeof row.event !== 'string' || !row.event) invalid('provider closing issue timeline event is invalid');
      if (row.event === 'base_ref_changed' || row.event === 'automatic_base_change_succeeded') baseChanged = true;
      if (row.event !== 'connected' && row.event !== 'disconnected') continue;
      const subject = row.subject;
      const repository = isRecord(subject) && isRecord(subject.repository) ? subject.repository.full_name : null;
      const number = isRecord(subject) ? subject.number : null;
      if (typeof repository !== 'string' || !REPOSITORY_SLUG.test(repository)
        || typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
        invalid(`provider closing issue timeline ${row.event} event is missing its subject repository or issue number`);
      }
      const key = `${repository.toLowerCase()}#${number}`;
      if (row.event === 'connected') active.set(key, { repository, number });
      else active.delete(key);
    }
  }
  return { connected: [...active.values()], base_changed: baseChanged };
}

/** Read the current Development sidebar connections from the PR timeline. */
export function readSidebarIssueReferences(
  read: (args: readonly string[]) => unknown,
  selection: SelectedPullRequest,
  invalid: (message: string) => never,
): readonly ClosingIssueReference[] {
  requireSelectedPullRequest(read(['api', `repos/${selection.repository}/pulls/${selection.number}`]), selection, invalid);
  return readDevelopmentTimeline(read, selection, invalid).connected;
}

/**
 * GitHub puts this label on a body keyword only when the PR closes that issue: it skips code, comments
 * and a non-default base. The optional link lets a label without an issue URL stop the read.
 */
const CLOSING_ISSUE_MARKUP = new RegExp(
  '<span class="issue-keyword[^"]*" aria-label="This pull request closes issue [^"]*">[^<]*</span>'
  + '(?::?\\s*<a (?:[^>]*\\s)?href="https://github\\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/issues/(\\d+)(?:[?#][^"]*)?"[^>]*>)?',
  'gu',
);

/**
 * Read the closing set over REST on the cloud profile: the keywords that GitHub marks in the rendered
 * PR body, and the active Development sidebar connections.
 */
export function readCloudClosingIssueReferences(
  read: (args: readonly string[]) => unknown,
  selection: SelectedPullRequest & { readonly body: string },
  invalid: (message: string) => never,
): LinkedClosingReferences {
  const pr = requireSelectedPullRequest(read(['api', `repos/${selection.repository}/pulls/${selection.number}`,
    '-H', 'Accept: application/vnd.github.full+json']), selection, invalid);
  if ((pr.body ?? '') !== selection.body) invalid('the PR body changed during the closing issue read');
  if (typeof pr.body_html !== 'string' && selection.body !== '') invalid('provider PR has no rendered body');
  const marked = [...String(pr.body_html ?? '').matchAll(CLOSING_ISSUE_MARKUP)].map(([, repository, number]) => {
    if (repository === undefined || number === undefined) invalid('a closing keyword in the rendered PR body has no issue link');
    return { repository, number: Number(number) };
  });
  const { connected, base_changed } = readDevelopmentTimeline(read, selection, invalid);
  // GitHub can drop body links from the closing set when the base changes, and REST does not show that.
  if (base_changed && marked.length > 0) invalid('the PR base changed, so REST does not prove that its body keywords still close their issues');
  return { references: [...marked, ...connected], has_next_page: false };
}

/** Read GitHub's authoritative closing links on the local profile. */
export function readClosingIssueReferences(
  read: (args: readonly string[]) => unknown,
  selection: ClosingIssueSelection,
  invalid: (message: string) => never,
): LinkedClosingReferences {
  const [owner, name] = selection.repository.split('/');
  const pages = read(['api', 'graphql', '-f', `query=${CLOSING_ISSUES_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    '-F', `number=${selection.number}`, '-F', `manualOnly=${selection.manualOnly ?? false}`, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || pages.length === 0) invalid('provider closing issues returned no pages');

  let hasNextPage = true;
  const references = pages.flatMap((page: unknown) => {
    if (!hasNextPage || !isRecord(page) || page.errors !== undefined || !isRecord(page.data)) {
      invalid('provider closing issue page is invalid');
    }
    const repository = page.data.repository;
    const pr = isRecord(repository) ? repository.pullRequest : null;
    if (!isRecord(repository) || typeof repository.nameWithOwner !== 'string'
      || repository.nameWithOwner.toLowerCase() !== selection.repository.toLowerCase()
      || !isRecord(pr) || pr.number !== selection.number || pr.headRefOid !== selection.head
      || pr.baseRefOid !== selection.base) {
      invalid('provider closing issues do not match the selected PR');
    }
    const links = pr.closingIssuesReferences;
    if (!isRecord(links) || !Array.isArray(links.nodes) || !isRecord(links.pageInfo)
      || typeof links.pageInfo.hasNextPage !== 'boolean') invalid('provider closing issue list is invalid');
    hasNextPage = links.pageInfo.hasNextPage;
    return links.nodes.map((node: unknown) => {
      const slug = isRecord(node) && isRecord(node.repository) ? node.repository.nameWithOwner : null;
      if (!isRecord(node) || !Number.isSafeInteger(node.number) || Number(node.number) < 1
        || typeof slug !== 'string' || !REPOSITORY_SLUG.test(slug)) invalid('provider closing issue is invalid');
      return { repository: slug, number: Number(node.number) };
    });
  });
  return { references, has_next_page: hasNextPage };
}
