import {
  assessRequiredCheckFailure,
  type RequiredCheckAttemptObservationV1,
  type RequiredCheckChildObservationV1,
  type RequiredCheckFailureEvidenceV1,
} from '../../core/evidence/required-check-evidence';
import type { RequiredCheckTestExecutionV1 } from '../../core/evidence/test-execution-evidence';
import { isNonNullGitOid } from '../../core/evidence/git-oid';
import { parseWorkflowGraph, placeFailedJobs } from '../../core/evidence/workflow-needs';
import {
  parseIsoTimestampMs,
  selectSupersedingRequiredChecks,
  type SupersedingCheckCandidate,
} from '../../core/publication/merge-readiness-checks';
import type { RequiredCheckBucketV1 } from '../../core/publication/merge-readiness';
import type { ProviderIdentityData, ProviderReader, ProviderRequest } from './merge-readiness-transport';

type ProviderCheckBucket = RequiredCheckBucketV1;

export interface ProviderCheck {
  readonly name: string;
  readonly bucket: ProviderCheckBucket;
  readonly link: string;
  readonly workflow: string;
}

export interface CommitCheck extends ProviderCheck {
  readonly kind: 'check_run' | 'status';
  readonly app_id: number | null;
  readonly app_slug: string | null;
  readonly id: number | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly check_suite_id: number | null;
}

const GITHUB_APP_URL = /^https:\/\/github\.com\/apps\/([A-Za-z0-9_.-]+)$/u;
const GITHUB_APP_SLUG = /^[A-Za-z0-9_.-]+$/u;
const MAX_COMMIT_STATUS_PAGES = 30;
/** GitHub's default page size avoids HTTP 502 timeouts on large multi-attempt runs. */
const ATTEMPT_JOBS_PER_PAGE = 30;
const MAX_ATTEMPT_JOB_PAGES = 100;

function positiveSafeIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function checkSuiteId(value: unknown): number | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null;
  return positiveSafeIntOrNull((value as Record<string, unknown>).id);
}

function checkBucket(state: unknown, reader: ProviderReader): ProviderCheckBucket {
  switch (state) {
    case 'success': return 'pass';
    case 'failure': case 'error': case 'timed_out': case 'action_required': case 'startup_failure': return 'fail';
    case 'cancelled': return 'cancel';
    case 'skipped': case 'neutral': return 'skipping';
    case 'queued': case 'in_progress': case 'pending': case 'requested': case 'waiting':
    case 'expected': case 'stale': return 'pending';
    default: return reader.fail('provider_data_incomplete', 'provider check state is unknown');
  }
}

function checkRows(pages: unknown, key: string, reader: ProviderReader, statusHead?: string): Record<string, unknown>[] {
  if (!Array.isArray(pages) || pages.length === 0) reader.fail('provider_data_incomplete', `provider returned no ${key} pages`);
  const count = reader.object(pages[0], key).total_count;
  const rows = pages.flatMap(value => {
    const page = reader.object(value, key);
    if (page.total_count !== count || (statusHead !== undefined && page.sha !== statusHead)) {
      reader.fail('provider_data_incomplete', `provider ${key} pages do not bind the same head and count`);
    }
    if (!Array.isArray(page[key])) reader.fail('provider_data_incomplete', `provider ${key} is not an array`);
    return page[key].map(entry => reader.object(entry, key));
  });
  if (rows.length !== count) {
    reader.fail('provider_data_incomplete', `provider ${key} were not exhaustively observed`);
  }
  return rows;
}

/** One head rollup supplies both required checks and conditional coverage. */
export function observeCommitChecks(identity: ProviderIdentityData, reader: ProviderReader, unprotected = false): CommitCheck[] {
  const path = `repos/${identity.repo_name_with_owner}/commits/${identity.head_sha}`;
  const runs = checkRows(reader.gh(['api', `${path}/check-runs?filter=latest&per_page=100`, '--paginate', '--slurp']), 'check_runs', reader);
  const statuses = checkRows(reader.gh(['api', `${path}/status?per_page=100`, '--paginate', '--slurp']), 'statuses', reader,
    unprotected ? identity.head_sha : undefined);
  if (unprotected && (new Set(runs.map(run => run.id)).size !== runs.length
    || new Set(statuses.map(status => status.context)).size !== statuses.length)) {
    reader.fail('provider_data_incomplete', 'duplicate check run or combined status on the selected head');
  }
  return [
    ...runs.map(run => {
      if (run.head_sha !== identity.head_sha) reader.fail('provider_data_incomplete', 'check run does not bind the selected head');
      const app = run.app === null ? null : reader.object(run.app, 'check run app');
      if (app !== null && !Number.isSafeInteger(app.id)) reader.fail('provider_data_incomplete', 'check run app ID is invalid');
      const appSlug = typeof app?.slug === 'string' && app.slug.trim() !== '' ? app.slug : null;
      const bucket = checkBucket(run.status === 'completed' ? run.conclusion : run.status, reader);
      if (unprotected && (positiveSafeIntOrNull(run.id) === null
        || (app !== null && (positiveSafeIntOrNull(app.id) === null || appSlug === null))
        || (bucket !== 'pending' && run.status !== 'completed'))) {
        reader.fail('provider_data_incomplete', 'head check run identity or state is incomplete');
      }
      return {
        kind: 'check_run' as const,
        name: reader.string(run.name, 'check run name'),
        bucket,
        link: typeof run.details_url === 'string' ? run.details_url : '',
        workflow: appSlug === 'github-actions' ? 'GitHub Actions' : '',
        app_id: app === null ? null : Number(app.id),
        app_slug: appSlug,
        id: positiveSafeIntOrNull(run.id),
        started_at: nonEmptyStringOrNull(run.started_at),
        completed_at: nonEmptyStringOrNull(run.completed_at),
        check_suite_id: checkSuiteId(run.check_suite),
      };
    }),
    ...statuses.map(status => ({
      kind: 'status' as const,
      name: reader.string(status.context, 'commit status context'),
      bucket: checkBucket(status.state, reader),
      link: typeof status.target_url === 'string' ? status.target_url : '',
      workflow: '',
      app_id: null,
      app_slug: null,
      id: null,
      started_at: null,
      completed_at: nonEmptyStringOrNull(status.created_at),
      check_suite_id: null,
    })),
  ];
}

function validAppSlug(value: string): string | null {
  return value !== '.' && value !== '..' && GITHUB_APP_SLUG.test(value) ? value : null;
}

function statusCreatorAppSlug(value: unknown, reader: ProviderReader): string | null {
  if (value === null || value === undefined) return null;
  const creator = reader.object(value, 'commit status creator');
  if (creator.type !== 'Bot') return null;
  const urlMatch = typeof creator.html_url === 'string' ? GITHUB_APP_URL.exec(creator.html_url) : null;
  const urlSlug = urlMatch ? validAppSlug(urlMatch[1]!) : null;
  const loginSlug = typeof creator.login === 'string' && creator.login.endsWith('[bot]')
    ? validAppSlug(creator.login.slice(0, -'[bot]'.length))
    : null;
  if (urlSlug !== null && loginSlug !== null && urlSlug.toLowerCase() !== loginSlug.toLowerCase()) {
    reader.fail('provider_data_incomplete', 'commit status creator app slug is inconsistent');
  }
  return urlSlug ?? loginSlug;
}

/**
 * Resolve verified App attribution for pinned commit statuses from individual
 * `/statuses` rows (newest first), where GitHub includes the status `creator`.
 */
function resolvePinnedCommitStatuses(
  identity: ProviderIdentityData,
  rollup: readonly CommitCheck[],
  targets: readonly { readonly name: string; readonly app_id: number }[],
  reader: ProviderReader,
): ReadonlyMap<string, CommitCheck> {
  const resolved = new Map<string, CommitCheck>();
  if (targets.length === 0) return resolved;
  const neededContexts = new Set(targets.map(target => target.name));
  const remaining = new Set(targets.map(target => `${target.name}\0${target.app_id}`));
  const appIdBySlug = new Map<string, number | null>();
  for (const check of rollup) {
    if (check.app_slug !== null && check.app_id !== null) appIdBySlug.set(check.app_slug.toLowerCase(), check.app_id);
  }
  const resolveAppId = (slug: string): number | null => {
    const key = slug.toLowerCase();
    if (appIdBySlug.has(key)) return appIdBySlug.get(key)!;
    const raw = reader.ghOptional(['api', `apps/${encodeURIComponent(slug)}`]);
    if (raw === null) {
      appIdBySlug.set(key, null);
      return null;
    }
    const app = reader.object(raw, 'commit status creator app');
    if (typeof app.slug !== 'string' || app.slug.toLowerCase() !== key
      || !Number.isSafeInteger(app.id) || Number(app.id) < 1) {
      reader.fail('provider_data_incomplete', 'commit status creator app ID is invalid');
    }
    const id = Number(app.id);
    appIdBySlug.set(key, id);
    return id;
  };
  const path = `repos/${identity.repo_name_with_owner}/commits/${identity.head_sha}/statuses`;
  for (let page = 1; page <= MAX_COMMIT_STATUS_PAGES; page++) {
    const rows = reader.gh(['api', `${path}?per_page=100&page=${page}`]);
    if (!Array.isArray(rows)) reader.fail('provider_data_incomplete', 'provider commit statuses must be an array');
    for (const entry of rows) {
      const status = reader.object(entry, 'commit status');
      const context = reader.string(status.context, 'commit status context');
      if (!neededContexts.has(context)) continue;
      const slug = statusCreatorAppSlug(status.creator, reader);
      if (slug === null) continue;
      const appId = resolveAppId(slug);
      if (appId === null) continue;
      const key = `${context}\0${appId}`;
      if (!remaining.has(key)) continue;
      resolved.set(key, {
        kind: 'status',
        name: context,
        bucket: checkBucket(status.state, reader),
        link: typeof status.target_url === 'string' ? status.target_url : '',
        workflow: '',
        app_id: appId,
        app_slug: slug,
        id: null,
        started_at: null,
        completed_at: nonEmptyStringOrNull(status.created_at),
        check_suite_id: null,
      });
      remaining.delete(key);
      if (remaining.size === 0) return resolved;
    }
    if (rows.length < 100) return resolved;
    if (page === MAX_COMMIT_STATUS_PAGES) {
      reader.fail('provider_data_incomplete', 'provider commit statuses were not exhaustively observed');
    }
  }
  return resolved;
}

function isRepositoryActionsCheckRun(
  identity: ProviderIdentityData,
  check: CommitCheck,
): RequiredCheckLink | null {
  if (check.kind !== 'check_run' || check.app_slug !== 'github-actions') return null;
  const parsed = parseCheckLink(identity, check.link);
  return parsed.ok ? parsed.link : null;
}

function supersedeRequiredActionsCheckRuns(
  identity: ProviderIdentityData,
  matches: readonly CommitCheck[],
  reader: ProviderReader,
  cachedRuns: Map<string, CachedRequiredCheckRun>,
  unprotected = false,
): readonly CommitCheck[] {
  if (matches.length <= 1) return matches;
  const linked = matches.map(check => ({ check, link: isRepositoryActionsCheckRun(identity, check) }));
  // Fast path: <= 1 repository Actions check run requires zero additional GitHub API requests.
  if (linked.filter(entry => entry.link !== null).length <= 1) return matches;

  const candidates: SupersedingCheckCandidate<CommitCheck>[] = linked.map(({ check, link }) => {
    if (link === null) {
      return {
        check,
        kind: check.kind,
        name: check.name,
        app_id: check.app_id,
        app_slug: check.app_slug,
        id: check.id,
        started_at: check.started_at,
        completed_at: check.completed_at,
        actions_run: null,
      };
    }
    let cached = cachedRuns.get(link.run_api_path);
    if (cached === undefined) {
      cached = parseRequiredCheckRunFacts(identity, reader.gh(['api', link.run_api_path]), link);
      cachedRuns.set(link.run_api_path, cached);
    }
    return {
      check,
      kind: check.kind,
      name: check.name,
      app_id: check.app_id,
      app_slug: check.app_slug,
      id: check.id,
      started_at: check.started_at,
      completed_at: check.completed_at,
      // Separate dispatches can select different inputs. Neither proves that it replaces the other.
      actions_run: cached.ok && !(unprotected && cached.facts.event === 'workflow_dispatch')
        ? {
          run_id: link.run_id,
          job_id: link.job_id,
          workflow_id: cached.facts.workflow_id,
          path: cached.facts.path,
          event: cached.facts.event,
          created_at: cached.facts.created_at,
        }
        : null,
    };
  });
  return selectSupersedingRequiredChecks(candidates);
}

/** Only GitHub's explicit protection failure and the exact branch read can establish an unprotected base. */
export function readBaseRequiredStatusChecks(identity: ProviderIdentityData, reader: ProviderReader): Record<string, unknown> | null {
  const path = `repos/${identity.repo_name_with_owner}/branches/${encodeURIComponent(identity.base_ref)}`;
  const protection = reader.object(reader.gh(['api', `${path}/protection`], [0, 1]), 'base protection');
  if (protection.status !== '404') {
    // A protected branch can require checks only through rulesets. Reserve null for a verified unprotected base.
    return reader.object(protection.required_status_checks ?? { contexts: [] }, 'base required status checks');
  }
  if (protection.message !== 'Branch not protected') reader.fail('provider_unavailable', 'base protection is unavailable');
  const branch = reader.object(reader.gh(['api', path]), 'base branch');
  if (branch.name !== identity.base_ref || typeof branch.protected !== 'boolean'
    || !isNonNullGitOid(reader.object(branch.commit, 'base branch commit').sha)) {
    reader.fail('provider_data_incomplete', 'the selected base branch is not confirmed unprotected');
  }
  // GitHub reports no classic protection on a branch that only a ruleset protects. The ruleset then names the checks.
  return branch.protected ? { contexts: [] } : null;
}

/**
 * The checks that must pass: base protection contexts and ruleset required checks.
 * Only an unprotected base with no applicable rules uses every check that ran on the head.
 */
export function protectedChecks(
  identity: ProviderIdentityData,
  rollup: readonly CommitCheck[],
  requiredStatusChecksAtBase: Record<string, unknown> | null,
  reader: ProviderReader,
  cachedRuns: Map<string, CachedRequiredCheckRun> = new Map(),
): CommitCheck[] {
  const protection = requiredStatusChecksAtBase ?? { contexts: [] };
  const contexts = protection.contexts;
  if (!Array.isArray(contexts)) reader.fail('provider_data_incomplete', 'base protection status check contexts are invalid');
  const requiredApps = new Map<string, Set<number | null>>();
  const add = (context: unknown, app: unknown): void => {
    const name = reader.string(context, 'protected check context');
    if (app !== null && !Number.isSafeInteger(app)) reader.fail('provider_data_incomplete', 'required check app ID is invalid');
    const apps = requiredApps.get(name) ?? new Set<number | null>();
    apps.add(app === null || app === -1 ? null : Number(app));
    requiredApps.set(name, apps);
  };
  if (protection.checks !== undefined) {
    if (!Array.isArray(protection.checks)) reader.fail('provider_data_incomplete', 'base required checks are invalid');
    for (const value of protection.checks) {
      const check = reader.object(value, 'base required check');
      add(check.context, check.app_id);
    }
  }
  for (const context of contexts) if (!requiredApps.has(reader.string(context, 'protected check context'))) add(context, null);
  const path = `repos/${identity.repo_name_with_owner}/rules/branches/${encodeURIComponent(identity.base_ref)}?per_page=100`;
  const pages = reader.gh(['api', path, '--paginate', '--slurp']);
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    reader.fail('provider_data_incomplete', 'base branch rules are invalid');
  }
  const rules = pages.flat();
  if (requiredStatusChecksAtBase === null) {
    if (rules.length !== 0) reader.fail('provider_data_incomplete', 'the branch reports no protection but has applicable rules');
    const applicable = rollup.filter(check => check.bucket !== 'skipping');
    const checks = supersedeRequiredActionsCheckRuns(identity, applicable, reader, cachedRuns, true);
    for (const check of checks) {
      if (check.bucket !== 'pending' && parseIsoTimestampMs(check.completed_at) === null) {
        reader.fail('provider_data_incomplete', 'head check completion time is unavailable');
      }
    }
    return [...checks];
  }
  for (const value of rules) {
    const rule = reader.object(value, 'base branch rule');
    const type = reader.string(rule.type, 'base branch rule type');
    if (type !== 'required_status_checks') continue;
    const checks = reader.object(rule.parameters, 'base required branch rule').required_status_checks;
    if (!Array.isArray(checks) || checks.length === 0) reader.fail('provider_data_incomplete', 'base required rule checks are invalid');
    for (const row of checks) {
      const check = reader.object(row, 'base required rule check');
      add(check.context, check.integration_id ?? null);
    }
  }
  if (requiredApps.size === 0) reader.fail('provider_data_incomplete', 'base protection has no required check contexts');
  const statusContexts = new Set(rollup.filter(check => check.kind === 'status').map(check => check.name));
  const pinnedStatusTargets: { readonly name: string; readonly app_id: number }[] = [];
  for (const [name, apps] of requiredApps) {
    if (!statusContexts.has(name)) continue;
    for (const app of apps) {
      if (app !== null) pinnedStatusTargets.push({ name, app_id: app });
    }
  }
  const resolvedPinnedStatuses = resolvePinnedCommitStatuses(identity, rollup, pinnedStatusTargets, reader);
  const checks = new Set<CommitCheck>();
  for (const [name, apps] of requiredApps) {
    for (const app of apps) {
      const matches = app === null
        ? rollup.filter(check => check.name === name)
        : [
          ...rollup.filter(check => check.kind === 'check_run' && check.name === name && check.app_id === app),
          ...(() => {
            const match = resolvedPinnedStatuses.get(`${name}\0${app}`);
            return match === undefined ? [] : [match];
          })(),
        ];
      if (matches.length === 0) reader.fail('provider_data_incomplete', `protected check context is missing: ${name}`,
        undefined, 'a base protection required_status_checks context is missing from the required checks');
      for (const check of supersedeRequiredActionsCheckRuns(identity, matches, reader, cachedRuns)) checks.add(check);
    }
  }
  return [...checks];
}

interface RequiredCheckLink {
  readonly run_id: number;
  readonly job_id: number;
  readonly run_api_path: string;
  readonly job_url: string;
}

type CheckLinkParseResult =
  | { readonly ok: true; readonly link: RequiredCheckLink }
  | { readonly ok: false; readonly message: string };

function parseCheckLink(identity: ProviderIdentityData, link: string): CheckLinkParseResult {
  let url: URL;
  try { url = new URL(link); } catch { return { ok: false, message: 'required Actions check URL unavailable' }; }
  const segments = url.pathname.split('/').filter(Boolean);
  const [owner, repo] = identity.repo_name_with_owner.split('/');
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || segments.length !== 7
    || segments[0] !== owner || segments[1] !== repo || segments[2] !== 'actions'
    || segments[3] !== 'runs' || segments[5] !== 'job' || !/^\d+$/.test(segments[4]!) || !/^\d+$/.test(segments[6]!)) {
    return { ok: false, message: 'required check is not a repository Actions check' };
  }
  const runId = Number(segments[4]);
  const jobId = Number(segments[6]);
  if (!Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(jobId) || jobId < 1) {
    return { ok: false, message: 'required check is not a repository Actions check' };
  }
  return {
    ok: true,
    link: Object.freeze({
      run_id: runId,
      job_id: jobId,
      run_api_path: `repos/${identity.repo_name_with_owner}/actions/runs/${segments[4]}`,
      job_url: link,
    }),
  };
}

function checkLink(identity: ProviderIdentityData, link: string, reader: ProviderReader): RequiredCheckLink {
  const parsed = parseCheckLink(identity, link);
  if (!parsed.ok) reader.fail('provider_data_incomplete', parsed.message);
  return parsed.link;
}

export interface RequiredCheckRunFacts {
  readonly path: string;
  readonly event: string;
  readonly created_at: string | null;
  readonly head_sha: string;
  readonly run_attempt: number;
  readonly confirmed_success: boolean;
  readonly workflow_id: number | null;
}

export type CachedRequiredCheckRun =
  | { readonly ok: true; readonly facts: RequiredCheckRunFacts }
  | { readonly ok: false; readonly message: string };

function parseRequiredCheckRunFacts(
  identity: ProviderIdentityData,
  value: unknown,
  link: RequiredCheckLink,
): CachedRequiredCheckRun {
  const label = 'required check run';
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: `${label} must be an object` };
  }
  const run = value as Record<string, unknown>;
  if (typeof run.path !== 'string' || run.path.trim() === ''
    || typeof run.event !== 'string' || run.event.trim() === ''
    || run.head_sha !== identity.head_sha
    || !Array.isArray(run.pull_requests) || !run.pull_requests.some(pr => pr?.number === identity.pr_number
      && pr.head?.sha === identity.head_sha && pr.base?.sha === identity.base_sha)) {
    return { ok: false, message: `${label} does not bind this PR/head/base` };
  }
  const attempt = run.run_attempt === undefined ? 1 : run.run_attempt;
  if (!Number.isSafeInteger(attempt) || Number(attempt) < 1) {
    return { ok: false, message: `${label} attempt is invalid` };
  }
  let createdAt: string | null = null;
  if (run.created_at !== undefined && run.created_at !== null) {
    if (typeof run.created_at !== 'string' || parseIsoTimestampMs(run.created_at) === null) {
      return { ok: false, message: `${label} created_at is invalid` };
    }
    createdAt = run.created_at;
  }
  return {
    ok: true,
    facts: Object.freeze({
      path: run.path,
      event: run.event,
      created_at: createdAt,
      head_sha: run.head_sha,
      run_attempt: Number(attempt),
      confirmed_success: run.id === link.run_id && run.run_attempt !== undefined && run.status === 'completed' && run.conclusion === 'success',
      workflow_id: Number.isSafeInteger(run.workflow_id) && Number(run.workflow_id) > 0 ? Number(run.workflow_id) : null,
    }),
  };
}

type AttemptConclusion = 'success' | 'failure' | 'timed_out' | 'cancelled' | 'skipped' | 'unknown';

function attemptConclusion(value: unknown): AttemptConclusion {
  return ['success', 'failure', 'timed_out', 'cancelled', 'skipped'].includes(String(value))
    ? value as AttemptConclusion : 'unknown';
}

interface AttemptJob {
  readonly id: number;
  readonly name: string;
  readonly conclusion: AttemptConclusion;
  readonly check_run_id: number | null;
  readonly steps: readonly { readonly name: string; readonly conclusion: AttemptConclusion }[];
}

function attemptJob(value: unknown, reader: ProviderReader): AttemptJob {
  const job = reader.object(value, 'required check attempt job');
  if (!Number.isSafeInteger(job.id) || Number(job.id) < 1 || typeof job.name !== 'string' || job.name.trim() === '') {
    reader.fail('provider_data_incomplete', 'required check attempt job identity is incomplete');
  }
  if (!Array.isArray(job.steps)) reader.fail('provider_data_incomplete', 'required check attempt steps are unavailable');
  const steps = job.steps.map(entry => {
    const step = reader.object(entry, 'required check attempt step');
    return Object.freeze({
      name: reader.string(step.name, 'required check attempt step name'),
      conclusion: attemptConclusion(step.conclusion),
    });
  });
  const checkRun = typeof job.check_run_url === 'string'
    ? /^https:\/\/api\.github\.com\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/check-runs\/(\d+)$/u.exec(job.check_run_url)
    : null;
  return Object.freeze({
    id: Number(job.id),
    name: job.name,
    conclusion: attemptConclusion(job.conclusion),
    check_run_id: checkRun ? Number(checkRun[1]) : null,
    steps: Object.freeze(steps),
  });
}

interface AttemptJobsPage {
  readonly total_count: number;
  readonly jobs: readonly AttemptJob[];
}

function parseAttemptJobsPage(value: unknown, reader: ProviderReader): AttemptJobsPage {
  const page = reader.object(value, 'required check attempt jobs');
  if (!Array.isArray(page.jobs) || !Number.isSafeInteger(page.total_count) || Number(page.total_count) < 1) {
    reader.fail('provider_data_incomplete', 'required check attempt jobs were not exhaustively observed');
  }
  return {
    total_count: Number(page.total_count),
    jobs: page.jobs.map(entry => attemptJob(entry, reader)),
  };
}

function* attemptJobs(
  runApiPath: string,
  attempt: number,
  reader: ProviderReader,
): Generator<ProviderRequest, AttemptJob[], unknown> {
  const jobs: AttemptJob[] = [];
  const seenIds = new Set<number>();
  let expectedTotal: number | null = null;
  for (let page = 1; page <= MAX_ATTEMPT_JOB_PAGES; page++) {
    const parsed = parseAttemptJobsPage(
      yield { args: ['api', `${runApiPath}/attempts/${attempt}/jobs?per_page=${ATTEMPT_JOBS_PER_PAGE}&page=${page}`] },
      reader,
    );
    if (expectedTotal === null) {
      expectedTotal = parsed.total_count;
      if (expectedTotal > ATTEMPT_JOBS_PER_PAGE * MAX_ATTEMPT_JOB_PAGES) {
        reader.fail('provider_data_incomplete', 'required check attempt jobs were not exhaustively observed');
      }
    } else if (parsed.total_count !== expectedTotal) {
      reader.fail('provider_data_incomplete', 'required check attempt jobs total_count changed during pagination');
    }
    if (parsed.jobs.length === 0) {
      reader.fail('provider_data_incomplete', 'required check attempt jobs were not exhaustively observed');
    }
    for (const job of parsed.jobs) {
      if (seenIds.has(job.id)) {
        reader.fail('provider_data_incomplete', 'required check attempt jobs contained duplicate job identities');
      }
      seenIds.add(job.id);
      jobs.push(job);
    }
    if (jobs.length > expectedTotal) {
      reader.fail('provider_data_incomplete', 'required check attempt jobs were not exhaustively observed');
    }
    if (jobs.length === expectedTotal) return jobs;
  }
  reader.fail('provider_data_incomplete', 'required check attempt jobs were not exhaustively observed');
}

interface AnnotationEvidence {
  readonly excerpt: string | null;
  readonly tests: readonly string[];
}

/** A test reporter names the failed child in the annotation title or first message line. */
const TEST_IDENTIFIER = /(?:[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?(?::\d+)?|\S+\s+>\s+\S+)/u;

function annotationEvidence(value: unknown, reader: ProviderReader): AnnotationEvidence {
  if (!Array.isArray(value)) return Object.freeze({ excerpt: null, tests: Object.freeze([]) });
  const messages: string[] = [];
  const tests: string[] = [];
  for (const entry of value) {
    const annotation = reader.object(entry, 'job annotation');
    if (typeof annotation.title === 'string') {
      const title = annotation.title.trim();
      if (title !== '' && TEST_IDENTIFIER.test(title)) tests.push(title);
    }
    if (typeof annotation.message !== 'string') continue;
    const message = annotation.message.trim();
    if (message === '') continue;
    messages.push(message);
    const firstLine = message.split(/\r?\n/u)[0]!.trim();
    if (TEST_IDENTIFIER.test(firstLine)) tests.push(firstLine);
  }
  const joined = messages.slice(0, 3).join('\n');
  return Object.freeze({
    excerpt: joined === '' ? null : joined.length > 4_000 ? `${joined.slice(0, 4_000)}…` : joined,
    tests: Object.freeze([...new Set(tests)]),
  });
}

const FAILED_ATTEMPT_CONCLUSIONS: ReadonlySet<AttemptConclusion> = new Set(['failure', 'timed_out', 'cancelled']);

function jobFailed(job: AttemptJob): boolean {
  return FAILED_ATTEMPT_CONCLUSIONS.has(job.conclusion) || job.steps.some(step => FAILED_ATTEMPT_CONCLUSIONS.has(step.conclusion));
}

const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/u;

/** The workflow file content at the run revision; null when it is unavailable or unreadable. */
function workflowDefinitionText(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const file = value as Record<string, unknown>;
  if (file.type !== 'file' || file.encoding !== 'base64' || typeof file.content !== 'string') return null;
  try {
    const text = Buffer.from(file.content.replace(/\s/gu, ''), 'base64').toString('utf8');
    return text.trim() === '' ? null : text;
  } catch {
    return null;
  }
}

function attemptObservation(
  job: AttemptJob,
  attempt: number,
  runUrl: string,
  link: RequiredCheckLink,
  annotation: AnnotationEvidence | undefined,
): RequiredCheckAttemptObservationV1 {
  const skipped = job.steps.filter(step => step.conclusion === 'skipped').map(step => step.name);
  const executed = [job.name, ...job.steps.filter(step => step.conclusion !== 'skipped').map(step => step.name)];
  return Object.freeze({
    run_id: link.run_id,
    attempt,
    job_id: job.id,
    job_name: job.name,
    run_url: runUrl,
    job_url: job.id === link.job_id ? link.job_url : `${runUrl}/job/${job.id}`,
    conclusion: job.conclusion,
    steps: Object.freeze(job.steps.filter(step => FAILED_ATTEMPT_CONCLUSIONS.has(step.conclusion)).map(step => step.name)),
    failed_tests: annotation?.tests ?? Object.freeze([]),
    logs_available: false,
    failure_excerpt: annotation?.excerpt ?? null,
    platform_evidence: Object.freeze([]),
    scope: Object.freeze({ executed: Object.freeze(executed), skipped: Object.freeze(skipped) }),
    test_execution: null,
  });
}

/**
 * Reads the attempt history of one required check. A rerun keeps one run id
 * and increments the attempt; this collector follows that link. The linked job
 * is the check itself. When other jobs failed in the same attempt, the
 * collector reads the workflow revision's declared needs and preserves the
 * proven failed children. Without proof the association stays unknown and the
 * summary job keeps the reported failure point.
 */
function* checkEvidence(
  identity: ProviderIdentityData,
  check: ProviderCheck,
  run: RequiredCheckRunFacts,
  link: RequiredCheckLink,
  reader: ProviderReader,
): Generator<ProviderRequest, RequiredCheckFailureEvidenceV1 | null, unknown> {
  // A first-attempt green or pending check has no failure history to record.
  if (run.run_attempt === 1 && (check.bucket === 'pass' || check.bucket === 'pending')) return null;
  const pages: AttemptJob[][] = [];
  for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
    pages.push(yield* attemptJobs(link.run_api_path, attempt, reader));
  }
  const linked = pages.flat().find(job => job.id === link.job_id);
  if (!linked) reader.fail('provider_data_incomplete', 'required check job link does not resolve');
  const linkedJobs = pages.map((page, index) => page.find(job => job.id === link.job_id)
    ?? page.find(job => job.name === linked.name && jobFailed(job))
    ?? page.find(job => job.name === linked.name)
    ?? (index + 1 === run.run_attempt ? linked : undefined));
  if (linkedJobs.some(job => job === undefined)) {
    reader.fail('provider_data_incomplete', 'required check rerun did not preserve the failed job');
  }
  const attemptsJobs = linkedJobs as AttemptJob[];
  const checkFailed = attemptsJobs.some(jobFailed);
  const succeededEveryAttempt = !checkFailed && attemptsJobs.every(job => job.conclusion === 'success');
  // Omit same-name sibling failures when this check's own selected attempts all
  // succeeded: the sibling has its own check run and failure evidence.
  const otherFailed = pages.flatMap((page, index) =>
    page.filter(job => job.id !== attemptsJobs[index]!.id
      && FAILED_ATTEMPT_CONCLUSIONS.has(job.conclusion)
      && !(succeededEveryAttempt && job.name === linked.name)));

  let association: 'direct' | 'declared_needs' | 'unknown' = 'direct';
  const childAssociations = new Map<string, 'declared_needs' | 'unknown'>();
  if (otherFailed.length > 0) {
    const contentsPath = WORKFLOW_PATH.test(run.path) ? run.path : null;
    const definitions: (string | null)[] = [];
    for (const ref of contentsPath === null ? [] : [run.head_sha, identity.base_sha]) {
      definitions.push(workflowDefinitionText(yield {
        args: ['api', `repos/${identity.repo_name_with_owner}/contents/${contentsPath}?ref=${ref}`],
        optional: true,
      }));
    }
    // A pull_request run takes its jobs from the merge commit; the head copy
    // is that graph only when the base copy is the same text.
    const [head, base] = definitions;
    const graph = head == null || head !== base ? null : parseWorkflowGraph(head);
    const placement = graph === null ? null
      : placeFailedJobs(graph, linked.name, otherFailed.map(job => job.name));
    // Old failures are not evidence for this check only when it succeeded in
    // every attempt and each failed job resolves outside its full needs graph.
    if (placement !== null && [...placement.failed.values()].every(where => where === 'outside')
      && succeededEveryAttempt) return null;
    const needed = otherFailed.filter(job => placement?.failed.get(job.name) === 'needed');
    if (needed.length > 0) {
      association = 'declared_needs';
      for (const job of needed) childAssociations.set(job.name, 'declared_needs');
    } else if (!(placement?.direct && checkFailed)) {
      // A check with no needs stays direct only when one of its own attempts failed.
      association = 'unknown';
      for (const job of otherFailed) childAssociations.set(job.name, 'unknown');
    }
  }

  // Annotations are read once per failed job identity, never invented.
  const annotationJobs = new Map<number, AttemptJob>();
  const noteAnnotations = (job: AttemptJob | undefined): void => {
    if (job === undefined || !FAILED_ATTEMPT_CONCLUSIONS.has(job.conclusion) || job.check_run_id === null) return;
    annotationJobs.set(job.id, job);
  };
  for (const job of attemptsJobs) noteAnnotations(job);
  for (const name of childAssociations.keys()) {
    for (const page of pages) noteAnnotations(page.find(job => job.name === name));
  }
  const annotations = new Map<number, AnnotationEvidence>();
  for (const job of annotationJobs.values()) {
    annotations.set(job.id, annotationEvidence(yield {
      args: ['api', `repos/${identity.repo_name_with_owner}/check-runs/${job.check_run_id}/annotations?per_page=100`],
      optional: true,
    }, reader));
  }

  const runUrl = `https://github.com/${identity.repo_name_with_owner}/actions/runs/${link.run_id}`;
  const attempts = attemptsJobs.map((job, index) => attemptObservation(
    job, index + 1, runUrl, link, annotations.get(job.id),
  ));
  const children: RequiredCheckChildObservationV1[] = [...childAssociations.entries()].map(([name, childAssociation]) => ({
    job_name: name,
    association: childAssociation,
    attempts: pages.flatMap((page, index) => {
      const job = page.find(entry => entry.name === name);
      return job === undefined ? [] : [attemptObservation(job, index + 1, runUrl, link, annotations.get(job.id))];
    }),
  }));
  // Without failure evidence of its own or of a declared need, a check that is
  // not green now stays blocked by its bucket; a green check with an attempt
  // that did not succeed reaches the fail-closed assessment.
  if (!checkFailed && association !== 'declared_needs'
    && (check.bucket !== 'pass' || (children.length === 0 && succeededEveryAttempt))) return null;
  if (attemptsJobs.length > 1 && attemptsJobs[attemptsJobs.length - 1]!.conclusion === 'success') {
    const latestTestExecution = (yield { test_execution: {
      repository: identity.repo_name_with_owner,
      run_id: link.run_id,
      attempt: run.run_attempt,
    } }) as RequiredCheckTestExecutionV1;
    const last = attempts[attempts.length - 1]!;
    attempts[attempts.length - 1] = Object.freeze({ ...last, test_execution: latestTestExecution });
  }
  return assessRequiredCheckFailure({
    check_name: check.name,
    head_sha: identity.head_sha,
    base_sha: identity.base_sha,
    merge_tree_sha: null,
    workflow: Object.freeze({ path: run.path, id: run.workflow_id, revision: run.head_sha }),
    attempts: Object.freeze(attempts),
    association,
    children: Object.freeze(children),
    declared_cause: null,
  });
}

/** Read protocol for required-check failures; `reader.driveRequests` answers its requests. */
function* requiredCheckFailures(
  identity: ProviderIdentityData,
  checks: readonly ProviderCheck[],
  reader: ProviderReader,
  unprotected: boolean,
  cachedRuns?: Map<string, CachedRequiredCheckRun>,
): Generator<ProviderRequest, RequiredCheckFailureEvidenceV1[], unknown> {
  const runs = cachedRuns ?? new Map<string, CachedRequiredCheckRun>();
  const resolved: { readonly check: ProviderCheck; readonly link: RequiredCheckLink; readonly run: RequiredCheckRunFacts }[] = [];
  for (const check of checks) {
    if (check.workflow === '' && !/^https?:\/\/github\.com\/[^/]+\/[^/]+\/actions\//u.test(check.link)) continue;
    const link = checkLink(identity, check.link, reader);
    let cached = runs.get(link.run_api_path);
    if (cached === undefined) {
      cached = parseRequiredCheckRunFacts(identity, yield { args: ['api', link.run_api_path] }, link);
      runs.set(link.run_api_path, cached);
    }
    if (!cached.ok) reader.fail('provider_data_incomplete', cached.message);
    if (unprotected && check.bucket === 'pass' && !cached.facts.confirmed_success) {
      reader.fail('provider_data_incomplete', 'passing head check does not bind a successful current Actions attempt');
    }
    resolved.push({ check, link, run: cached.facts });
  }
  const evidence: RequiredCheckFailureEvidenceV1[] = [];
  for (const { check, link, run } of resolved) {
    const failure = yield* checkEvidence(identity, check, run, link, reader);
    if (failure) evidence.push(failure);
  }
  return evidence;
}

export function collectRequiredCheckFailures(
  identity: ProviderIdentityData,
  checks: readonly ProviderCheck[],
  reader: ProviderReader,
  unprotected: boolean,
  cachedRuns?: Map<string, CachedRequiredCheckRun>,
): RequiredCheckFailureEvidenceV1[] {
  return reader.driveRequests(requiredCheckFailures(identity, checks, reader, unprotected, cachedRuns));
}
