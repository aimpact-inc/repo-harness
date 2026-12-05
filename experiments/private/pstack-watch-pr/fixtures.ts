import { collectPullRequestMergeReadiness } from '../../../src/effects/publication/merge-readiness';
import { projectPullRequestMergeReadiness, type ProviderMergeReadinessFactsV1 } from '../../../src/core/publication/merge-readiness';
import { parseFastCheck, parsePullRequest, parseReviewThreads, WatcherQueryError } from './vendor/github.ts';
import type { GitHubReader, PrContext, PollingOptions } from './vendor/types.ts';
import { parsePrNumber } from './vendor/types.ts';
import type { WatchClock } from './vendor/policy.ts';

export const HEAD = 'a'.repeat(40);
export const BASE = 'b'.repeat(40);
export const OTHER = 'c'.repeat(40);
const REQUIRED_CONTEXT = 'Required / CI';
export const context = (number = 1): PrContext => ({ owner: 'fixture', repo: 'offline', number: parsePrNumber(number) });
export const options: PollingOptions = { interval: 10, sweepInterval: 300, timeout: 40, maxQueryErrors: 5, allowDraft: false };
export interface RawCheck { name: string; bucket: string; state: string; link: string }
export interface RawPr {
  number: number; url: string; state: string; isDraft: boolean; headRefOid: string;
  baseRefOid: string; headRefName: string; baseRefName: string; body: string;
  reviewDecision: string | null; mergeable: string; mergeStateStatus: string; mergedAt: string | null;
}
export interface Fixture {
  name: string;
  pr: RawPr;
  checks: RawCheck[];
  threads: { id: string; isResolved: boolean; comments: { nodes: never[] } }[];
  hasNextPage: boolean;
  expectedHead: string;
  expectedBase: string;
  identityStates?: Partial<RawPr>[];
  graphHead?: string;
  graphBase?: string;
  graphErrors?: unknown[];
  unavailable?: boolean;
}
export function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}
export function fixture(name = 'clean', patch: Partial<Fixture> = {}): Fixture {
  return frozen({ name, pr: {
    number: 1, url: 'https://github.com/fixture/offline/pull/1', state: 'OPEN',
    isDraft: false, headRefOid: HEAD, baseRefOid: BASE, headRefName: 'feature',
    baseRefName: 'main', body: '', reviewDecision: 'APPROVED', changedFiles: 0, mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', mergedAt: null,
  }, checks: [check()], threads: [], hasNextPage: false,
  expectedHead: HEAD, expectedBase: BASE, ...patch });
}
export function changePr(name: string, patch: Partial<RawPr>): Fixture {
  return fixture(name, { pr: { ...fixture().pr, ...patch } });
}
export function check(bucket = 'pass', name = REQUIRED_CONTEXT): RawCheck {
  return { name, bucket, state: bucket === 'pass' ? 'SUCCESS' : bucket === 'pending' ? 'PENDING' : 'FAILURE',
    link: 'https://github.com/fixture/offline/actions/runs/123/job/456' };
}
export function thread(id: number, isResolved = true) {
  return { id: `thread-${id}`, isResolved, comments: { nodes: [] as never[] } };
}
/** Both adapters replay this same frozen timeline independently. A provider
 * identity can move just after the facts response was captured. The observation
 * has then completed, but its initial identity is no longer current. */
export function temporalProvider(f: Fixture) {
  const states = frozen((f.identityStates ?? [{}]).map(patch => ({ ...f.pr, ...patch })));
  const identityReads: RawPr[] = [];
  const transitions: { before: RawPr; after: RawPr }[] = [];
  let index = 0;
  return {
    identityReads,
    transitions,
    current: () => states[index],
    readIdentity() {
      const identity = states[index];
      identityReads.push(identity);
      return identity;
    },
    completeFacts() {
      if (states.length === 1) return;
      const before = states[index];
      index = (index + 1) % states.length;
      transitions.push(frozen({ before, after: states[index] }));
    },
  };
}
export function watcherReader(f: Fixture) {
  const source = temporalProvider(f);
  const calls: string[] = [];
  const count = (name: string) => {
    calls.push(name);
    if (f.unavailable) throw new WatcherQueryError({ kind: 'command-exit', retryable: true, detail: 'fixture unavailable', code: 1 });
  };
  const reader: GitHubReader = Object.freeze({
    async originRepo() { throw new Error('No repository discovery in this experiment'); },
    async currentPr() { throw new Error('No PR discovery in this experiment'); },
    async openPullRequests() { throw new Error('No live stack discovery in this experiment'); },
    async pullRequest(ctx: PrContext) { count('pullRequest'); return frozen(parsePullRequest(source.readIdentity(), ctx)); },
    async checksFastPath() { count('checksFastPath'); return frozen({ kind: 'checks' as const, checks: f.checks.map(parseFastCheck) }); },
    async checkRollupPage() { count('checkRollupPage'); return frozen({ checks: [], endCursor: null }); },
    async reviewThreads() {
      count('reviewThreads');
      return frozen(parseReviewThreads({ errors: f.graphErrors, data: { repository: { pullRequest: {
        headRefOid: f.graphHead ?? source.current().headRefOid, baseRefOid: f.graphBase ?? source.current().baseRefOid,
        reviewThreads: { nodes: f.threads, pageInfo: { hasNextPage: f.hasNextPage } },
      } } } }));
    },
    async commitRollups() {
      count('commitRollups');
      const value = frozen([{ oid: source.current().headRefOid, state: 'SUCCESS' as const }]);
      source.completeFacts();
      return value;
    },
  });
  return { reader, calls, source };
}
function restCheckRun(c: RawCheck, headSha: string) {
  const status = c.bucket === 'pending' ? 'in_progress' : 'completed';
  const conclusion = c.bucket === 'pending' ? null
    : c.bucket === 'pass' ? 'success'
    : c.bucket === 'fail' ? 'failure'
    : c.bucket === 'cancel' ? 'cancelled'
    : c.bucket === 'skipping' ? 'skipped'
    : c.state.toLowerCase();
  return {
    name: c.name, head_sha: headSha, status, conclusion, details_url: c.link,
    app: { id: 15368, slug: 'github-actions' },
  };
}
export function collectBaseline(f: Fixture) {
  const calls: string[] = [];
  const source = temporalProvider(f);
  const repo = { id: 1001, node_id: 'R_fixture', full_name: 'fixture/offline', default_branch: 'main' };
  let current = source.current();
  const result = collectPullRequestMergeReadiness({
    repo_root: '.', repository: 'fixture/offline', provider_repository_id: '1001', pr_number: f.pr.number, expected_head_sha: f.expectedHead, expected_base_sha: f.expectedBase,
    gh_runner(args) {
      calls.push(args.slice(0, 3).join(' '));
      if (f.unavailable) return { status: 1, stdout: '', stderr: 'fixture unavailable' };
      const endpoint = args[0] === 'api' ? (args[1] ?? '') : '';
      let value: unknown;
      let status = 0;
      if (endpoint === 'repos/fixture/offline') value = repo;
      else if (endpoint === `repos/fixture/offline/pulls/${f.pr.number}`) {
        current = source.readIdentity();
        value = {
          number: current.number, html_url: current.url,
          state: current.state === 'MERGED' ? 'closed' : current.state.toLowerCase(),
          draft: current.isDraft, merged: current.state === 'MERGED',
          head: { sha: current.headRefOid, ref: current.headRefName },
          base: { sha: current.baseRefOid, ref: current.baseRefName, repo },
          body: current.body, changed_files: 0,
          mergeable: current.mergeable === 'UNKNOWN' ? null : current.mergeable === 'MERGEABLE',
        };
      } else if (endpoint.includes('/check-runs?')) {
        const runs = f.checks.map(entry => restCheckRun(entry, current.headRefOid));
        value = [{ total_count: runs.length, check_runs: runs }];
      } else if (endpoint.includes('/status?')) value = [{ total_count: 0, statuses: [] }];
      else if (endpoint === 'repos/fixture/offline/branches/main/protection') {
        value = { required_status_checks: { contexts: [...new Set([REQUIRED_CONTEXT, ...f.checks.map(c => c.name)])] } };
      } else if (endpoint.startsWith('repos/fixture/offline/rules/branches/')) value = [[]];
      else if (endpoint.includes('/actions/runs/')) {
        // REST binds secondary facts to head/base through the Actions run object.
        const boundHead = f.graphHead ?? current.headRefOid;
        const boundBase = f.graphBase ?? current.baseRefOid;
        value = {
          path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: boundHead,
          pull_requests: [{ number: current.number, head: { sha: boundHead }, base: { sha: boundBase } }],
          status: 'completed', conclusion: 'success',
        };
      } else if (endpoint.includes('/contents/')) { value = { status: '404' }; status = 1; }
      else if (endpoint.includes(`/pulls/${f.pr.number}/reviews?`)) {
        value = f.graphErrors
          ? { message: 'partial fixture response' }
          : [current.reviewDecision === 'CHANGES_REQUESTED' || current.reviewDecision === 'APPROVED'
            ? [{ id: 1, state: current.reviewDecision, user: { id: 2 } }] : []];
      } else if (endpoint.includes(`/pulls/${f.pr.number}/comments?`)) {
        const count = f.threads.length + (f.hasNextPage ? 1 : 0);
        const comments = Array.from({ length: count }, (_, i) => ({
          id: i + 1, in_reply_to_id: null, user: { type: 'User' },
        }));
        value = comments.length === 0 ? [[]] : [comments];
        if (comments.length === 0) source.completeFacts();
      } else if (endpoint === `repos/fixture/offline/pulls/${f.pr.number}/ccr/review_threads`) {
        value = f.threads.map((entry, i) => ({ comment_ids: [i + 1], resolved: entry.isResolved }));
        source.completeFacts();
      } else throw new Error(`Unexpected offline collector request: ${args.join(' ')}`);
      return { status, stdout: JSON.stringify(value) };
    },
  });
  return { result, calls, source };
}
// Stack rows are observations against explicit per-row identities. This uses
// the existing pure predicate, not the main-only collector or merge authority.
export function projectStackRow(f: Fixture) {
  const provider: ProviderMergeReadinessFactsV1 = {
    state: f.pr.state, is_draft: f.pr.isDraft, head_sha: f.pr.headRefOid, base_sha: f.pr.baseRefOid,
    review_decision: f.pr.reviewDecision, unresolved_thread_count: f.threads.filter(t => !t.isResolved).length,
    // Fixture threads carry no author, so every unresolved thread counts as a person's thread.
    unanswered_bot_thread_count: 0,
    rollback_boundary: { status: 'not_active' }, checks: f.checks as ProviderMergeReadinessFactsV1['checks'],
    check_failures: [],
    required_check_coverage: { status: 'absent' },
    generated_artifacts: { status: 'absent' },
    mergeable: f.pr.mergeable as ProviderMergeReadinessFactsV1['mergeable'],
  };
  // This predicate observes one row, not the base chain. A non-default base is
  // still a member: it is blocked by membership with an unobserved chain. The
  // caller cannot supply complete chain evidence it did not read.
  const member = f.pr.baseRefName !== 'main';
  const memberEntry = {
    pr_number: f.pr.number, head_ref: f.pr.headRefName, head_sha: f.expectedHead,
    base_ref: f.pr.baseRefName, base_sha: f.expectedBase,
  };
  return projectPullRequestMergeReadiness({ expected_head_sha: f.expectedHead, expected_base_sha: f.expectedBase,
    integration_mode: f.pr.state === 'MERGED' ? 'ancestor' : 'unmerged',
    observation: f.unavailable ? 'provider_unavailable' : f.hasNextPage ? 'provider_data_incomplete' : 'stable', provider,
    stack: member
      ? { member: true, depth: 0, chain: [memberEntry], final_base_sha: null, status: 'unobserved' }
      : { member: false, depth: 0, chain: [], final_base_sha: null, status: 'not_member' } });
}
export class Cancelled extends Error { constructor() { super('offline cancellation'); } }
export function logicalClock(cancelAfterSleeps = Infinity) {
  let now = 0;
  const sleeps: number[] = [];
  const clock: WatchClock = Object.freeze({
    now: () => now,
    observedAt: () => new Date(Date.UTC(2026, 9, 6) + now * 1000).toISOString(),
    async sleep(seconds: number) {
      sleeps.push(seconds);
      now += seconds;
      if (sleeps.length >= cancelAfterSleeps) throw new Cancelled();
    },
  });
  return { clock, sleeps };
}
