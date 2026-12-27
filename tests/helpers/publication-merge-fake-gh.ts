/**
 * A fake `gh` for the publication merge executor. It answers the readiness
 * reads and the executor's own reads and mutation from one scenario, and
 * records every call. On POSIX it reads the scenario and log paths that
 * `installFakeGh` bakes into its wrapper; on Windows the compiled executable
 * reads the same paths from the environment.
 */
import { spawnSync } from 'child_process';
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';

import { compileNativeTestExecutable } from './native-executable';

export const REPOSITORY = 'example/repo-harness';
export const REPOSITORY_ID = '1001';
export const PR = 42;
export const HEAD = 'a'.repeat(40);
export const BASE = 'b'.repeat(40);
export const MERGE_COMMIT = 'c'.repeat(40);
/** A main commit that the squash can land on after main moved: a descendant of BASE. */
const SQUASH_PARENT = '9'.repeat(40);
const REPOSITORY_NODE = 'R_publication_merge';
const PR_NODE = 'PR_publication_merge';

export const POLICY_ON = `${JSON.stringify({ merge_gate: { enabled: true }, publication: { acceptance_merge: 'on' } }, null, 2)}\n`;
export const POLICY_COVERAGE = `${JSON.stringify({ merge_gate: { enabled: true }, publication: {
  acceptance_merge: 'on',
  required_check_coverage: { protected_paths: ['api-surface/**'], required_checks: ['Required / CI', 'build, typecheck, test (matrix)'] },
} }, null, 2)}\n`;

export interface PublicationMergeScenario {
  /** Policy text at the base and head SHAs; null is a 404. */
  readonly policyBase: string | null;
  readonly policyHead: string | null;
  /** The live tip of main; default the base. */
  readonly liveTip?: string;
  /** Policy text at other SHAs, such as a moved live tip or the squash parent; null is a 404. */
  readonly policyAt?: Readonly<Record<string, string | null>>;
  /** `compare/<live tip>...<head>` reports the head behind the tip; default ahead. */
  readonly headBehindTip?: boolean;
  readonly isCrossRepository?: boolean;
  readonly autoMerge?: boolean;
  /** null is an unprotected branch (404). */
  readonly protection?: { readonly strict: boolean; readonly enforce_admins: boolean } | null;
  readonly requiredContexts?: readonly string[];
  readonly requiredRun?: Readonly<Record<string, unknown>>;
  /** The merge commit and the moved-main parent this scenario reports; default MERGE_COMMIT and SQUASH_PARENT. */
  readonly mergeCommit?: string;
  readonly squashParent?: string;
  /** The compare status of the expected base against the squash parent; default `ahead`. */
  readonly squashParentStatus?: string;
  readonly checks?: 'pass' | 'pending';
  /** The PR head and base this scenario reports; defaults to the module constants. */
  readonly head?: string;
  readonly base?: string;
  readonly baseRef?: string;
  /** The required-check view; defaults to one Required / CI check with `checks`. */
  readonly requiredChecks?: readonly { readonly name: string; readonly bucket: string; readonly link?: string; readonly workflow?: string; readonly conclusion?: string }[];
  /** The unfiltered check view the coverage rule reads. */
  readonly allChecks?: readonly { readonly name: string; readonly bucket: string }[];
  /** The REST pull-request files view; `previous_filename` marks a rename source. */
  readonly changedFiles?: readonly { readonly filename: string; readonly previous_filename?: string; readonly patch?: string }[];
  /** Issue comments already on the PR, as the provider lists them. */
  readonly existingComments?: readonly { readonly body: string; readonly html_url: string; readonly author_association?: string }[];
  /** Pull request reviews already on the PR, as the provider lists them. */
  readonly existingReviews?: readonly { readonly body: string; readonly html_url: string; readonly commit_id?: string; readonly state?: string; readonly author_association?: string }[];
  /** Persist posted comments and reviews across calls in this fixture directory. */
  readonly stateful?: boolean;
  /** When `stateful` and `unknownPost` are set, persist the write before returning the unknown outcome. */
  readonly unknownPostPersisted?: boolean;
  /** File-backed barrier for concurrency tests: signal `arrivedFile` and wait for `releaseFile` on the first matching POST. */
  readonly postBarrier?: { readonly stage: 'claim' | 'review' | 'record'; readonly arrivedFile: string; readonly releaseFile: string };
  readonly unresolvedThreads?: number;
  /** Unresolved review threads that a bot started and no person answered. */
  readonly unansweredBotThreads?: number;
  /** Review threads keyed by GraphQL `PRRT_` node ID (local) or numeric root comment ID (cloud). */
  readonly threadNodes?: Readonly<Record<string, { readonly pr?: number; readonly isResolved?: boolean; readonly reviewBody: string; readonly association?: string }>>;
  /** Make one thread reply or resolve fail: a provider 4xx refusal, or a transport EOF with an unknown outcome. */
  readonly failThread?: { readonly stage: 'reply' | 'resolve'; readonly id: string; readonly outcome: 'rejected' | 'unknown' | 'unconfirmed' };
  readonly changesRequested?: boolean;
  readonly title?: string;
  readonly body?: string;
  /** The rendered body view, served only for the full media type. `body` replaces the raw body in that answer. */
  readonly rendered?: { readonly html: string | null; readonly body?: string };
  readonly closingIssues?: readonly { readonly number: number; readonly repository?: string; readonly manual?: boolean }[];
  readonly closingTimelinePages?: readonly (readonly {
    readonly event: string;
    readonly subject?: { readonly number: number; readonly repository: { readonly full_name: string } };
  }[] | 'unavailable')[];
  readonly largeCheckOutput?: boolean;
  readonly merge?: 'ok' | 'head_conflict' | 'internal_error' | 'merge_refused' | 'kill' | 'truncated';
  /** The PR that `repos/<repo>/pulls/<n>` returns after the mutation; `fail` is a failed read. */
  readonly readback?: 'merged' | 'open' | 'fail';
  /** The merged SHA the PR readback reports; defaults to the merge response SHA. */
  readonly readbackMergeSha?: string;
  /** Per-readback PR answers; the last answer repeats. Defaults to `readback`. */
  readonly readbackSequence?: readonly ('merged' | 'open' | 'fail')[];
  readonly parents?: readonly string[];
  /** Fail one review publish write after any earlier write succeeded. */
  readonly failPost?: 'review' | 'record';
  /** The head SHA that each successive `pr view` reports; the last entry repeats. */
  readonly headSequence?: readonly string[];
  /** Make one review publish POST end with an unknown outcome. */
  readonly unknownPost?: 'claim' | 'review' | 'record';
  /** How the unknown POST ends: a lost response, invalid JSON, an unstable URL, or a transport EOF. */
  readonly unknownPostMode?: 'timeout' | 'invalid_json' | 'bad_url' | 'transport';
  /** A review response with a stable URL but a wrong commit binding or state. */
  readonly reviewBinding?: 'wrong_commit' | 'wrong_state';
}

function unknownPostResponse(scenario: PublicationMergeScenario, review: boolean): FakeGhResponse {
  const mode = scenario.unknownPostMode ?? 'invalid_json';
  if (mode === 'timeout') return { status: null, stdout: '', stderr: '' };
  if (mode === 'bad_url') {
    return ok(review
      ? { id: 1, commit_id: HEAD, state: 'COMMENTED', html_url: 'https://example.invalid/pull/42#pullrequestreview-1' }
      : { id: 1, html_url: 'https://example.invalid/pull/42#issuecomment-1' });
  }
  if (mode === 'transport') return { status: 1, stdout: '', stderr: 'gh: EOF' };
  return { status: 0, stdout: '{"id":' };
}

export function passingScenario(overrides: Partial<PublicationMergeScenario> = {}): PublicationMergeScenario {
  return { policyBase: POLICY_ON, policyHead: POLICY_ON, title: 'Ship the executor', body: 'Closes #7\n\nDetails.',
    closingIssues: overrides.body === undefined ? [{ number: 7 }] : [], ...overrides };
}

/** The markup that GitHub REST returned for a body keyword that closes an issue (PR #4543, 2026-12-27). */
export function closingMarkup(number: number, repository = REPOSITORY): string {
  const url = `https://github.com/${repository}/issues/${number}`;
  return `<span class="issue-keyword tooltipped tooltipped-se" aria-label="This pull request closes issue #${number}.">Closes</span> `
    + `<a class="issue-link js-issue-link" data-error-text="Failed to load title" data-id="7294767215" data-permission-text="Title is private" `
    + `data-url="${url}" data-hovercard-type="issue" data-hovercard-url="/${repository}/issues/${number}/hovercard" href="${url}">#${number}</a>`;
}

export interface FakeGhResponse {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}

const ok = (value: unknown): FakeGhResponse => ({ status: 0, stdout: JSON.stringify(value) });
const notFound = (): FakeGhResponse => ({ status: 1, stdout: JSON.stringify({ message: 'Not Found', status: '404' }), stderr: 'gh: Not Found (HTTP 404)' });

function policyFile(text: string | null): FakeGhResponse {
  if (text === null) return notFound();
  return ok({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from(text).toString('base64') });
}

/** `conclusion` overrides the REST conclusion that `bucket` implies for a completed run. */
export function restCheckPages(checks: readonly { readonly name: string; readonly bucket: string; readonly link?: string; readonly workflow?: string; readonly conclusion?: string }[], headSha: string) {
  const conclusions: Record<string, string> = { pass: 'success', fail: 'failure', skipping: 'skipped', cancel: 'cancelled' };
  return [{ total_count: checks.length, check_runs: checks.map((check, index) => ({
    id: index + 1, completed_at: check.bucket === 'pending' ? null : '2026-11-02T21:30:00Z',
    name: check.name, head_sha: headSha, status: check.bucket === 'pending' ? 'in_progress' : 'completed',
    conclusion: check.conclusion ?? conclusions[check.bucket] ?? null, details_url: check.link ?? null,
    app: check.workflow || check.link?.includes('/actions/runs/') ? { id: 15368, slug: 'github-actions' } : null,
  })) }];
}

export interface FakeGhStateEntry {
  readonly kind: 'comment' | 'review' | 'resolved_thread';
  readonly value: Record<string, unknown>;
}

function readStatefulEntries(statePath?: string): readonly FakeGhStateEntry[] {
  if (statePath === undefined || !existsSync(statePath)) return [];
  return readFileSync(statePath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeGhStateEntry);
}

function appendStatefulEntry(statePath: string | undefined, entry: FakeGhStateEntry): void {
  if (statePath === undefined) return;
  appendFileSync(statePath, `${JSON.stringify(entry)}\n`);
}

function maybeWaitBarrier(barrier: PublicationMergeScenario['postBarrier'], stage: 'claim' | 'review' | 'record'): void {
  if (barrier === undefined || barrier.stage !== stage || existsSync(barrier.arrivedFile)) return;
  writeFileSync(barrier.arrivedFile, `${process.pid}\n`);
  const deadline = Date.now() + 15_000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(barrier.releaseFile) && Date.now() < deadline) {
    Atomics.wait(wait, 0, 0, 10);
  }
}

function graphqlQuery(args: readonly string[]): string {
  return args.find(arg => arg.startsWith('query='))?.slice('query='.length) ?? '';
}

function graphqlVariable(args: readonly string[], name: string): string | undefined {
  return args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** One fake provider answer. Unknown calls fail loudly so a test sees the missing fixture. */
export function fakeGhResponse(
  args: readonly string[],
  scenario: PublicationMergeScenario,
  prReadbackAttempt = -1,
  input = '',
  prViewAttempt = 0,
  statePath?: string,
): FakeGhResponse {
  const root = `repos/${REPOSITORY}`;
  const [command, sub] = args;
  const headSha = scenario.head ?? HEAD;
  const baseSha = scenario.base ?? BASE;
  const mergeSha = scenario.mergeCommit ?? MERGE_COMMIT;
  const squashParent = scenario.squashParent ?? SQUASH_PARENT;
  const liveTip = scenario.liveTip ?? baseSha;
  if (command !== 'api') return { status: 2, stdout: '', stderr: `unexpected fake gh args: ${args.join(' ')}` };
  const timeline = new RegExp(`^${root}/issues/${PR}/timeline\\?per_page=20&page=(\\d+)$`).exec(sub ?? '');
  if (timeline) {
    const page = scenario.closingTimelinePages?.[Number(timeline[1]) - 1] ?? [];
    return page === 'unavailable' ? { status: 1, stdout: '', stderr: 'gh: timeline unavailable (HTTP 503)' } : ok(page);
  }
  if (sub?.includes('/check-runs?')) {
    const defaults = [{ name: 'Required / CI', bucket: scenario.checks ?? 'pass', link: `https://github.com/${REPOSITORY}/actions/runs/123/job/456` }];
    const required = scenario.requiredChecks ?? defaults;
    const checks = [...required, ...(scenario.allChecks ?? []).filter(check => !required.some(entry => entry.name === check.name))];
    const pages = restCheckPages(checks, headSha);
    if (!scenario.largeCheckOutput) return ok(pages);
    const [page] = pages;
    const output = { summary: 'x'.repeat(63_000) };
    const extra = Array.from({ length: 17 }, (_, index) => ({ ...page!.check_runs[0], name: `Extra ${index}`, output }));
    return ok([{ total_count: page!.total_count + extra.length, check_runs: [...page!.check_runs, ...extra] }]);
  }
  if (sub?.includes('/status?')) return ok([{ sha: headSha, total_count: 0, statuses: [] }]);
  if (sub === `${root}/rules/branches/main?per_page=100`) {
    const contexts = scenario.requiredContexts ?? ['Required / CI'];
    const additional = (scenario.requiredChecks ?? []).filter(check => !contexts.includes(check.name));
    return ok([additional.length === 0 ? [] : [{ type: 'required_status_checks', parameters: {
      required_status_checks: additional.map(check => ({ context: check.name })),
    } }]]);
  }
  if (isMergeMutation(args)) {
    // A null status is a request that never completed; the script form dies by SIGKILL like a spawn timeout.
    if (scenario.merge === 'kill') return { status: null, stdout: '', stderr: '' };
    if (scenario.merge === 'truncated') return { status: 0, stdout: '{"sha":' };
    if (scenario.merge === 'head_conflict') {
      return { status: 1, stdout: JSON.stringify({ status: '409', message: 'Head branch was modified. Review and try the merge again.' }), stderr: 'gh: Head branch was modified. (HTTP 409)' };
    }
    if (scenario.merge === 'internal_error') {
      return { status: 1, stdout: JSON.stringify({ status: '500', message: 'Internal Server Error' }), stderr: 'gh: Internal Server Error (HTTP 500)' };
    }
    if (scenario.merge === 'merge_refused') {
      return { status: 1, stdout: JSON.stringify({ status: '405', message: 'Pull Request is not mergeable' }), stderr: 'gh: Pull Request is not mergeable (HTTP 405)' };
    }
    return ok({ merged: true, sha: mergeSha, message: 'Pull Request successfully merged' });
  }
  if (sub === 'graphql') {
    const query = graphqlQuery(args);
    if (query.includes('closingIssuesReferences')) {
      const links = (scenario.closingIssues ?? []).filter(issue => graphqlVariable(args, 'manualOnly') !== 'true' || issue.manual);
      const pageCount = Math.max(1, Math.ceil(links.length / 100));
      return ok(Array.from({ length: pageCount }, (_, index) => ({ data: { repository: {
        nameWithOwner: REPOSITORY, pullRequest: { number: PR, headRefOid: headSha, baseRefOid: baseSha, closingIssuesReferences: {
          pageInfo: { hasNextPage: index < pageCount - 1 },
          nodes: links.slice(index * 100, (index + 1) * 100).map(issue => ({
            number: issue.number, repository: { nameWithOwner: issue.repository ?? REPOSITORY },
          })),
        } },
      } } })));
    }
    const failThread = scenario.failThread;
    if (failThread !== undefined && graphqlVariable(args, 'id') === failThread.id
      && query.includes(failThread.stage === 'reply' ? 'addPullRequestReviewThreadReply' : 'resolveReviewThread')) {
      if (failThread.outcome === 'unconfirmed') {
        return ok(failThread.stage === 'reply'
          ? { data: { addPullRequestReviewThreadReply: null } }
          : { data: { resolveReviewThread: { thread: { isResolved: false } } } });
      }
      return { status: 1, stdout: '', stderr: failThread.outcome === 'rejected' ? 'gh: thread write refused (HTTP 422)' : 'gh: EOF' };
    }
    if (query.includes('addPullRequestReviewThreadReply')) {
      return ok({ data: { addPullRequestReviewThreadReply: { comment: { url: `https://github.com/${REPOSITORY}/pull/${PR}#discussion_r1` } } } });
    }
    if (query.includes('resolveReviewThread')) {
      const id = graphqlVariable(args, 'id');
      if (scenario.stateful && id !== undefined) appendStatefulEntry(statePath, { kind: 'resolved_thread', value: { id } });
      return ok({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    }
    if (query.includes('PullRequestReviewThread')) {
      const threadId = graphqlVariable(args, 'id') ?? '';
      const thread = scenario.threadNodes?.[threadId];
      const resolvedInState = scenario.stateful === true
        && readStatefulEntries(statePath).some(entry => entry.kind === 'resolved_thread' && entry.value.id === threadId);
      return ok({ data: { node: thread === undefined ? null : {
        __typename: 'PullRequestReviewThread',
        isResolved: (thread.isResolved ?? false) || resolvedInState,
        pullRequest: { number: thread.pr ?? PR, repository: { nameWithOwner: REPOSITORY } },
        comments: { nodes: [{ pullRequestReview: { authorAssociation: thread.association ?? 'MEMBER', body: thread.reviewBody } }] },
      } } });
    }
    return ok({ data: { node: { id: REPOSITORY_NODE, pullRequest: {
      number: PR, headRefOid: headSha, baseRefOid: baseSha,
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
        ...Array.from({ length: scenario.unresolvedThreads ?? 0 }, () => ({ isResolved: false, comments: { nodes: [] } })),
        ...Array.from({ length: scenario.unansweredBotThreads ?? 0 }, () => ({
          isResolved: false,
          comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: { __typename: 'Bot' } }] },
        })),
      ] },
    } } } });
  }
  const pull = `${root}/pulls/${PR}`;
  const numericThreadNodes = Object.entries(scenario.threadNodes ?? {})
    .filter(([id, thread]) => /^[1-9][0-9]*$/u.test(id) && (thread.pr === undefined || thread.pr === PR));
  const reviewComments = [
    ...numericThreadNodes.map(([id]) => ({ id: Number(id), pull_request_review_id: Number(id) + 10000, user: { type: 'User' } })),
    ...Array.from({ length: (scenario.unresolvedThreads ?? 0) + (scenario.unansweredBotThreads ?? 0) }, (_, index) => ({
      id: 1000 + index, user: { type: index < (scenario.unresolvedThreads ?? 0) ? 'User' : 'Bot' },
    })),
  ];
  if (sub === `${pull}/comments?per_page=100`) return ok([reviewComments]);
  if (sub === `${pull}/ccr/review_threads`) {
    const resolved = readStatefulEntries(statePath).filter(entry => entry.kind === 'resolved_thread').map(entry => entry.value.id);
    return ok(reviewComments.map(comment => ({ comment_ids: [comment.id], resolved: resolved.includes(String(comment.id))
      || scenario.threadNodes?.[String(comment.id)]?.isResolved === true })));
  }
  const threadWrite = sub?.match(/\/(\d+)\/(replies|resolve)$/u);
  if (sub?.startsWith(pull) && threadWrite) {
    const id = threadWrite[1]!;
    const stage = threadWrite[2] === 'replies' ? 'reply' : 'resolve';
    const fail = scenario.failThread;
    if (fail?.id === id && fail.stage === stage) {
      if (fail.outcome === 'unconfirmed') return ok({});
      return { status: 1, stdout: '', stderr: fail.outcome === 'rejected' ? 'gh: thread write refused (HTTP 422)' : 'gh: EOF' };
    }
    if (stage === 'reply') return ok({ in_reply_to_id: Number(id), html_url: `https://github.com/${REPOSITORY}/pull/${PR}#discussion_r9` });
    appendStatefulEntry(statePath, { kind: 'resolved_thread', value: { id } });
    return ok({ resolved: true });
  }
  if (sub?.startsWith(`${root}/issues/${PR}/comments?`)) {
    const seeded = (scenario.existingComments ?? []).map((comment) => ({ author_association: 'MEMBER', ...comment }));
    const persisted = scenario.stateful
      ? readStatefulEntries(statePath).filter((entry) => entry.kind === 'comment').map((entry) => entry.value)
      : [];
    return ok([...seeded, ...persisted]);
  }
  if (sub === `${root}/issues/${PR}/comments`) {
    const payload = input ? JSON.parse(input) as { body?: unknown } : {};
    const body = typeof payload.body === 'string' ? payload.body : '';
    const stage: 'claim' | 'record' | null = body.startsWith('repo-harness acceptance claim')
      ? 'claim'
      : body.startsWith('repo-harness acceptance record') ? 'record' : null;
    if (stage !== null) maybeWaitBarrier(scenario.postBarrier, stage);
    if (scenario.failPost === 'record' && stage === 'record') {
      return { status: 1, stdout: '', stderr: 'gh: acceptance record write failed (HTTP 422)' };
    }
    const id = numericId(body);
    const created = { id, body, author_association: 'MEMBER', html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}` };
    if ((scenario.unknownPost === 'claim' && stage === 'claim') || (scenario.unknownPost === 'record' && stage === 'record')) {
      if (scenario.stateful && scenario.unknownPostPersisted) appendStatefulEntry(statePath, { kind: 'comment', value: created });
      return unknownPostResponse(scenario, false);
    }
    if (scenario.stateful) appendStatefulEntry(statePath, { kind: 'comment', value: created });
    return ok({ id, html_url: created.html_url });
  }
  if (sub?.startsWith(`${root}/pulls/${PR}/reviews?`)) {
    const seeded = (scenario.existingReviews ?? []).map((review) => ({
      commit_id: headSha,
      state: 'COMMENTED',
      author_association: 'MEMBER',
      ...review,
    }));
    const persisted = scenario.stateful
      ? readStatefulEntries(statePath).filter((entry) => entry.kind === 'review').map((entry) => entry.value)
      : [];
    const threadReviews = numericThreadNodes.map(([id, thread]) => ({
      id: Number(id) + 10000, body: thread.reviewBody, author_association: thread.association ?? 'MEMBER', state: 'COMMENTED',
    }));
    const reviews = [...seeded, ...persisted, ...threadReviews];
    if (scenario.changesRequested) return ok([[...reviews, { id: 999, user: { id: 42 }, state: 'CHANGES_REQUESTED' }]]);
    return ok(args.includes('--slurp') ? [reviews] : reviews);
  }
  if (sub === `${root}/pulls/${PR}/reviews`) {
    maybeWaitBarrier(scenario.postBarrier, 'review');
    if (scenario.failPost === 'review') return { status: 1, stdout: '', stderr: 'gh: review write failed (HTTP 422)' };
    const payload = input ? JSON.parse(input) as { commit_id?: unknown; body?: unknown } : {};
    const id = numericId(input);
    const created = {
      id,
      commit_id: scenario.reviewBinding === 'wrong_commit' ? 'f'.repeat(40) : payload.commit_id,
      state: scenario.reviewBinding === 'wrong_state' ? 'APPROVED' : 'COMMENTED',
      body: typeof payload.body === 'string' ? payload.body : '',
      author_association: 'MEMBER',
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-${id}`,
    };
    if (scenario.unknownPost === 'review') {
      if (scenario.stateful && scenario.unknownPostPersisted) appendStatefulEntry(statePath, { kind: 'review', value: created });
      return unknownPostResponse(scenario, true);
    }
    if (scenario.stateful) appendStatefulEntry(statePath, { kind: 'review', value: created });
    return ok({ id, commit_id: created.commit_id, state: created.state, html_url: created.html_url });
  }
  if (sub === root) {
    return ok({ id: Number(REPOSITORY_ID), node_id: REPOSITORY_NODE, full_name: REPOSITORY, default_branch: 'main' });
  }
  if (sub === `${root}/actions/runs/123`) {
    return ok({ id: 123, run_attempt: 1, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: headSha, status: 'completed', conclusion: 'success',
      pull_requests: [{ number: PR, head: { sha: headSha }, base: { sha: baseSha } }], ...scenario.requiredRun });
  }
  if (sub?.startsWith(`${root}/pulls/${PR}/files?`)) {
    return ok((scenario.changedFiles ?? []).map((file) => ({ filename: file.filename,
      ...(file.previous_filename === undefined ? {} : { previous_filename: file.previous_filename }),
      ...(file.patch === undefined ? {} : { patch: file.patch }) })));
  }
  if (sub?.startsWith(`${root}/contents/.github/workflows/ci-report.yml`)) return notFound();
  const policyRef = sub?.startsWith(`${root}/contents/.ai/harness/policy.json?ref=`) ? sub.slice(sub.indexOf('?ref=') + 5) : undefined;
  if (policyRef !== undefined && scenario.policyAt && policyRef in scenario.policyAt) return policyFile(scenario.policyAt[policyRef]!);
  if (sub === `${root}/contents/.ai/harness/policy.json?ref=${baseSha}`) return policyFile(scenario.policyBase);
  if (sub === `${root}/contents/.ai/harness/policy.json?ref=${headSha}`) return policyFile(scenario.policyHead);
  // The squash parent keeps the base policy unless `policyAt` names it.
  if (sub === `${root}/contents/.ai/harness/policy.json?ref=${squashParent}`) return policyFile(scenario.policyBase);
  if (sub === `${root}/branches/main`) return ok({ name: 'main', protected: scenario.protection !== null, commit: { sha: liveTip } });
  if (sub === `${root}/compare/${liveTip}...${headSha}` && args[args.indexOf('--jq') + 1] === '{status, behind_by}') {
    return ok(scenario.headBehindTip ? { status: 'diverged', behind_by: 1 } : { status: 'ahead', behind_by: 0 });
  }
  if (sub === `${root}/branches/main/protection`) {
    const protection = scenario.protection === undefined ? { strict: true, enforce_admins: true } : scenario.protection;
    if (protection === null) return { status: 1, stdout: JSON.stringify({ message: 'Branch not protected', status: '404' }) };
    return ok({ required_status_checks: { strict: protection.strict, contexts: scenario.requiredContexts ?? ['Required / CI'] }, enforce_admins: { enabled: protection.enforce_admins } });
  }
  if (sub === `${root}/pulls/${PR}` || sub === `repos/{owner}/{repo}/pulls/${PR}`) {
    const full = args.includes('Accept: application/vnd.github.full+json') ? scenario.rendered : undefined;
    const sequence = scenario.headSequence;
    const head = sequence?.length ? sequence[Math.min(prViewAttempt, sequence.length - 1)]! : headSha;
    const repository = { id: Number(REPOSITORY_ID), node_id: REPOSITORY_NODE, full_name: REPOSITORY, default_branch: 'main' };
    const pr = { number: PR, id: PR_NODE, title: scenario.title ?? '', body: scenario.body ?? '',
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}`, draft: false, state: 'open', merged: false, mergeable: true,
      auto_merge: scenario.autoMerge ? { enabled_at: '2026-10-30T00:00:00Z' } : null,
      changed_files: scenario.changedFiles?.length ?? 0,
      head: { sha: head, ref: 'feat/executor', repo: scenario.isCrossRepository ? { id: 1 } : repository },
      base: { sha: baseSha, ref: scenario.baseRef ?? 'main', repo: repository },
      ...(full === undefined ? {} : { body: full.body ?? scenario.body ?? '', body_html: full.html }),
    };
    if (prReadbackAttempt < 0) return ok(pr);
    const readback = scenario.readbackSequence;
    const state = readback === undefined ? scenario.readback : readback[Math.min(prReadbackAttempt, readback.length - 1)];
    if (state === 'fail') return { status: 1, stdout: '', stderr: 'gh: connection reset' };
    if (state === 'open') return ok({ ...pr, merge_commit_sha: null });
    return ok({ ...pr, state: 'closed', merged: true, merge_commit_sha: scenario.readbackMergeSha ?? mergeSha });
  }
  if (sub === `${root}/compare/${baseSha}...${squashParent}` && args[args.indexOf('--jq') + 1] === '{status, behind_by}') {
    const status = scenario.squashParentStatus ?? 'ahead';
    return ok({ status, behind_by: status === 'ahead' ? 0 : 1 });
  }
  if (sub === `${root}/git/commits/${mergeSha}`) {
    return ok({ sha: mergeSha, parents: (scenario.parents ?? [BASE]).map((sha) => ({ sha })) });
  }
  return { status: 2, stdout: '', stderr: `unexpected fake gh args: ${args.join(' ')}` };
}

function numericId(value: string): number {
  return parseInt(createHash('sha256').update(value).digest('hex').slice(0, 8), 16);
}

export function isMergeMutation(args: readonly string[]): boolean {
  return args[0] === 'api' && args[1] === `repos/${REPOSITORY}/pulls/${PR}/merge`;
}

export interface InstalledFakeGh {
  readonly bin: string;
  calls(): string[][];
  /** Every call with the stdin body that a POST command received. */
  inputs(): { readonly args: string[]; readonly input: string }[];
  setScenario(scenario: PublicationMergeScenario): void;
}

/** Write an executable fake gh into `dir`. Every call appends its argv to a log. */
export function installFakeGh(dir: string, scenario: PublicationMergeScenario): InstalledFakeGh {
  const scenarioPath = join(dir, 'fake-gh-scenario.json');
  const logPath = join(dir, 'fake-gh-calls.jsonl');
  const inputLogPath = join(dir, 'fake-gh-inputs.jsonl');
  const readbackCountPath = join(dir, 'fake-gh-readbacks');
  const prViewCountPath = join(dir, 'fake-gh-pr-views');
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  writeFileSync(logPath, '');
  writeFileSync(inputLogPath, '');
  writeFileSync(readbackCountPath, '0');
  writeFileSync(prViewCountPath, '0');
  const windows = process.platform === 'win32';
  let bin: string;
  if (windows) {
    // A compiled PE needs no shebang. The executable reads the fixture paths
    // from the environment, so production and the control spawn one path.
    process.env.FAKE_GH_SCENARIO = scenarioPath;
    process.env.FAKE_GH_LOG = logPath;
    process.env.FAKE_GH_INPUT_LOG = inputLogPath;
    process.env.FAKE_GH_READBACKS = readbackCountPath;
    process.env.FAKE_GH_PR_VIEWS = prViewCountPath;
    bin = compileNativeTestExecutable(dir, 'fake-gh', import.meta.path);
  } else {
    bin = join(dir, 'fake-gh');
    writeFileSync(bin, `#!/bin/sh\nFAKE_GH_SCENARIO=${quote(scenarioPath)} FAKE_GH_LOG=${quote(logPath)} FAKE_GH_INPUT_LOG=${quote(inputLogPath)} FAKE_GH_READBACKS=${quote(readbackCountPath)} FAKE_GH_PR_VIEWS=${quote(prViewCountPath)} exec ${quote(process.execPath)} ${quote(import.meta.path)} "$@"\n`);
    chmodSync(bin, 0o755);
  }
  const control = spawnSync(bin, ['--version'], { cwd: dir, encoding: 'utf-8', env: { ...process.env }, timeout: 30_000 });
  if (control.error || control.status === null) throw new Error('fake gh control failed to run: ' + (control.error?.message ?? 'no status'));
  if (!readFileSync(logPath, 'utf-8').includes('--version')) throw new Error('fake gh control did not record its argv');
  writeFileSync(logPath, '');
  writeFileSync(inputLogPath, '');
  return {
    bin,
    calls: () => readFileSync(logPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]),
    inputs: () => readFileSync(inputLogPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; input: string }),
    setScenario: (next) => writeFileSync(scenarioPath, JSON.stringify(next)),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  appendFileSync(process.env.FAKE_GH_LOG!, `${JSON.stringify(args)}\n`);
  const input = args.includes('--input') ? readFileSync(0, 'utf-8') : '';
  appendFileSync(process.env.FAKE_GH_INPUT_LOG!, `${JSON.stringify({ args, input })}\n`);
  let readbackAttempt = -1;
  let prViewAttempt = 0;
  if (args[0] === 'api' && /\/pulls\/\d+$/u.test(args[1] ?? '')) {
    const calls = readFileSync(process.env.FAKE_GH_LOG!, 'utf-8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    const afterMutation = calls.some(isMergeMutation);
    const countPath = afterMutation ? process.env.FAKE_GH_READBACKS! : process.env.FAKE_GH_PR_VIEWS!;
    const count = Number(readFileSync(countPath, 'utf-8')) || 0;
    writeFileSync(countPath, String(count + 1));
    if (afterMutation) readbackAttempt = count;
    else prViewAttempt = count;
  }
  const scenarioPath = process.env.FAKE_GH_SCENARIO!;
  const statePath = scenarioPath.replace(/fake-gh-scenario\.json$/u, 'fake-gh-state.jsonl');
  const response = fakeGhResponse(args, JSON.parse(readFileSync(scenarioPath, 'utf-8')) as PublicationMergeScenario, readbackAttempt, input, prViewAttempt, statePath);
  if (response.status === null) process.kill(process.pid, 'SIGKILL');
  if (response.stdout) process.stdout.write(response.stdout);
  if (response.stderr) process.stderr.write(response.stderr);
  process.exitCode = response.status ?? 1;
}
