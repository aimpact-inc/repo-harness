import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import type { RequiredCheckTestExecutionV1 } from '../../core/evidence/test-execution-evidence';
import { parseClosingReferences, type LinkedClosingReferences } from '../../core/publication/closing-references';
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

export function validSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && value !== '0'.repeat(40);
}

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
    fail(
      'provider_unavailable',
      `provider observation failed: gh ${args.join(' ')}: ${(result.stderr || cause?.message || `exit ${result.status}`).trim()}`,
      cause,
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

function readCloudClosingIssueReferences(
  read: (args: readonly string[]) => unknown,
  selection: ClosingIssueSelection,
  invalid: (message: string) => never,
): LinkedClosingReferences {
  const path = `repos/${selection.repository}`;
  const pr = read(['api', `${path}/pulls/${selection.number}`]);
  const base = isRecord(pr) && isRecord(pr.base) ? pr.base : null;
  if (!isRecord(pr) || pr.number !== selection.number || !isRecord(pr.head) || pr.head.sha !== selection.head
    || base === null || base.sha !== selection.base || typeof base.ref !== 'string' || !base.ref
    || !isRecord(base.repo) || typeof base.repo.full_name !== 'string'
    || base.repo.full_name.toLowerCase() !== selection.repository.toLowerCase()
    || typeof base.repo.default_branch !== 'string' || !base.repo.default_branch
    || (pr.body !== null && typeof pr.body !== 'string')) {
    invalid('provider closing issues do not match the selected PR');
  }

  // REST reports a connection but omits the target needed to reconcile it.
  const timelineEvents = 'if type == "array" then map(if type == "object" then {event} else . end) else . end';
  const readTimeline = (endpoint: string) => read(['api', endpoint, '--jq', timelineEvents]);
  for (const rows of readIssueTimelinePages(readTimeline, `${path}/issues/${selection.number}/timeline`, invalid)) {
    for (const row of rows) {
      if (!isRecord(row) || typeof row.event !== 'string' || !row.event) invalid('provider closing issue timeline event is invalid');
      if (row.event === 'connected') invalid('cloud could not verify manual closing issue links reported by GitHub');
    }
  }
  if (selection.manualOnly || base.ref !== base.repo.default_branch) return { references: [], has_next_page: false };

  const parsed = parseClosingReferences(selection.repository, pr.body ?? '');
  if (parsed.unsupported.length !== 0) invalid('provider PR body names unsupported closing targets');
  const references = parsed.references.map(reference => {
    const [repository, id] = reference.split('#');
    const number = Number(id);
    if (repository === undefined || !REPOSITORY_SLUG.test(repository) || !Number.isSafeInteger(number) || number < 1) {
      invalid(`invalid closing issue reference in provider PR body: ${reference}`);
    }
    const issue = read(['api', `repos/${repository}/issues/${number}`]);
    if (!isRecord(issue) || issue.number !== number || issue.pull_request !== undefined
      || typeof issue.repository_url !== 'string' || issue.repository_url.toLowerCase() !== `https://api.github.com/repos/${repository}`) {
      invalid(`provider did not return the closing issue ${reference}`);
    }
    return { repository, number };
  });
  return { references, has_next_page: false };
}

/** Read closing links through the transport selected by the recorded install profile. */
export function readClosingIssueReferences(
  read: (args: readonly string[]) => unknown,
  selection: ClosingIssueSelection,
  profile: InstallProfile,
  invalid: (message: string) => never,
): LinkedClosingReferences {
  if (profile === 'cloud') return readCloudClosingIssueReferences(read, selection, invalid);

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
