import { expect, mock, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { A12_NO_PR_MS } from '../src/core/board/attention-constants';
import { DispatchError, SeatTiersMissingError, bundleRouteClass, nextDispatchUnit, planDispatch, type DispatchPlanV1 } from '../src/core/board/seats-dispatch/dispatch';
import {
  DISPATCH_INPUT_VERSION_MARKER,
  DISPATCH_TIME_CEILING_MINUTES,
  dispatchExecutionModeLine,
  dispatchInputRelativePath,
  extractAdrAppliesTo,
  extractIssueVerificationCommands,
  isHarnessOwnedDispatchInput,
  matchModuleAdrPaths,
  renderDispatchInputDocument,
  withDispatchInputOwnershipMarker,
} from '../src/core/board/seats-dispatch/dispatch-input';
import { renderInstruction } from '../src/core/operator/pm-dispatch';
import { redactReviewInputText } from '../src/core/security/review-input-redaction';
import { decodeIssueComments } from '../src/core/board/source';
import { HC_MIN_VERSION } from '../src/core/terminal/herdr-pin';
import { ISSUE_FLOW_LIVE_WORKER_LIMIT, ISSUE_FLOW_WORKER_LIMIT } from '../src/core/board/seats-dispatch/desk';
import { BoardCollectError } from '../src/effects/board/collect-gh';
import { WORKER_AUTHORITY, executeDispatch, readNextDispatch, runDispatch, type DispatchPorts } from '../src/effects/board/seats-dispatch/dispatch';
import { claudeRepositoryRefusal } from '../src/effects/board/claude-repository-trust';
import { withoutRepositorySelectingGitEnv } from '../src/effects/git/runner';
import { seatLaunch } from '../src/cli/commands/seats';
import { buildSeatLaunch } from '../src/core/board/seats-dispatch/seat-launch';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor } from '../src/effects/repo-registry';
import { withSeatLine } from '../src/core/board/seats-dispatch/seat-line';
import { seatLoginShell, type HerdrAppTab, type HerdrSeatPlacement } from '../src/effects/terminal/herdr-app';
import { HerdrCoreError, type HcTerminal } from '../src/effects/terminal/herdr-core';
import { RH_LABEL } from '../src/effects/terminal/herdr-labels';
import { classifyQuotaReading, decodeClaudeQuotaCapture } from '../src/core/board/seats-dispatch/quota';
import { issueClaim } from '../src/core/board/protocol-comments';
import { seatAccountQuotas, type SeatAccountQuotas } from '../src/core/board/seats-dispatch/seat-routing';
import { emptySeatPoolProbe, seatModelBlock, type SeatPoolProbe } from '../src/core/board/seats-dispatch/seat-pool';
import { DEFAULT_SEATS_CONFIG, getSeatConfig, newWorkerSeat } from '../src/core/board/seats-settings';
import type { BoardCommentV1, BoardParentReadV1, BoardSubIssueReadV1 } from '../src/core/board/source';
import parentFixture from './fixtures/board/parent-1474.graphql.json';
import { agyCatalogScript } from './helpers/agy-cli-fixture';
import { boardGraphqlFixture, boardRestFixture, profileEnv } from './helpers/board-rest-fixture';
import { removeLaunchHomes } from './helpers/mailbox-service-fixture';
import { initGitRepo, run, tmpWorkspace, withTempRepo } from './helpers/repo-fixture';
import { FIXED_SEATS, routeList, workerSeats } from './helpers/seat-config-fixture';

const NORMAL: SeatAccountQuotas = {
  claude: { state: 'normal', remaining: 80, mode: 'normal' },
  chatgpt: { state: 'normal', remaining: 30, mode: 'normal', credits: 'off' },
  agy_gemini: { state: 'unknown', remaining: null },
  agy_other: { state: 'unknown', remaining: null },
  google_ai_ultra: { state: 'unknown', remaining: null },
  gemini_app: { state: 'unknown', remaining: null },
};
const comment = (body: string, created_at = '2026-11-09T10:00:00Z'): BoardCommentV1 =>
  ({ url: `https://example.test/${created_at}`, created_at, author_association: 'OWNER', body });
const coordinator = comment('repo-harness issue claim\nStatus: active\nRole: coordinator', '2026-11-09T09:00:00Z');
type Order = readonly (number | readonly number[])[];
const ORDER: Order = [1, 2, 3, 4, 5, 6, 7, 8];
const planBody = (limit: number, order: Order = ORDER) => `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
  protocol: 3, kind: 'repo-harness.plan', merge_order: order, holds: [{ issue: 2, reason: 'owner first' }],
  seat_limits: { worker: limit },
})}\n\`\`\``;

function issue(number: number, extra: Partial<BoardSubIssueReadV1> = {}): BoardSubIssueReadV1 {
  return {
    number, title: `issue ${number}`, url: '', state: 'open', labels: ['route:deep'], milestone: null,
    comments: { truncated: false, comments: [] }, blocked_by: [], pull_request_candidates: [], ...extra,
  };
}
const withComments = (...comments: BoardCommentV1[]) => ({ comments: { truncated: false, comments } });

function read(subIssues: BoardSubIssueReadV1[], limit = 4, order: Order = ORDER): BoardParentReadV1 {
  return {
    repository: { database_id: 1, name_with_owner: 'o/r', default_branch: 'main' },
    parent: { number: 100, title: 'parent', url: '', state: 'open', labels: [], milestone: null, comments: { truncated: false, comments: [coordinator, comment(planBody(limit, order))] } },
    sub_issues: subIssues, repair_candidates: [],
  };
}
const reasons = (plan: ReturnType<typeof planDispatch>) => plan.decisions.map(d => d.action === 'skip' ? `${d.issue}:${d.reason}` : `${d.issue}:dispatch`);
const dispatchGh = (fixture: Record<string, unknown>) => (args: readonly string[]) =>
  boardGraphqlFixture(args, [fixture]) ?? boardRestFixture(args, [fixture]) ?? { status: 2, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };

function routeDispatchGh(labels: readonly string[], plan: string) {
  const issuePath = 'repos/o/r/issues';
  const api = `https://api.github.com/${issuePath}`;
  const record = (number: number, title: string, labels: readonly string[], comments: number, children: number) => ({
    number, title, html_url: `https://github.com/o/r/issues/${number}`, state: 'open',
    labels: labels.map(name => ({ name })), milestone: null, body: null, repository_url: 'https://api.github.com/repos/o/r',
    comments, issue_dependencies_summary: { total_blocked_by: 0 }, sub_issues_summary: { total: children, completed: 0 },
  });
  const children = labels.map((label, index) => ({
    ...record(index + 1, `issue ${index + 1}`, [label], 0, 0), parent_issue_url: `${api}/100`,
  }));
  const graphqlParent = {
    data: {
      repository: {
        databaseId: 1, nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' },
        issue: {
          number: 100, title: 'parent', url: 'https://github.com/o/r/issues/100', state: 'OPEN',
          labels: { pageInfo: { hasNextPage: false }, nodes: [] }, milestone: null,
          comments: {
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [coordinator, comment(plan)].map(entry => ({
              url: entry.url, createdAt: entry.created_at, authorAssociation: entry.author_association, body: entry.body,
            })),
          },
          subIssues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: labels.map((label, index) => ({
              number: index + 1, title: `issue ${index + 1}`, url: `https://github.com/o/r/issues/${index + 1}`, state: 'OPEN', body: '',
              repository: { nameWithOwner: 'o/r' },
              labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: label }] }, milestone: null,
              comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
              blockedBy: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
            })),
          },
        },
      },
      repairs: { issueCount: 0, nodes: [] },
    },
  };
  const repository = { id: 1, full_name: 'o/r', default_branch: 'main' };
  const parentCommentRows = [coordinator, comment(plan)].map(({ url, ...entry }) => ({ ...entry, html_url: url }));
  const responses = new Map<string, unknown>([
    ['repos/o/r', repository],
    ['repos/{owner}/{repo}', repository],
    [`${issuePath}/100`, record(100, 'parent', [], 2, labels.length)],
    [`${issuePath}/100/sub_issues?per_page=50`, [children]],
    [`${issuePath}/100/comments?per_page=20&page=1`, parentCommentRows],
    [`${issuePath}/100/comments?per_page=100&page=1`, parentCommentRows.map(entry => ({ html_url: entry.html_url, performed_via_github_app: null }))],
    ...children.map(child => [`${issuePath}/${child.number}/timeline?per_page=20&page=1`, []] as const),
  ]);
  return (args: readonly string[]) => {
    const gql = boardGraphqlFixture(args, [graphqlParent]);
    if (gql !== undefined) return gql;
    const endpoint = args[3] ?? '';
    const value = endpoint.startsWith('search/issues?q=')
      ? { total_count: 0, incomplete_results: false, items: [] }
      : responses.get(endpoint);
    return value === undefined ? { status: 2, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` }
      : { status: 0, stdout: JSON.stringify(value) };
  };
}

test('a ready issue dispatches to its route seat; every other state is skipped with its reason', () => {
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([
      issue(1),
      issue(2),
      issue(3, { blocked_by: [{ number: 9, state: 'open' }] }),
      issue(4, withComments(comment('repo-harness issue claim\nStatus: active'))),
      issue(5, { labels: [] }),
      issue(6, { state: 'closed' }),
      // A released claim frees the issue; a closed blocker no longer blocks.
      issue(7, { blocked_by: [{ number: 9, state: 'closed' }], ...withComments(
        comment('repo-harness issue claim\nStatus: active', '2026-11-09T10:00:00Z'),
        comment('repo-harness issue claim status\nClaim: https://example.test/2026-11-09T10:00:00Z\nStatus: released', '2026-11-09T11:00:00Z')) }),
    ]),
  });
  expect(reasons(plan)).toEqual(['1:dispatch', '2:held', '3:blocked', '4:claimed', '5:kind_label_invalid', '6:closed', '7:dispatch', '8:not_sub_issue']);
  expect(plan.decisions[0]).toMatchObject({ seat: 'worker-opus-high', route_class: 'deep' });
});

test('a Claude Cloud claim blocks dispatch of its issue without holding a local seat or a bundle', () => {
  const cloud = {
    ...comment('repo-harness issue claim\nSeat: cloud\nStatus: active\nRole: coordinator\nIssues: #1, #3'),
    performed_via_github_app: { slug: 'claude' },
  };
  const thread = withComments(cloud);
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([issue(1, thread), issue(3)], 4, [1, 3]),
  });
  expect(reasons(plan)).toEqual(['1:claimed', '3:dispatch']);
  expect(issueClaim(thread.comments, 1).status).toBe('none');
});

test.each([
  ['cloud claim with no cloud seat', { performed_via_github_app: { slug: 'claude' }, body: 'repo-harness issue claim\nRole: writer' }],
  ['cloud claim from a non-seat account', { performed_via_github_app: { slug: 'claude' }, author_association: 'NONE' }],
] as const)('%s leaves the issue open for dispatch', (_name, fields) => {
  const thread = withComments({ ...comment('repo-harness issue claim\nSeat: cloud'), ...fields });
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([issue(1, thread)], 4, [1]) });
  expect(reasons(plan)).toEqual(['1:dispatch']);
});

test('a local claim status can close a cloud claim', () => {
  const cloud = { ...comment('repo-harness issue claim\nSeat: cloud'), performed_via_github_app: { slug: 'claude' } };
  const release = comment(`repo-harness issue claim status\nClaim: ${cloud.url}\nStatus: released`, '2026-11-09T11:00:00Z');
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([issue(1, withComments(cloud, release))], 4, [1]) });
  expect(reasons(plan)).toEqual(['1:dispatch']);
});

test('a cloud claim status cannot close a local claim', () => {
  const claim = comment('repo-harness issue claim\nStatus: active\nRole: writer');
  const release = {
    ...comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, '2026-11-09T11:00:00Z'),
    performed_via_github_app: { slug: 'claude' },
  };
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([issue(1, withComments(claim, release))], 4, [1]) });
  expect(reasons(plan)).toEqual(['1:claimed']);
});

test('a REST cloud claim status closes only the cloud claim URL it names', () => {
  const comments = (number: number) => {
    const url = `https://github.com/o/r/issues/${number}#issuecomment-${number}`;
    return decodeIssueComments([
      { html_url: url, created_at: '2026-11-09T10:00:00Z', author_association: 'MEMBER',
        body: 'repo-harness issue claim\nSeat: cloud', performed_via_github_app: { slug: 'claude' } },
      { html_url: `${url}0`, created_at: '2026-11-09T11:00:00Z', author_association: 'MEMBER',
        body: `repo-harness issue claim status\nClaim: ${number === 1 ? url : `${url}9`}\nStatus: done`, performed_via_github_app: { slug: 'claude' } },
    ], 'cloud issue thread');
  };
  const parent = read([issue(1, withComments(...comments(1))), issue(3, withComments(...comments(3)))], 4, [1, 3]);
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent });
  expect(reasons(plan)).toEqual(['1:dispatch', '3:claimed']);
  expect(issueClaim(parent.sub_issues[1]!.comments, 3).status).toBe('none');
});

test('a typed park skips its unit and dispatch continues to the next ready unit', () => {
  const park = comment('repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve production deployment.');
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([issue(1, withComments(park)), issue(3)], 4, [1, 3]),
  });
  expect(plan.decisions[0]).toEqual({ issue: 1, action: 'skip', reason: 'parked', detail: '[deployment_request] Approve production deployment.' });
  expect(plan.units).toEqual([[3]]);
});

test('dispatch reads the full REST issue thread when a park and a claim release are on different pages', async () => {
  const { repository, repairs } = parentFixture.data;
  const parent = repository.issue;
  const [candidate] = parent.subIssues.nodes;
  const number = candidate!.number;
  const park = comment('repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve production deployment.');
  const claim = comment('repo-harness issue claim\nStatus: active', '2026-11-09T11:00:00Z');
  const release = comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, '2026-11-09T12:00:00Z');
  const graphComment = ({ url, created_at, author_association, body }: BoardCommentV1) =>
    ({ url, createdAt: created_at, authorAssociation: author_association, body });
  const progress = Array.from({ length: 18 }, (_, index) =>
    comment('Progress update', new Date(Date.parse(park.created_at) + (index + 1) * 1_000).toISOString()));
  const subIssue = {
    ...candidate,
    labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: 'route:deep' }] },
    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
    comments: { nodes: [park, ...progress, claim, release].map(graphComment) },
  };
  const parentNode = {
    ...parent,
    comments: { ...parent.comments, nodes: [coordinator, comment(planBody(4, [number]))].map(graphComment) },
    subIssues: { ...parent.subIssues, nodes: [subIssue] },
  };
  const graph = { data: { repairs, repository: { ...repository, issue: parentNode } } };
  const gh = dispatchGh(graph);
  const commentPages: string[] = [];
  const home = mkdtempSync(join(tmpdir(), 'dispatch-park-thread-'));
  try {
    const env: NodeJS.ProcessEnv = { ...profileEnv(home, 'cloud'), PATH: home };
    mkdirSync(join(env.HOME!, '.repo-harness'), { recursive: true });
    writeFileSync(join(env.HOME!, '.repo-harness', 'config.json'), JSON.stringify({ seats: FIXED_SEATS }));
    const { plan } = await runDispatch({
      repo_root: home, repository: repository.nameWithOwner, parent: parent.number,
      host: { seatTerminals: () => ({ status: 'observed', terminals: [] }) } as unknown as Parameters<typeof runDispatch>[0]['host'],
      launch: async () => { throw new Error('dry run tried to launch a seat'); },
      dry_run: true, bundle: null, env,
      gh_runner: args => {
        const endpoint = args.find(arg => arg.startsWith(`repos/${repository.nameWithOwner}/issues/${number}/comments?`));
        if (endpoint !== undefined) commentPages.push(endpoint);
        return gh(args);
      },
    });
    expect(plan.decisions[0]).toMatchObject({ issue: number, action: 'skip', reason: 'parked' });
    expect(commentPages).toEqual([1, 2].map(page =>
      `repos/${repository.nameWithOwner}/issues/${number}/comments?per_page=20&page=${page}`));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('dispatch skips an exhausted Claude account from a stale capture until reset', () => {
  const now = Date.parse('2026-11-09T12:00:00Z');
  const reset = now + 2 * 3_600_000;
  const reading = decodeClaudeQuotaCapture({ observed_at: new Date(now - 31 * 60_000).toISOString(), rate_limits: {
    five_hour: { used_percentage: 100, resets_at: reset / 1000 },
    seven_day: { used_percentage: 40, resets_at: (now + 24 * 3_600_000) / 1000 },
  } });
  const seats = FIXED_SEATS;
  const parent = read([issue(1, { labels: ['route:frontend'] })]);
  const route = (at: number) => planDispatch({ seats, parent, terminals: [],
    quota: seatAccountQuotas([classifyQuotaReading(reading, at)], seats.routing),
  }).decisions[0];
  expect(route(now)).toMatchObject({ action: 'dispatch', seat: 'worker-neon-high' });
  expect(route(reset)).toMatchObject({ action: 'dispatch', seat: 'worker-opus-high' });
});

test('early start dispatches an explicitly selected blocked bundle and records the override on each claim', async () => {
  const labels = ['route:deep', 'tier:medium'];
  const parent = read([issue(1, { labels }), issue(3, { labels, blocked_by: [{ number: 9, state: 'open' }] }), issue(9)], 4, [[3, 1]]);
  const input = { seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent };
  expect(reasons(planDispatch({ ...input, bundle: [1, 3] }))).toEqual(['3:blocked', '1:blocked']);
  expect(reasons(planDispatch({ ...input, earlyStart: true }))).toEqual(['3:blocked', '1:blocked']);
  const plan = planDispatch({ ...input, bundle: [1, 3], earlyStart: true });
  const claims: string[] = [];
  const dispatch = ports({ comment: (number, body) => { claims.push(body); return `claim-${number}`; } });
  expect((await executeDispatch(plan, context, dispatch.base)).map(entry => entry.issue)).toEqual([3, 1]);
  for (const claim of claims) expect(claim).toMatch(/^Dispatch reading: .+\(early start\)$/m);
});

test('early start skips an entire bundle when an open blocker is parked', () => {
  const labels = ['route:deep', 'tier:medium'];
  const park = comment('repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve production deployment.');
  const parent = read([
    issue(1, withComments(park)),
    issue(3, { labels, blocked_by: [{ number: 1, state: 'open' }] }),
    issue(4, { labels }),
  ], 4, [1, [3, 4]]);
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent, bundle: [3, 4], earlyStart: true });
  expect(reasons(plan)).toEqual(['3:blocked', '4:blocked']);
  expect(plan.decisions[0]).toMatchObject({ detail: 'blocked by parked issue #1' });
});

test('the CLI refuses early start without --issues', () => {
  withTempRepo('dispatch-early-start-', cwd => {
    const cli = join(import.meta.dir, '../src/cli/index.ts');
    const result = run(process.execPath, [cli, 'board', 'dispatch', '--parent', '100', '--early-start'], cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--early-start requires --issues');
  });
});

test('dispatch skips a signed-out worker and uses the next available seat in that route', () => {
  const seats = {
    ...FIXED_SEATS,
    workers: { ...FIXED_SEATS.workers, ...workerSeats({ runtime: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }) },
    routing: { ...FIXED_SEATS.routing, deep: routeList('worker-opus-high', 'worker-neon-xhigh', 'worker-codex-custom-e721d8fa-medium') },
  };
  const probes: SeatPoolProbe[] = [
    { ...emptySeatPoolProbe('claude', 'available'), sign_in: 'logged_out' },
    { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] },
  ];
  const plan = planDispatch({ seats, quota: NORMAL, terminals: [], parent: read([issue(1), issue(3, { labels: ['route:frontend'] })]),
    modelBlock: (id, seat) => seatModelBlock(id, seat, seats, probes) });
  expect(plan.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-codex-custom-e721d8fa-medium',
    route_line: expect.stringContaining('skipped worker-opus-high: claude: Runtime signed out. See seats.workers.worker-opus-high.model.') });
  expect(plan.decisions.find(decision => decision.issue === 3)).toMatchObject({ action: 'skip', reason: 'no_route',
    detail: expect.stringContaining('claude: Runtime signed out. See seats.workers.worker-opus-high.model.') });
});

test('dispatch skips a recommended worker model that the native catalog disables', () => {
  const seats = { ...FIXED_SEATS, routing: { ...FIXED_SEATS.routing, fast: routeList('worker-astra-medium') } };
  const probe: SeatPoolProbe = { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.3-astra', disabled: true }] };
  const plan = planDispatch({ seats, quota: NORMAL, terminals: [], parent: read([issue(1, { labels: ['route:fast'] })]),
    modelBlock: (id, seat) => seatModelBlock(id, seat, seats, [probe]) });
  expect(plan.decisions[0]).toMatchObject({ action: 'skip', reason: 'no_route',
    detail: expect.stringContaining('codex: Model disabled by the runtime. See seats.workers.worker-astra-medium.model.') });
});

test('the worker limit counts live seats of the parent and stops further dispatch', () => {
  const live = (issueNumber: string) => ({ state: 'live' as const, labels: { seat: 'worker-astra-medium', issue: issueNumber, parent: '100' } });
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [live('50'), live('51'), { state: 'finished', labels: { seat: 'worker-astra-medium', issue: '52', parent: '100' } }],
    parent: read([issue(1), issue(3), issue(4)], 3),
  });
  expect(plan.live_workers).toBe(2);
  expect(reasons(plan).slice(0, 4)).toEqual(['1:dispatch', '2:not_sub_issue', '3:over_limit', '4:over_limit']);
});

test('planDispatch counts busy workers against seat_limits.worker and all live workers against ISSUE_FLOW_LIVE_WORKER_LIMIT (#3761, #3831)', () => {
  const worker = (issueNumber: string, status?: string | null, parent = '100') =>
    ({ state: 'live' as const, ...(status === undefined ? {} : { status }), labels: { seat: 'worker-astra-medium', issue: issueNumber, parent } });

  // Plan limit 3 with three done/idle live workers: ready units start (and live_workers keeps all 3).
  const idleWaiting = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: [
      worker('50', 'done'),
      worker('51', 'idle'),
      worker('52', 'done'),
      // Review seats and other-parent workers count toward neither busy nor live.
      { state: 'live', status: 'working', labels: { seat: 'gatekeeper', parent: '100' } },
      worker('60', 'working', '999'),
    ],
    parent: read([issue(1), issue(3), issue(4), issue(5)], 3),
  });
  expect(idleWaiting.live_workers).toBe(3);
  expect(reasons(idleWaiting).slice(0, 5)).toEqual(['1:dispatch', '2:not_sub_issue', '3:dispatch', '4:dispatch', '5:over_limit']);
  expect(idleWaiting.decisions.find(d => d.issue === 5)).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: '3 of 3 busy worker seats run (plan limit)',
  });

  // Plan limit 3 with three working workers -> over_limit naming plan limit.
  const allWorking = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: [worker('50', 'working'), worker('51', 'working'), worker('52', 'working')],
    parent: read([issue(1)], 3),
  });
  expect(allWorking.decisions[0]).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: '3 of 3 busy worker seats run (plan limit)',
  });

  // Missing, null, unknown, blocked and error statuses all count as busy.
  const nonIdleBusy = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: [worker('50'), worker('51', null), worker('52', 'custom_word'), worker('53', 'blocked'), worker('54', 'error')],
    parent: read([issue(1)], 5),
  });
  expect(nonIdleBusy.decisions[0]).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: '5 of 5 busy worker seats run (plan limit)',
  });

  // Eight waiting (done/idle) workers and 0 busy workers: dispatches up to seat_limits.worker (8, total live 16 <= 16), then stops on busy limit.
  const waitingEight = Array.from({ length: ISSUE_FLOW_WORKER_LIMIT }, (_, idx) => worker(String(50 + idx), idx % 2 === 0 ? 'done' : 'idle'));
  const nineReadyOrder = [1, 3, 4, 5, 6, 7, 8, 9, 10];
  const eightWaitingFullTarget = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: waitingEight,
    parent: read(nineReadyOrder.map(n => issue(n)), ISSUE_FLOW_WORKER_LIMIT, nineReadyOrder),
  });
  expect(eightWaitingFullTarget.live_workers).toBe(ISSUE_FLOW_WORKER_LIMIT);
  expect(reasons(eightWaitingFullTarget)).toEqual([
    '1:dispatch', '3:dispatch', '4:dispatch', '5:dispatch',
    '6:dispatch', '7:dispatch', '8:dispatch', '9:dispatch',
    '10:over_limit',
  ]);
  expect(eightWaitingFullTarget.decisions.find(d => d.issue === 10)).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: '8 of 8 busy worker seats run (plan limit)',
  });

  // Sixteen waiting live workers (2x busy target) -> over_limit naming ISSUE_FLOW_LIVE_WORKER_LIMIT.
  const sixteenDone = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: Array.from({ length: ISSUE_FLOW_LIVE_WORKER_LIMIT }, (_, idx) => worker(String(50 + idx), 'done')),
    parent: read([issue(1)], ISSUE_FLOW_WORKER_LIMIT),
  });
  expect(sixteenDone.live_workers).toBe(ISSUE_FLOW_LIVE_WORKER_LIMIT);
  expect(sixteenDone.decisions[0]).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: `${ISSUE_FLOW_LIVE_WORKER_LIMIT} of ${ISSUE_FLOW_LIVE_WORKER_LIMIT} live worker seats run (ISSUE_FLOW_LIVE_WORKER_LIMIT)`,
  });

  // Each new dispatch increments both busy and live: 14 done live workers with plan limit 5 allows 2 dispatches (live 14 -> 16), then stops on ISSUE_FLOW_LIVE_WORKER_LIMIT.
  const fourteenDone = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: Array.from({ length: ISSUE_FLOW_LIVE_WORKER_LIMIT - 2 }, (_, idx) => worker(String(50 + idx), 'done')),
    parent: read([issue(1), issue(3), issue(4)], 5),
  });
  expect(reasons(fourteenDone).slice(0, 4)).toEqual(['1:dispatch', '2:not_sub_issue', '3:dispatch', '4:over_limit']);
  expect(fourteenDone.decisions.find(d => d.issue === 4)).toMatchObject({
    action: 'skip', reason: 'over_limit', detail: `${ISSUE_FLOW_LIVE_WORKER_LIMIT} of ${ISSUE_FLOW_LIVE_WORKER_LIMIT} live worker seats run (ISSUE_FLOW_LIVE_WORKER_LIMIT)`,
  });

  // An issue with a live done worker is still skipped as claimed.
  const doneClaimed = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL,
    terminals: [worker('1', 'done')],
    parent: read([issue(1)], 5),
  });
  expect(reasons(doneClaimed)[0]).toBe('1:claimed');
});

test('a live seat that carries the issue label blocks a second dispatch, with or without the parent label', () => {
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [{ state: 'live', labels: { seat: 'worker-astra-medium', issue: '1' } }],
    parent: read([issue(1)]),
  });
  expect(reasons(plan)[0]).toBe('1:claimed');
});

test('work that touches credentials never routes to a Pi seat', () => {
  const saving: SeatAccountQuotas = { ...NORMAL, claude: { state: 'normal', remaining: 5, mode: 'saving' } };
  const parent = (labels: string[]) => read([issue(1, { labels })]);
  // With the first normal seat on Pi Magpie, native agy worker-neon-high remains eligible for credentials work while the Pi seat is excluded.
  const magpieSeats = { ...FIXED_SEATS, workers: { ...FIXED_SEATS.workers, ...workerSeats({ runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra', effort: 'medium' }) },
    routing: { ...FIXED_SEATS.routing, normal: routeList('worker-pi-astra-medium', 'worker-neon-high', 'worker-opus-high') } };
  const plain = planDispatch({ seats: magpieSeats, quota: saving, terminals: [], parent: parent(['route:normal']) });
  const secretDefault = planDispatch({ seats: magpieSeats, quota: saving, terminals: [], parent: parent(['route:normal', 'touches:credentials']) });
  expect(plain.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-pi-astra-medium' });
  expect(secretDefault.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-neon-high' });
  // When a seat is configured on Pi google-ai-ultra, credentials work never routes to any Pi seat.
  const piNeonDeepSeats = {
    ...magpieSeats,
    workers: { ...magpieSeats.workers, ...workerSeats({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'xhigh' }) },
    routing: { ...magpieSeats.routing, deep: routeList('worker-opus-high', 'worker-pi-neon-xhigh') },
  };
  const secretPi = planDispatch({ seats: piNeonDeepSeats, quota: saving, terminals: [], parent: parent(['route:deep', 'touches:credentials']) });
  expect(secretPi.decisions[0]).toMatchObject({ action: 'skip', reason: 'no_route' });
});

test('plan-free dispatch runs unblocked sub-issues in blocked-by order, supports singleton --issues, rejects multi-issue bundles, and fails closed on truncated comments or corrupt plans', () => {
  const base = read([
    issue(12, { blocked_by: [{ number: 10, state: 'open' }] }),
    issue(10),
    issue(11, { state: 'closed' }),
  ]);
  const planFree: BoardParentReadV1 = {
    ...base,
    parent: { ...base.parent, comments: { truncated: false, comments: [] } },
  };
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: planFree });
  expect(plan.plan_comment_url).toBeNull();
  expect(plan.plan).toEqual({
    protocol: 3,
    kind: 'repo-harness.plan',
    merge_order: [10, 11, 12],
    holds: [],
    seat_limits: { worker: 8 },
  });
  expect(reasons(plan)).toEqual(['10:dispatch', '11:closed', '12:blocked']);
  expect(plan.units).toEqual([[10]]);
  expect(nextDispatchUnit(100, plan)).toEqual({ parent: 100, unit: null, reason: 'plan_absent' });

  // Singleton --issues succeeds without a plan; multi-issue bundle still refuses as not a plan unit.
  const single = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle: [10], parent: planFree });
  expect(reasons(single)).toEqual(['10:dispatch']);
  expect(single.plan_comment_url).toBeNull();
  expect(() => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle: [10, 12], parent: planFree }))
    .toThrow(new DispatchError('not a plan unit; update the plan comment'));

  // Truncated parent comments without a plan fail closed because unread comments may hold a real plan with holds or tighter limits.
  const truncatedParent: BoardParentReadV1 = {
    ...base,
    parent: { ...base.parent, comments: { truncated: true, comments: [] } },
  };
  expect(() => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: truncatedParent }))
    .toThrow(new DispatchError('#100 has no plan comment in the comments that were read'));

  // Corrupt plan comments still fail closed.
  const corruptParent: BoardParentReadV1 = {
    ...base,
    parent: { ...base.parent, comments: { truncated: false, comments: [comment('repo-harness plan\n```json\n{bad\n```')] } },
  };
  expect(() => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: corruptParent }))
    .toThrow(DispatchError);
});

test('a closing status counts only for the claim it names, also within the same second', () => {
  const claimA = comment('repo-harness issue claim\nStatus: active', '2026-11-09T10:00:00Z');
  const claimB = comment('repo-harness issue claim\nStatus: active', '2026-11-09T11:00:00Z');
  const released = (claim: BoardCommentV1, at: string) => comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, at);
  const [delayed, tie, own] = [
    // A late release of claim A arrives after claim B.
    issue(1, withComments(claimA, claimB, released(claimA, '2026-11-09T12:00:00Z'))),
    // The release of claim A carries the timestamp of claim B.
    issue(1, withComments(claimA, claimB, released(claimA, '2026-11-09T11:00:00Z'))),
    issue(1, withComments(claimA, claimB, released(claimB, '2026-11-09T11:00:00Z'))),
  ].map(sub => reasons(planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([sub]) }))[0]);
  expect([delayed, tie, own]).toEqual(['1:claimed', '1:claimed', '1:dispatch']);
});

test('zero or several route labels, and an unknown route class, skip the issue', () => {
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([issue(1, { labels: [] }), issue(3, { labels: ['route:fast', 'route:frontend'] }), issue(4, { labels: ['route:urgent'] })]),
  });
  expect(reasons(plan).filter((_, index) => index !== 1).slice(0, 3)).toEqual(['1:kind_label_invalid', '3:kind_label_invalid', '4:kind_label_invalid']);
});

const medium = (route: string, extra: Partial<BoardSubIssueReadV1> = {}) => (number: number) => issue(number, { labels: [route, 'tier:medium'], ...extra });

test('a bundle unit keeps its plan order, takes one seat and one route, and does not block on a blocker inside it', () => {
  const plan = planDispatch({
    seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle: [1, 4, 3],
    parent: read([medium('route:fast')(1), medium('route:deep', { blocked_by: [{ number: 4, state: 'open' }] })(3), medium('route:deep')(4)], 1, [[3, 4, 1], 5]),
  });
  expect(reasons(plan)).toEqual(['3:dispatch', '4:dispatch', '1:dispatch']);
  expect(plan.units).toEqual([[3, 4, 1]]);
  expect(new Set(plan.decisions.map(decision => decision.action === 'dispatch' && `${decision.seat} ${decision.route_class}`))).toEqual(new Set(['worker-opus-high deep']));
});

test('--issues selects one declared plan unit by its member set or exact open-member set (including singletons); every other set is refused with one error', () => {
  const parent = read([101, 102, 103].map(medium('route:deep')), 4, [[101, 102], 103]);
  const dispatch = (bundle: number[]) => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle, parent });
  for (const bundle of [[101], [101, 101], [101, 103], [101, 102, 103], [101, 110]]) expect(() => dispatch(bundle)).toThrow(new DispatchError('not a plan unit; update the plan comment'));
  expect(reasons(dispatch([102, 101]))).toEqual(['101:dispatch', '102:dispatch']);
  expect(reasons(dispatch([103]))).toEqual(['103:dispatch']);

  // Partially closed bundle [101, 102] (#102 closed) accepts exact open-member set [101] and full [101, 102].
  const partialClosedParent = read([
    medium('route:deep')(101),
    medium('route:deep', { state: 'closed' })(102),
    medium('route:deep')(103),
  ], 4, [[101, 102], 103]);
  const openSubsetPlan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle: [101], parent: partialClosedParent });
  expect(openSubsetPlan.units).toEqual([[101]]);
  expect(reasons(openSubsetPlan)).toEqual(['101:dispatch', '102:closed']);

  // Fully closed bundle [101, 102] does not accept [101] via empty open-member set.
  const allClosedParent = read([
    medium('route:deep', { state: 'closed' })(101),
    medium('route:deep', { state: 'closed' })(102),
  ], 4, [[101, 102]]);
  expect(() => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], bundle: [101], parent: allClosedParent }))
    .toThrow(new DispatchError('not a plan unit; update the plan comment'));
});

test('rh board dispatch --issues accepts one singleton issue and still validates distinct positive issue lists', () => {
  withTempRepo('dispatch-singleton-issues-', (cwd) => {
    const cli = join(import.meta.dir, '../src/cli/index.ts');
    const bad = run(process.execPath, [cli, 'board', 'dispatch', '--parent', '100', '--issues', '12,12'], cwd);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('--issues takes one or more distinct issue numbers');

    // Stub gh returning our fixture parent with plan unit 1491 (singleton) vs bundle edge checks.
    const binDir = join(cwd, 'bin');
    mkdirSync(binDir, { recursive: true });
    const fixtureGraphql = {
      data: {
        repository: {
          databaseId: 1186405141,
          nameWithOwner: 'Ancienttwo/repo-harness',
          defaultBranchRef: { name: 'main' },
          issue: {
            number: 1474,
            title: 'Parent #1474',
            url: 'https://github.com/Ancienttwo/repo-harness/issues/1474',
            state: 'OPEN',
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            milestone: null,
            comments: {
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [{
                url: 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-2',
                createdAt: '2026-11-09T10:00:00Z',
                authorAssociation: 'OWNER',
                body: planBody(4, [[1491, 1494], 1499]),
              }, {
                url: 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-3',
                createdAt: '2026-11-09T10:01:00Z', authorAssociation: 'OWNER', body: coordinator.body,
              }],
            },
            subIssues: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [1491, 1494, 1499].map(num => ({
                number: num,
                title: `Issue #${num}`,
                url: `https://github.com/Ancienttwo/repo-harness/issues/${num}`,
                state: 'OPEN',
                labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: 'tier:medium' }, { name: 'route:deep' }] },
                milestone: null,
                comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] },
              })),
            },
          },
        },
        repairs: { issueCount: 0, nodes: [] },
      },
    };
    const fakeGh = join(binDir, 'gh');
    const fakeHc = join(binDir, 'hc');
    const fixtureFile = join(cwd, 'parent-fixture.json');
    writeFileSync(fixtureFile, JSON.stringify(fixtureGraphql));
    writeFileSync(fakeHc, `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "hc ${HC_MIN_VERSION}"
  exit 0
fi
if [ "$1" = "ls" ]; then
  echo '{"terminals":[]}'
  exit 0
fi
exit 2
`, { mode: 0o755 });
    writeFileSync(fakeGh, `#!${process.execPath}
import { readFileSync } from 'node:fs';
const fixture = [JSON.parse(readFileSync(${JSON.stringify(fixtureFile)}, 'utf8'))];
const args = process.argv.slice(2);
const reply = (${boardGraphqlFixture.toString()})(args, fixture) ?? (${boardRestFixture.toString()})(args, fixture);
if (!reply) process.exit(2);
process.stdout.write(reply.stdout);
`, { mode: 0o755 });

    const seatsHome = join(cwd, 'seats-home');
    mkdirSync(join(seatsHome, '.repo-harness'), { recursive: true });
    writeFileSync(join(seatsHome, '.repo-harness', 'config.json'), JSON.stringify({ seats: FIXED_SEATS }));
    const single = run(process.execPath, [cli, 'board', 'dispatch', '--parent', '1474', '--issues', '1499', '--dry-run'], cwd, {
      HOME: seatsHome,
      REPO_HARNESS_GH_BIN: fakeGh,
      PATH: `${binDir}:${process.env.PATH ?? '/bin:/usr/bin'}`,
    });
    expect(single.status, single.stderr).toBe(0);
    expect(single.stdout).toContain('#1499');
    expect(single.stdout).not.toContain('#1491');
    expect(single.stdout).not.toContain('#1494');

    const splitBundle = run(process.execPath, [cli, 'board', 'dispatch', '--parent', '1474', '--issues', '1491', '--dry-run'], cwd, {
      HOME: seatsHome,
      REPO_HARNESS_GH_BIN: fakeGh,
      PATH: `${binDir}:${process.env.PATH ?? '/bin:/usr/bin'}`,
    });
    expect(splitBundle.status).toBe(1);
    expect(splitBundle.stderr).toContain('not a plan unit; update the plan comment');

    fixtureGraphql.data.repository.issue.comments.nodes[0]!.authorAssociation = 'NONE';
    writeFileSync(fixtureFile, JSON.stringify(fixtureGraphql));
    const next = run(process.execPath, [cli, 'board', 'next', '--parent', '1474', '--json'], cwd, {
      REPO_HARNESS_GH_BIN: fakeGh, PATH: binDir,
    });
    expect(next.status, next.stderr).toBe(4);
    expect(JSON.parse(next.stdout)).toEqual({ parent: 1474, unit: null, reason: 'plan_absent' });
    const override = run(process.execPath, [cli, 'board', 'next', '--parent', '1474', '--issues', '1499', '--early-start'], cwd, {
      REPO_HARNESS_GH_BIN: fakeGh, PATH: binDir,
    });
    expect([override.status, override.stdout]).toEqual([1, '']);
    expect(override.stderr).not.toContain('1499');
    expect(override.stderr).not.toContain('--issues');
  });
});


test('the plan dispatches each unit as one seat; a unit that is not ready in part starts nothing and takes no seat', () => {
  const units: Order = [[101, 102], 103, [104, 105], 106];
  const plan = (subIssues: BoardSubIssueReadV1[], limit: number) => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read(subIssues, limit, units) });
  const ready = plan([101, 102, 103, 104, 105, 106].map(medium('route:deep')), 2);
  expect(reasons(ready)).toEqual(['101:dispatch', '102:dispatch', '103:dispatch', '104:over_limit', '105:over_limit', '106:over_limit']);
  expect(ready.units).toEqual([[101, 102], [103]]);
  // #105 is claimed, so its unit skips as a whole and leaves the seat to #106.
  const partial = plan([...[101, 102, 103, 104].map(medium('route:deep')), medium('route:deep', withComments(comment('repo-harness issue claim\nStatus: active')))(105), medium('route:deep')(106)], 3);
  expect(reasons(partial)).toEqual(['101:dispatch', '102:dispatch', '103:dispatch', '104:claimed', '105:claimed', '106:dispatch']);
  expect(partial.decisions[3]).toMatchObject({ detail: expect.stringContaining('#105') });
  expect(partial.units).toEqual([[101, 102], [103], [106]]);
});

test('a bundle unit joins its route classes, allows unlabeled members as low, and skips mixed High, invalid tier, or frontend mixes without a seat', () => {
  const unit = (first: BoardSubIssueReadV1, second: BoardSubIssueReadV1) => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([first, second, medium('route:fast')(103)], 1, [[101, 102], 103]) });
  const escalated = unit(medium('route:deep')(101), medium('route:normal')(102));
  expect(escalated.decisions.slice(0, 2).map(decision => decision.action === 'dispatch' && decision.route_class)).toEqual(['deep', 'deep']);
  // Unlabeled bundle members default to low and dispatch with other non-high members.
  expect(reasons(unit(medium('route:fast')(101), issue(102, { labels: ['route:fast'] })))).toEqual(['101:dispatch', '102:dispatch', '103:over_limit']);
  expect(reasons(unit(issue(101, { labels: ['route:fast'] }), issue(102, { labels: ['route:fast'] })))).toEqual(['101:dispatch', '102:dispatch', '103:over_limit']);
  for (const [first, second, reason] of [
    [issue(101, { labels: ['route:fast', 'tier:high'] }), medium('route:fast')(102), 'tier_mixed'],
    [issue(101, { labels: ['route:fast', 'tier:high'] }), issue(102, { labels: ['route:fast'] }), 'tier_mixed'],
    [medium('route:fast')(101), issue(102, { labels: ['route:fast', 'tier:low', 'tier:medium'] }), 'tier_invalid'],
    [medium('route:fast')(101), issue(102, { labels: ['route:fast', 'tier:urgent'] }), 'tier_invalid'],
    [medium('route:frontend')(101), medium('route:fast')(102), 'route_conflict'],
  ] as const) expect(reasons(unit(first, second))).toEqual([`101:${reason}`, `102:${reason}`, '103:dispatch']);
  expect(unit(issue(101, { labels: ['route:fast', 'tier:high'] }), issue(102, { labels: ['route:fast'] })).decisions[0])
    .toMatchObject({ action: 'skip', reason: 'tier_mixed', detail: expect.stringContaining('unlabeled (low)') });
  expect(bundleRouteClass(['frontend', 'frontend'])).toEqual({ kind: 'frontend' });
  expect(bundleRouteClass(['fast', 'fast'])).toEqual({ kind: 'fast' });
});

test('a unit is its open members: a closed member does not stop it and gets no claim or Closes line', async () => {
  const parent = read([medium('route:deep')(101), medium('route:deep', { state: 'closed' })(102)], 2, [[101, 102]]);
  for (const bundle of [undefined, [101, 102]]) {
    const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent, ...(bundle === undefined ? {} : { bundle }) });
    expect([reasons(plan), plan.units]).toEqual([['101:dispatch', '102:closed'], [[101]]]);
    const bodies: string[] = [];
    const tasks: string[] = [];
    const run = ports({ comment: (_issue, body) => { bodies.push(body); return 'claim'; }, placePane: placement => { if (placement.command === 'tab.new') tasks.push(String(placement.args.task)); } });
    expect((await executeDispatch(plan, context, run.base)).map(entry => entry.issue)).toEqual([101]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain('Issues:');
    expect(tasks[0]).toStartWith('Task: issue #101 ');
  }
});

function ports(overrides: Partial<DispatchPorts> = {}) {
  const calls: string[] = [];
  const base: DispatchPorts = {
    claudeRepositoryRefusal: () => null,
    startWorktree: issueNumber => { calls.push(`worktree ${issueNumber}`); return { path: `/tmp/wt-${issueNumber}`, branch: `feat/${issueNumber}` }; },
    comment: (issueNumber, body) => { calls.push(`comment ${issueNumber}: ${body.split('\n')[0]} ${body.split('\n').find(line => line.startsWith('Status:'))}`); return `https://example.test/claim-${issueNumber}`; },
    writeDispatchInputFile: (worktreePath, leadIssue) => `${worktreePath}/${dispatchInputRelativePath(leadIssue)}`,
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: placement => { calls.push(`tab ${placement.command === 'tab.new' ? String(placement.args.folder) : placement.folder}`); },
    launch: async () => ({ argv: ['agent'], tab: 'tab-name', runtime: 'claude' }),
    ...overrides,
  };
  return { calls, base };
}
const context = { repositoryId: '9', parent: 100, repo_root: '/repo', dry_run: false, model: (): string | null => 'opus' };
const planOf = (labels: string[]): DispatchPlanV1 => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([issue(1, { labels })]) });

test('execute starts the worktree, posts the claim, then opens the tab; a dry run writes nothing', async () => {
  const run = ports();
  const started = await executeDispatch(planOf(['route:deep']), context, run.base);
  expect(started.map(entry => entry.claim_url)).toEqual(['https://example.test/claim-1']);
  expect(run.calls).toEqual(['worktree 1', 'comment 1: repo-harness issue claim Status: active', 'tab /tmp/wt-1']);
  const dry = ports();
  expect(await executeDispatch(planOf(['route:deep']), { ...context, dry_run: true }, dry.base)).toEqual([]);
  expect(dry.calls).toEqual([]);
});

test('a start for another machine names this machine in the claim and lets the worker report on its issue', async () => {
  let body = '', task = '';
  const run = ports({ comment: (_issue, text) => { body = text; return 'claim'; }, placePane: placement => { if (placement.command === 'tab.new') task = String(placement.args.task); } });
  await executeDispatch(planOf(['route:deep']), { ...context, machine: { name: 'box', repository: 'o/r' } }, run.base);
  expect(body).toContain('\nMachine: box\n');
  expect(issueClaim({ truncated: false, comments: [comment(body)] }, 1)).toMatchObject({ status: 'active', branch: 'feat/1' });
  // Other machines read the same GitHub claim while their own seats are idle.
  const remotePlan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: read([issue(1, { labels: ['route:deep'], ...withComments(comment(body)) })]) });
  expect(remotePlan.decisions[0]).toMatchObject({ issue: 1, action: 'skip', reason: 'claimed' });
  expect(task).toContain("gh issue comment 1 --repo o/r --body '<message>'");
  expect(task).toContain('Claim: claim');
  expect(task).toContain('gh issue view 1 --repo o/r --comments');
  expect(task).toContain('not an acceptance receipt');
  await executeDispatch(planOf(['route:deep']), context, run.base);
  expect(body).not.toContain('Machine:');
  expect(task).toContain('rh mail send-pm');
});

test('dispatch writes the earliest active coordinator claim URL', async () => {
  const parent = read([issue(1)]);
  const newer = comment('repo-harness issue claim\nStatus: active\nRole: coordinator', '2026-11-09T11:00:00Z');
  const released = comment('repo-harness issue claim\nStatus: active\nRole: coordinator', '2026-11-09T12:00:00Z');
  const status = comment(`repo-harness issue claim status\nClaim: ${released.url}\nStatus: released`, '2026-11-09T13:00:00Z');
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: { ...parent, parent: { ...parent.parent, comments: { truncated: false, comments: [...parent.parent.comments.comments, newer, released, status] } } } });
  let body = '';
  const run = ports({ comment: (_issue, text) => { body = text; return 'claim'; } });
  await executeDispatch(plan, context, run.base);
  expect(body).toContain(`\nCoordinator: ${coordinator.url}\n`);
});

test('the claim names the model from the context; a seat with no model writes no Model line', async () => {
  const bodies: string[] = [];
  const run = ports({ comment: (_issue, text) => { bodies.push(text); return 'claim'; } });
  await executeDispatch(planOf(['route:deep']), context, run.base);
  await executeDispatch(planOf(['route:deep']), { ...context, model: () => null }, run.base);
  expect(bodies.map(body => body.split('\n').filter(line => line.startsWith('Model: ')))).toEqual([['Model: opus'], []]);
  // A user-set id can be a pasted secret (#3250), even one whose last segment looks like a model family: the claim names the seat field, in the Model and the Dispatch reading lines.
  const secret = 'magpie/o3sk-live-0123456789';
  const seats = { ...FIXED_SEATS, workers: workerSeats({ runtime: 'claude', model: secret, effort: 'high' }),
    routing: { ...FIXED_SEATS.routing, deep: routeList('worker-claude-custom-36cca214-high') } };
  await executeDispatch(planDispatch({ seats, quota: NORMAL, terminals: [], parent: read([issue(1, { labels: ['route:deep'] })]) }), { ...context, model: () => secret }, run.base);
  expect(bodies[2]).not.toContain('o3sk-live');
  expect(bodies[2]).toContain('\nModel: seats.workers.worker-claude-custom-36cca214-high.model\n');
  expect(bodies[2]).toContain('Dispatch reading: route deep: worker-claude-custom-36cca214-high (claude seats.workers.worker-claude-custom-36cca214-high.model');
  for (const model of ['gpt-6.2-sol', 'magpie/codex/gpt-6.2-sol']) {
    await executeDispatch(planOf(['route:deep']), { ...context, model: () => model }, run.base);
    expect(bodies.at(-1)).toContain(`\nModel: ${model}\n`);
  }
});

test('dispatch refuses before any writes without an active coordinator claim', async () => {
  const parent = read([issue(1)]);
  const status = comment(`repo-harness issue claim status\nClaim: ${coordinator.url}\nStatus: released`);
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: { ...parent, parent: { ...parent.parent, comments: { truncated: false, comments: [...parent.parent.comments.comments, status] } } } });
  const run = ports();
  await expect(executeDispatch(plan, context, run.base)).rejects.toThrow(/no active coordinator claim/);
  expect(nextDispatchUnit(100, plan)).toEqual({ parent: 100, unit: null, reason: 'no_coordinator' });
  expect(run.calls).toEqual([]);
});

test('a released successor does not reactivate its predecessor; dry run reports truncated comments', async () => {
  const parent = read([issue(1)]);
  const successor = comment(`repo-harness issue claim\nStatus: active\nRole: coordinator\nPrior claim: ${coordinator.url}`, '2026-11-09T11:00:00Z');
  const status = comment(`repo-harness issue claim status\nClaim: ${successor.url}\nStatus: released`, '2026-11-09T12:00:00Z');
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: { ...parent, parent: { ...parent.parent, comments: { truncated: true, comments: [...parent.parent.comments.comments, successor, status] } } } });
  const run = ports();
  for (const dry_run of [false, true]) {
    await expect(executeDispatch(plan, { ...context, dry_run }, run.base)).rejects.toThrow(/no active coordinator claim.*older parent comments were not read/);
  }
  expect(run.calls).toEqual([]);
});

test('coordinator ties use comment IDs and a handoff selects the successor', () => {
  const parent = read([issue(1)]);
  const first = { ...coordinator, url: 'https://github.com/o/r/issues/100#issuecomment-9' };
  const second = { ...coordinator, url: 'https://github.com/o/r/issues/100#issuecomment-10' };
  const selected = (claims: BoardCommentV1[]) => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: { ...parent, parent: { ...parent.parent, comments: { truncated: false, comments: [comment(planBody(4)), ...claims] } } } }).coordinator;
  expect(selected([second, first])).toBe(first.url);
  expect(selected([first, { ...second, body: `${second.body}\nPrior claim: ${first.url}` }])).toBe(second.url);
});

test('the emitted worker packet carries the current EDD brief and Authority line', async () => {
  const tasks: string[] = [];
  const claims: string[] = [];
  const run = ports({ comment: (_issue, text) => { claims.push(text); return 'https://github.com/o/r/issues/1#issuecomment-101'; }, placePane: placement => { if (placement.command === 'tab.new') tasks.push(String(placement.args.task)); } });
  await executeDispatch(planOf(['route:deep']), context, run.base);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toContain('Work as the writer assigned by the project PM');
  expect(tasks[0]).toContain('Feature Tree');
  expect(tasks[0]).toContain('report to the project PM with `rh mail send-pm --repository-id \'9\' --purpose report --body \'<message>\' --message-id \'<stable-id>\'` when done or blocked.');
  expect(tasks[0]).not.toContain('hc send');
  expect(tasks[0]).not.toContain('--thread-id');
  expect(tasks[0]).toContain(`Authority: ${WORKER_AUTHORITY}`);
  expect(claims).toHaveLength(1);
  expect(claims[0]).toContain('Scope: issue #1 and its current PM instruction and scope changes, when present');
  expect(claims[0]).toContain('Not in scope: changes outside the declared goal and limits.');
  const parsed = issueClaim({ truncated: false, comments: [{
    url: 'https://github.com/o/r/issues/1#issuecomment-101', created_at: '2026-12-09T01:00:00Z',
    author_association: 'MEMBER', body: claims[0]!,
  }] }, 1);
  expect(parsed).toMatchObject({ status: 'active', bundle: null, role: 'writer' });
});

test('a tab failure before the request releases the claim; an ambiguous one keeps it and reports launch_unknown', async () => {
  const fail = (reason: 'missing' | 'timeout') => ports({ placePane: () => { throw new HerdrCoreError('herdr-app', reason); } });
  const before = fail('missing');
  await expect(executeDispatch(planOf(['route:deep']), context, before.base)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(before.calls.at(-1)).toBe('comment 1: repo-harness issue claim status Status: released');
  const ambiguous = fail('timeout');
  await expect(executeDispatch(planOf(['route:deep']), context, ambiguous.base)).rejects.toThrow(/launch_unknown for #1/);
  expect(ambiguous.calls.some(call => call.includes('released'))).toBe(false);
});

test('a Claude seat in a repository that Claude Code has not trusted starts no claim and no tab; another runtime ignores the trust', async () => {
  const untrusted = ports({ claudeRepositoryRefusal: () => 'Claude Code has not trusted /repo.' });
  await expect(executeDispatch(planOf(['route:deep']), context, untrusted.base)).rejects.toThrow('Claude Code has not trusted /repo. Nothing was started for #1.');
  expect(untrusted.calls).toEqual(['worktree 1']);
  const codex = ports({ claudeRepositoryRefusal: () => 'untrusted', launch: async () => ({ argv: ['agent'], tab: null, runtime: 'codex' }) });
  expect(await executeDispatch(planOf(['route:deep']), context, codex.base)).toHaveLength(1);
});

test('Claude Code trust is the primary checkout key, found from a linked worktree; rh writes it for a registered repository only (2.1.341 probe)', () => {
  const root = mkdtempSync(join(tmpdir(), 'rh-claude-trust-'));
  try {
    const checkout = join(root, 'Projects', 'app');
    mkdirSync(join(checkout, '.ai', 'harness'), { recursive: true });
    initGitRepo(checkout);
    writeFileSync(join(checkout, '.ai', 'harness', 'policy.json'), '{}');
    expect(run('git', ['add', '-A'], checkout).status).toBe(0);
    expect(run('git', ['commit', '-m', 'init'], checkout).status).toBe(0);
    const worktree = join(root, 'app-wt-1');
    expect(run('git', ['worktree', 'add', '--detach', worktree], checkout).status).toBe(0);
    const real = realpathSync.native(checkout);
    const env = { HOME: root };
    const config = join(root, '.claude.json');
    expect(claudeRepositoryRefusal(worktree, env)).toContain('has no');
    // A parent-folder key and a worktree key do not count, and an unregistered repository is not written.
    const unregistered = JSON.stringify({ numStartups: 3, projects: { [dirname(real)]: { hasTrustDialogAccepted: true }, [realpathSync.native(worktree)]: { hasTrustDialogAccepted: true } } });
    writeFileSync(config, unregistered, { mode: 0o600 });
    expect(claudeRepositoryRefusal(worktree, env)).toContain(`Run claude in ${real} once`);
    expect(readFileSync(config, 'utf8')).toBe(unregistered);
    expect(registerRepoHarnessRepo(checkout, 'manual', { env }).registered).toBe(true);
    writeFileSync(config, JSON.stringify({ numStartups: 3, projects: { [real]: { allowedTools: ['x'] } } }), { mode: 0o600 });
    expect(claudeRepositoryRefusal(worktree, env)).toBeNull();
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ numStartups: 3, projects: { [real]: { allowedTools: ['x'], hasTrustDialogAccepted: true } } });
    expect(lstatSync(config).mode & 0o777).toBe(0o600);
    expect(claudeRepositoryRefusal(checkout, env)).toBeNull();
    // With a separate git directory, Claude keys worktree trust as `worktrees:<common dir>`, and a checkout key does not count.
    const separate = join(root, 'Projects', 'separate');
    mkdirSync(join(separate, '.ai', 'harness'), { recursive: true });
    expect(run('git', ['init', '-b', 'main', `--separate-git-dir=${join(root, 'separate-meta')}`], separate).status).toBe(0);
    const meta = realpathSync.native(join(root, 'separate-meta'));
    writeFileSync(config, JSON.stringify({ projects: { [realpathSync.native(separate)]: { hasTrustDialogAccepted: true } } }), { mode: 0o600 });
    expect(claudeRepositoryRefusal(separate, env)).toContain(`linked worktree of ${meta}`);
    writeFileSync(join(separate, '.ai', 'harness', 'policy.json'), '{}');
    expect(run('git', ['add', '-A'], separate).status).toBe(0);
    expect(run('git', ['-c', 'user.name=Helper Test', '-c', 'user.email=helper@test.local', 'commit', '-m', 'init'], separate).status).toBe(0);
    expect(registerRepoHarnessRepo(separate, 'manual', { env }).registered).toBe(true);
    expect(claudeRepositoryRefusal(separate, env)).toBeNull();
    expect(JSON.parse(readFileSync(config, 'utf8')).projects[`worktrees:${meta}`]).toEqual({ hasTrustDialogAccepted: true });
    writeFileSync(config, '{');
    expect(() => claudeRepositoryRefusal(worktree, env)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a credentials issue whose launch resolves to Pi starts no claim and no tab', async () => {
  const run = ports({ launch: async () => ({ argv: ['agent'], tab: null, runtime: 'pi' }) });
  await expect(executeDispatch(planOf(['route:deep', 'touches:credentials']), context, run.base)).rejects.toThrow(/Pi seat/);
  expect(run.calls).toEqual(['worktree 1']);
});

test('a seat comment gets the Seat line only when the seat env and the hc address are both set', () => {
  expect(withSeatLine('body', { REPO_HARNESS_SEAT: 'orchestrator', HC_TERMINAL_ID: 't5' })).toBe('body\nSeat: orchestrator t5');
  expect(withSeatLine('body', { REPO_HARNESS_SEAT: 'orchestrator' })).toBe('body');
  expect(withSeatLine('body', { HC_TERMINAL_ID: 't5' })).toBe('body');
});

test('the plan starts one worktree and one tab with a bundle claim on each issue of a unit; --issues starts only as a whole and releases every claim when the tab fails before the request', async () => {
  const parent = read([1, 2, 3, 4, 5].map(medium('route:deep')), 2, [[1, 3], 5, [2, 4]]);
  const bundlePlan = (bundle?: number[]) => planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent, ...(bundle === undefined ? {} : { bundle }) });
  const bodies: string[] = [];
  const tasks: string[] = [];
  const run = ports({ comment: (issueNumber, body) => { bodies.push(body); run.calls.push(`comment ${issueNumber}`); return `https://example.test/claim-${issueNumber}`; },
    placePane: placement => { if (placement.command === 'tab.new') { tasks.push(String(placement.args.task)); run.calls.push(`tab ${String(placement.args.folder)}`); } } });
  // Default dispatch: the unit [1, 3] and the unit [5] take the two seats; the held unit [2, 4] starts nothing and throws nothing.
  const started = await executeDispatch(bundlePlan(), context, run.base);
  expect(run.calls).toEqual(['worktree 1', 'comment 1', 'comment 3', 'tab /tmp/wt-1', 'worktree 5', 'comment 5', 'tab /tmp/wt-5']);
  expect(started.map(entry => [entry.issue, entry.worktree])).toEqual([[1, '/tmp/wt-1'], [3, '/tmp/wt-1'], [5, '/tmp/wt-5']]);
  expect(bodies.slice(0, 2).map(body => body.split('\n').filter(line => /^(Issues|Branch): /u.test(line)))).toEqual([['Branch: feat/1', 'Issues: #1, #3'], ['Branch: feat/1', 'Issues: #1, #3']]);
  expect(tasks[0]).toContain('Closes #1 / Closes #3');
  const held = ports();
  await expect(executeDispatch(bundlePlan([2, 4]), context, held.base)).rejects.toThrow(/starts only as a whole; #2 held/);
  expect(held.calls).toEqual([]);
  const lost = ports({ placePane: () => { throw new HerdrCoreError('herdr-app', 'missing'); } });
  await expect(executeDispatch(bundlePlan([1, 3]), context, lost.base)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(lost.calls.slice(-2)).toEqual(['comment 1: repo-harness issue claim status Status: released', 'comment 3: repo-harness issue claim status Status: released']);
});

test('executeDispatch passes -i <task> in argv and omits task when launching an agy worker seat', async () => {
  const tabs: Record<string, unknown>[] = [];
  const run = ports({
    launch: async () => ({ argv: ['agy', '--model', 'gemini-4-neon-high'], tab: '#1', runtime: 'agy' }),
    placePane: placement => { if (placement.command === 'tab.new') tabs.push({ ...placement.args }); },
  });
  await executeDispatch(planOf(['route:deep']), context, run.base);
  expect(tabs).toHaveLength(1);
  expect(tabs[0]!.task).toBeUndefined();
  expect((tabs[0]!.argv as string[]).slice(0, 4)).toEqual(['agy', '--model', 'gemini-4-neon-high', '-i']);
  expect((tabs[0]!.argv as string[])[4]).toContain('Task: issue #1 ');
  expect((tabs[0]!.argv as string[])[4]).toContain('report to the project PM with `rh mail send-pm --repository-id \'9\' --purpose report --body \'<message>\' --message-id \'<stable-id>\'` when done or blocked.');
});

test('executeDispatch joins an existing <3-pane issue tab via hc.run with worktree cwd, overflows to <base> 2 at 3 panes, and preserves fail-closed semantics', async () => {
  const tab = (id: string, name: string, panes: readonly [string, string][]): HerdrAppTab => ({
    id, name, active: false, paneCount: panes.length,
    terminals: panes.map(([terminal, pane]) => ({ terminal, pane, name: null, status: null, app: null })),
  });
  // Existing 2-pane #1 tab -> hc.run targeting tab tb1 in /tmp/wt-1 with -- <task> and no wrapper cd injection.
  const splitPlaced: HerdrSeatPlacement[] = [];
  const labeledArgv = seatLoginShell(['/bin/sh', '-c', 'export PATH="${PATH:+$PATH:}${2:+$2:}${0%/*}"; "$0" "$1" seats label worker-opus-high --repository-id 9 --issue 1 --parent 100 && shift 2 && exec "$@"', 'bun', 'cli.ts', '', 'claude']);
  const splitRun = ports({
    resolveSpace: () => ({ id: 's1', tabs: [tab('tb1', '#1', [['t1', 'p1'], ['t2', 'p2']])] }),
    launch: async () => ({ argv: labeledArgv, tab: '#1', runtime: 'claude' }),
    placePane: placement => { splitPlaced.push(placement); },
  });
  await executeDispatch(planOf(['route:deep']), context, splitRun.base);
  expect(splitPlaced).toHaveLength(1);
  expect(splitPlaced[0]).toMatchObject({ command: 'hc.run', space: 's1', tabId: 'tb1', pane: 'p2', folder: '/tmp/wt-1', tabName: '#1' });
  const splitArgv = (splitPlaced[0] as Extract<HerdrSeatPlacement, { command: 'hc.run' }>).argv;
  expect(splitArgv.join(' ')).not.toContain('cd --');
  expect(splitArgv.at(-2)).toBe('--');
  expect(splitArgv.at(-1)).toContain('Task: issue #1 ');

  // Full 3-pane #1 tab -> tab.new named '#1 2' and claim records '#1 2'.
  const overflowPlaced: HerdrSeatPlacement[] = [];
  const claimBodies: string[] = [];
  const overflowRun = ports({
    resolveSpace: () => ({ id: 's1', tabs: [tab('tb1', '#1', [['t1', 'p1'], ['t2', 'p2'], ['t3', 'p3']])] }),
    comment: (_issue, body) => { claimBodies.push(body); return 'https://example.test/claim-1'; },
    launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
    placePane: placement => { overflowPlaced.push(placement); },
  });
  await executeDispatch(planOf(['route:deep']), context, overflowRun.base);
  expect(overflowPlaced[0]).toMatchObject({ command: 'tab.new', args: { name: '#1 2', space: 's1', folder: '/tmp/wt-1' } });
  expect(claimBodies[0]).toContain('Agent: worker-opus-high, session #1 2');

  // Fail-closed split: HERDR_APP_NOT_SENT releases claim; timeout keeps claim as launch_unknown; resolveSpace failure posts no claim.
  const splitNotSent = ports({
    resolveSpace: () => ({ id: 's1', tabs: [tab('tb1', '#1', [['t1', 'p1']])] }),
    launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
    placePane: () => { throw new HerdrCoreError('hc', 'invalid_address'); },
  });
  await expect(executeDispatch(planOf(['route:deep']), context, splitNotSent.base)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(splitNotSent.calls.at(-1)).toBe('comment 1: repo-harness issue claim status Status: released');

  const splitUnknown = ports({
    resolveSpace: () => ({ id: 's1', tabs: [tab('tb1', '#1', [['t1', 'p1']])] }),
    launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
    placePane: () => { throw new HerdrCoreError('hc', 'timeout'); },
  });
  await expect(executeDispatch(planOf(['route:deep']), context, splitUnknown.base)).rejects.toThrow(/launch_unknown for #1/);
  expect(splitUnknown.calls.some(call => call.includes('released'))).toBe(false);

  // The space resolves from the repository root before any worktree, then again from the worktree before the claim.
  const resolvedFolders: string[] = [];
  const listFailed = ports({
    resolveSpace: folder => {
      resolvedFolders.push(folder);
      if (folder === context.repo_root) return { id: 's1', tabs: [] };
      throw new HerdrCoreError('herdr-app', 'failed', 2);
    },
    launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
  });
  await expect(executeDispatch(planOf(['route:deep']), context, listFailed.base)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(resolvedFolders).toEqual(['/repo', '/tmp/wt-1']);
  expect(listFailed.calls).toEqual(['worktree 1']);
  const firstReadFailed = ports({ resolveSpace: () => { throw new HerdrCoreError('herdr-app', 'failed', 2); } });
  await expect(executeDispatch(planOf(['route:deep']), context, firstReadFailed.base)).rejects.toBeInstanceOf(HerdrCoreError);
  expect(firstReadFailed.calls).toEqual([]);
});

test.skipIf(process.platform === 'win32')('runDispatch includes agy probes and dispatches a healthy native agy worker seat, while skipping read-only legacy agy workers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-agy-'));
  try {
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    const agy = join(bin, 'agy');
    writeFileSync(agy, `#!${process.execPath}
${agyCatalogScript([{ id: 'gemini-4-neon', efforts: ['high'] }, { id: 'gemini-helium', efforts: ['high', 'xhigh'] }],
  undefined, "process.exit(command === 'models' ? 0 : 93);")}
`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      TMPDIR: home,
      OAR_ANTIGRAVITY_BIN: agy,
    };
    const ghRunnerFor = (routeLabel: string) => routeDispatchGh([routeLabel], planBody(4, [1]));
    const host = {
      seatTerminals: () => ({ status: 'observed' as const, terminals: [] }),
    } as unknown as Parameters<typeof runDispatch>[0]['host'];
    const baseInput = {
      repo_root: home,
      repository: 'o/r',
      parent: 100,
      host,
      launch: async () => ({ argv: ['agy'], tab: '#100', runtime: 'agy' as const }),
      dry_run: true,
      bundle: null,
      gh_runner: ghRunnerFor('route:deep'),
      env,
    };

    // A login shell or its selected default GitHub remote must not redirect a
    // remote start to another project's parent with the same issue number.
    const launchWrongBoard = mock(baseInput.launch);
    const authorizeWrongBoard = mock(() => {});
    await expect(runDispatch({
      ...baseInput, dry_run: false, launch: launchWrongBoard,
      machine: { name: 'box', space: null, repository: 'wrong/repo' },
      authorizeRemoteWrite: authorizeWrongBoard,
    })).rejects.toThrow('The remote GitHub board does not match the requested repository');
    expect(authorizeWrongBoard).not.toHaveBeenCalled();
    expect(launchWrongBoard).not.toHaveBeenCalled();

    // Writable native agy worker-neon-high is probed and dispatched (not skipped as unknown / no_route).
    const nativeOnly = {
      ...FIXED_SEATS,
      routing: { ...FIXED_SEATS.routing, deep: routeList('worker-neon-high') },
    };
    const agents = { enabled: ['antigravity', 'claude', 'codex'], uses: { review: [] } };
    const configPath = join(home, '.repo-harness', 'config.json');
    writeFileSync(configPath, JSON.stringify({ agents, seats: nativeOnly }));
    const launch = mock(baseInput.launch);
    const wave = { ...baseInput, launch, gh_runner: routeDispatchGh(Array(4).fill('route:deep'), planBody(1, [2, [4, 3], 1])) };
    const next = await readNextDispatch(wave);
    expect(next).toEqual({ parent: 100, unit: [4, 3] });
    const dry = await runDispatch(wave);
    expect(next.unit).toEqual(dry.plan.units[0]);
    expect(dry.started).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
    expect(await readNextDispatch({ ...baseInput, gh_runner: routeDispatchGh(['route:deep'], 'Next #1') }))
      .toEqual({ parent: 100, unit: null, reason: 'plan_absent' });
    const writable = await runDispatch(baseInput);
    expect(writable.plan.decisions[0]).toMatchObject({ action: 'dispatch', issue: 1, seat: 'worker-neon-high', route_class: 'deep' });

    // runDispatch passes hc status through to planDispatch: done workers use no busy slot, while working workers hit seat_limits.worker.
    const terminalWithStatus = (issueNumber: string, status: string) => ({
      address: `t${issueNumber}`, name: null, agent: 'claude', state: 'live' as const, status,
      status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd: null, where: null, agent_pid: null,
      labels: { seat: 'worker-astra-medium', issue: issueNumber, parent: '100' },
    });
    const doneHost = {
      seatTerminals: () => ({ status: 'observed' as const, terminals: ['50', '51', '52', '53'].map(n => terminalWithStatus(n, 'done')) }),
    } as unknown as Parameters<typeof runDispatch>[0]['host'];
    const workingHost = {
      seatTerminals: () => ({ status: 'observed' as const, terminals: ['50', '51', '52', '53'].map(n => terminalWithStatus(n, 'working')) }),
    } as unknown as Parameters<typeof runDispatch>[0]['host'];
    const leaseDecisions = [];
    for (const execution_slot of ['held', 'unknown'] as const) {
      const leased = { ...host, seatTerminals: () => ({ status: 'observed' as const,
        terminals: [{ ...terminalWithStatus('50', 'idle'), execution_slot }] }) };
      const input = { ...baseInput, host: leased, gh_runner: routeDispatchGh(['route:deep'], planBody(1, [1])) };
      expect(await readNextDispatch(input)).toEqual({ parent: 100, unit: null, reason: 'over_limit' });
      leaseDecisions.push({ execution_slot, decisions: reasons((await runDispatch(input)).plan) });
    }
    expect(leaseDecisions).toEqual([
      { execution_slot: 'held', decisions: ['1:over_limit'] },
      { execution_slot: 'unknown', decisions: ['1:over_limit'] },
    ]);
    expect((await runDispatch({ ...baseInput, host: doneHost })).plan.decisions[0]).toMatchObject({ action: 'dispatch', issue: 1 });
    expect((await runDispatch({ ...baseInput, host: workingHost })).plan.decisions[0]).toMatchObject({
      action: 'skip', issue: 1, reason: 'over_limit', detail: '4 of 4 busy worker seats run (plan limit)',
    });

    // Legacy read-only agy worker-neon-high (main@76675c2 shape) is skipped cleanly with actionable guidance.
    const readonlyLegacy = {
      ...nativeOnly,
      workers: { ...nativeOnly.workers, 'worker-neon-high': { ...nativeOnly.workers['worker-neon-high']!, tools: ['net', 'read', 'shell'] as const } },
    };
    writeFileSync(configPath, JSON.stringify({ agents, seats: readonlyLegacy }));
    const skipped = await runDispatch(baseInput);
    expect(skipped.plan.decisions[0]).toMatchObject({
      action: 'skip',
      issue: 1,
      reason: 'no_route',
      detail: expect.stringContaining('worker-neon-high is configured read-only (missing edit)'),
    });

  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')('runDispatch excludes disabled Antigravity, takes the next seat of the list, and never swaps the model of the excluded seat', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-agy-disabled-'));
  try {
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
    mkdirSync(join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    writeFileSync(join(home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
    writeFileSync(join(bin, 'pi'), '#!/bin/sh\necho "0.1.0"\n', { mode: 0o755 });
    const agy = join(bin, 'agy');
    const hour = 3_600_000;
    const usagePayload = JSON.stringify({
      status: 'SUCCESS',
      account: { email: 'agy-fixture@example.invalid' },
      command: {
        name: 'usage',
        data: {
          groups: [
            { name: 'Claude and GPT models', buckets: [
              { window: 'weekly', remaining_fraction: 0.7, reset_time: new Date(Date.now() + 84 * hour).toISOString() },
              { window: '5h', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 2 * hour).toISOString() },
            ] },
            { name: 'Gemini Models', buckets: [
              { window: 'weekly', remaining_fraction: 0.62, reset_time: new Date(Date.now() + 84 * hour).toISOString() },
              { window: '5h', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 2 * hour).toISOString() },
            ] },
          ],
        },
      },
    });
    writeFileSync(agy, `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '-p /usage --output-format json') { console.log(${JSON.stringify(usagePayload)}); process.exit(0); }
${agyCatalogScript([{ id: 'gemini-4-neon', efforts: ['high', 'xhigh'] }], undefined, "process.exit(command === 'models' ? 0 : 93);")}
`, { mode: 0o755 });
    const magpieSeats = { ...FIXED_SEATS, workers: { ...FIXED_SEATS.workers, ...workerSeats({ runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: null }) },
      routing: { ...FIXED_SEATS.routing, normal: routeList('worker-neon-high', 'worker-deepseek-flash-default') } };
    const resetsAt = Math.floor(Date.now() / 1000) + 100 * 3600;
    writeFileSync(join(home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({
      observed_at: new Date().toISOString(),
      rate_limits: { five_hour: { used_percentage: 20, resets_at: resetsAt }, seven_day: { used_percentage: 85, resets_at: resetsAt } },
    }));
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } },
      seats: magpieSeats,
    }));
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      TMPDIR: home,
      OAR_ANTIGRAVITY_BIN: agy,
    };
    const allRoutesPlan = `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
      protocol: 3, kind: 'repo-harness.plan', merge_order: [1, 2, 3, 4], holds: [], seat_limits: { worker: 4 },
    })}\n\`\`\``;
    const ghRunner = routeDispatchGh(['route:deep', 'route:deep', 'route:normal', 'route:frontend'], allRoutesPlan);
    const host = {
      seatTerminals: () => ({ status: 'observed' as const, terminals: [] }),
    } as unknown as Parameters<typeof runDispatch>[0]['host'];
    const result = await runDispatch({
      repo_root: home,
      repository: 'o/r',
      parent: 100,
      host,
      launch: async () => ({ argv: ['pi'], tab: '#100', runtime: 'pi' as const }),
      dry_run: true,
      bundle: null,
      gh_runner: ghRunner,
      env,
    });
    expect(result.plan.decisions).toEqual([
      expect.objectContaining({
        action: 'skip',
        issue: 1,
        reason: 'no_route',
        detail: expect.stringContaining('Antigravity is disabled in Hosts'),
      }),
      expect.objectContaining({
        action: 'skip',
        issue: 2,
        reason: 'no_route',
        detail: expect.stringContaining('Antigravity is disabled in Hosts'),
      }),
      expect.objectContaining({
        action: 'dispatch',
        issue: 3,
        seat: 'worker-deepseek-flash-default',
        route_class: 'normal',
        route_line: expect.stringContaining('pi magpie/group/deepseek-v4.1-flash; no quota data'),
      }),
      expect.objectContaining({
        action: 'skip',
        issue: 4,
        reason: 'no_route',
        detail: expect.stringContaining('Antigravity is disabled in Hosts'),
      }),
    ]);

    // A list with only the disabled agy seat starts nothing: no other model takes its place.
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } },
      seats: { ...magpieSeats, routing: { ...magpieSeats.routing, normal: routeList('worker-neon-high') } },
    }));
    const notSubstituted = await runDispatch({
      repo_root: home,
      repository: 'o/r',
      parent: 100,
      host,
      launch: async () => ({ argv: ['pi'], tab: '#100', runtime: 'pi' as const }),
      dry_run: true,
      bundle: null,
      gh_runner: routeDispatchGh(['route:normal'], `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
        protocol: 3, kind: 'repo-harness.plan', merge_order: [1], holds: [], seat_limits: { worker: 4 },
      })}\n\`\`\``),
      env,
    });
    expect(notSubstituted.plan.decisions).toEqual([
      expect.objectContaining({ action: 'skip', issue: 1, reason: 'no_route', detail: expect.stringContaining('Antigravity is disabled in Hosts') }),
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeDispatch checks Pi worker startup after placement: fails closed on early exit, keeps claims, and continues on started or unknown (#3759)', async () => {
  const labels = { [RH_LABEL.repository]: '9', [RH_LABEL.seat]: 'worker-opus-high', [RH_LABEL.issue]: '1' };
  const mkTerm = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({
    address: 't9', name: null, state: 'live', turn: 0, status: null, pid: 100, reason: null,
    labels, foreground: { pid: 101, name: 'zsh', argv: ['/bin/zsh', '-li'], cwd: '/tmp/wt-1' },
    ...overrides,
  });
  const secretModel = 'custom-provider/sk-dispatch-secret-9999';
  const withClock = (reads: readonly (() => HcTerminal)[]) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    return {
      get calls() { return calls; },
      get waits() { return waits; },
      get elapsed() { return clock; },
      piStartup: {
        now: () => clock,
        wait: async (ms: number) => { waits.push(ms); clock += ms; },
        readTerminal: () => {
          const fn = reads[Math.min(calls, reads.length - 1)]!;
          calls += 1;
          return fn();
        },
      },
    };
  };

  // Early exit (zsh -li, finished, and unowned -> zsh -li): throws launch_failed, keeps claims, hides secret model and task text.
  for (const reads of [
    [() => mkTerm()],
    [() => mkTerm({ state: 'finished', foreground: null, reason: 'exited' })],
    [() => { throw new HerdrCoreError('hc', 'unowned'); }, () => mkTerm()],
  ]) {
    const check = withClock(reads);
    const run = ports({
      launch: async () => ({ argv: ['pi'], tab: '#1', runtime: 'pi' }),
      placePane: () => ({ tab: 'tb1', terminal: 't9' }),
      piStartup: check.piStartup,
    });
    const error = await executeDispatch(planOf(['route:deep']), { ...context, model: () => secretModel }, run.base).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DispatchError);
    const message = (error as Error).message;
    expect(message).toContain('launch_failed for #1');
    expect(message).toContain('worker-opus-high');
    expect(message).toContain('t9');
    expect(message).toContain('seats.workers.worker-opus-high.model');
    expect(message).toContain('hc read t9');
    expect(message).toContain('close the pane');
    expect(message).toContain('release the claim or marker if there is one');
    expect(message).not.toContain(secretModel);
    expect(message).not.toContain('sk-dispatch-secret');
    expect(message).not.toContain('Work as the writer');
    expect(run.calls.some(call => call.includes('released'))).toBe(false);
  }

  // status.app=pi succeeds with zero wait.
  const startedCheck = withClock([() => mkTerm({ status: { state: 'idle', app: 'pi' } })]);
  const startedRun = ports({
    launch: async () => ({ argv: ['pi'], tab: '#1', runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: startedCheck.piStartup,
  });
  expect((await executeDispatch(planOf(['route:deep']), context, startedRun.base)).map(entry => entry.issue)).toEqual([1]);
  expect([startedCheck.calls, startedCheck.waits]).toEqual([1, []]);

  // Unknown outcome continues as on main.
  const unknownCheck = withClock([() => { throw new HerdrCoreError('hc', 'unowned'); }]);
  const unknownRun = ports({
    launch: async () => ({ argv: ['pi'], tab: '#1', runtime: 'pi' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: unknownCheck.piStartup,
  });
  expect((await executeDispatch(planOf(['route:deep']), context, unknownRun.base)).map(entry => entry.issue)).toEqual([1]);

  // Non-Pi runtime skips the check completely.
  const nonPiCheck = withClock([() => mkTerm()]);
  const nonPiRun = ports({
    launch: async () => ({ argv: ['claude'], tab: '#1', runtime: 'claude' }),
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: nonPiCheck.piStartup,
  });
  expect((await executeDispatch(planOf(['route:deep']), context, nonPiRun.base)).map(entry => entry.issue)).toEqual([1]);
  expect(nonPiCheck.calls).toBe(0);
});

test('dispatch starts the next entry of the list after a confirmed Pi provider exit and claims the replacement seat', async () => {
  const seats = { ...FIXED_SEATS, workers: workerSeats({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' }, { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }),
    routing: { ...FIXED_SEATS.routing, deep: routeList('worker-pi-neon-high', 'worker-astra-medium') } };
  const plan = planDispatch({ seats, quota: NORMAL, terminals: [], parent: read([issue(1)]) });
  expect(plan.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-pi-neon-high' });
  const replacement = { id: 'worker-astra-medium', line: 'route deep: worker-astra-medium (codex gpt-6.3-astra medium; chatgpt normal, by priority 2)' } as const;
  const comments: string[] = [];
  const launched: string[] = [];
  const run = ports({
    comment: (_issue, body) => { comments.push(body); return `https://example.test/claim-${comments.length}`; },
    launch: async seat => {
      launched.push(seat);
      return { argv: [seat], tab: '#1', runtime: seat === 'worker-pi-neon-high' ? 'pi' : 'codex' };
    },
    placePane: () => ({ tab: 'tb1', terminal: 't9' }),
    piStartup: {
      readTerminal: () => ({ address: 't9', name: null, state: 'finished', turn: 0, status: null, pid: null, reason: 'exited', foreground: null,
        labels: { [RH_LABEL.repository]: '9', [RH_LABEL.seat]: 'worker-pi-neon-high', [RH_LABEL.issue]: '1' } }),
      readOutput: () => ({ text: 'Error: Unknown provider "google-ai-ultra"', complete: true, why: null }),
    },
  });
  const refused: ReadonlyMap<string, string>[] = [];
  const result = await executeDispatch(plan, {
    ...context, model: seat => (seat === 'worker-pi-neon-high' ? 'google-ai-ultra/gemini-4-neon' : 'gpt-6.3-astra'),
    next: (_decision, reasons) => { refused.push(new Map(reasons)); return replacement; },
  }, run.base);
  expect(launched).toEqual(['worker-pi-neon-high', 'worker-astra-medium']);
  expect(refused).toEqual([new Map([['worker-pi-neon-high', 'Pi exited with unknown provider']])]);
  expect(run.calls.filter(call => call.startsWith('worktree'))).toEqual(['worktree 1']);
  expect(comments[1]).toContain('Claim: https://example.test/claim-1\nStatus: released');
  expect(comments[2]).toContain('Agent: worker-astra-medium');
  expect(comments[2]).toContain('Runtime: codex\nModel: gpt-6.3-astra');
  expect(comments[2]).toContain(`Dispatch reading: ${replacement.line}`);
  expect(comments.join('\n')).not.toContain('Seat substitution');
  expect(result).toMatchObject([{ issue: 1, seat: 'worker-astra-medium', claim_url: 'https://example.test/claim-3' }]);
});

const providerRefused = (seat: string) => Object.assign(new Error(`The ${seat} seat cannot launch: its provider is unavailable.`), { code: 'seat_provider_unavailable' });
const namedUnit = (labels: string[], seat: string, seats = FIXED_SEATS, quota = NORMAL) => planDispatch({
  seats, quota, terminals: [], bundle: [1], choice: { seat: seat as 'worker-opus-high', reason: 'owner asked for this model' },
  parent: read([issue(1, { labels })], 4, [1]),
});

test('a launch that the provider refuses starts the next entry of the same list, and the claim names that seat', async () => {
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [],
    parent: read([issue(1), issue(3)], 4, [1, 3]) });
  expect(plan.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-opus-high' });
  const next = { id: 'worker-neon-xhigh', line: 'route deep: worker-neon-xhigh (agy gemini-4-neon-xhigh; agy_gemini unknown, priority 2)' } as const;
  const comments: string[] = [];
  const launched: string[] = [];
  const refusals: [string, string][][] = [];
  const run = ports({
    comment: (_issue, body) => { comments.push(body); return 'https://example.test/claim-1'; },
    launch: async seat => {
      launched.push(seat);
      if (seat === 'worker-opus-high') throw providerRefused(seat);
      return { argv: ['agy'], tab: '#1', runtime: 'agy', harness: 'lean' };
    },
  });
  const startedBefore: string[][] = [];
  const started = await executeDispatch(plan, { ...context, next: (_decision, refused, seats) => {
    refusals.push([...refused]);
    startedBefore.push([...seats]);
    return next;
  } }, run.base);
  expect(launched).toEqual(['worker-opus-high', 'worker-neon-xhigh', 'worker-opus-high', 'worker-neon-xhigh']);
  expect(refusals).toEqual([[['worker-opus-high', 'seat_provider_unavailable']], [['worker-opus-high', 'seat_provider_unavailable']]]);
  // The second replacement counts the seat that really started for the first unit.
  expect(startedBefore).toEqual([[], ['worker-neon-xhigh']]);
  expect(run.calls.filter(call => call.startsWith('worktree'))).toEqual(['worktree 1', 'worktree 3']);
  expect(comments).toHaveLength(2);
  expect(comments[0]).toContain('Agent: worker-neon-xhigh, session #1');
  expect(comments[0]).toContain('Harness: lean');
  expect(comments[0]).toContain(`Dispatch reading: ${next.line}`);
  expect(started).toMatchObject([{ issue: 1, seat: 'worker-neon-xhigh' }, { issue: 3, seat: 'worker-neon-xhigh' }]);
});

test('a named seat outside the list starts, and the claim records the choice, the selection and the reason', async () => {
  const plan = namedUnit(['route:deep'], 'worker-helium-xhigh');
  expect(FIXED_SEATS.routing.deep.map(entry => entry.seat)).not.toContain('worker-helium-xhigh');
  expect(plan.decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-helium-xhigh',
    choice: { selected: 'worker-opus-high', reason: 'owner asked for this model' } });
  const comments: string[] = [];
  const launched: string[] = [];
  const run = ports({
    comment: (_issue, body) => { comments.push(body); return 'https://example.test/claim-1'; },
    launch: async (seat, _labels, cwd, routeClass) => {
      launched.push(seat);
      const launch = buildSeatLaunch('worker-helium-xhigh', { ...FIXED_SEATS.workers[seat]!, harness: 'guided' }, 'seats',
        { agy: { executable: 'agy', cwd }, routeClass });
      const lean = buildSeatLaunch('worker-helium-xhigh', { ...FIXED_SEATS.workers[seat]!, harness: 'lean' }, 'seats',
        { agy: { executable: 'agy', cwd }, routeClass });
      expect(launch.brief).toContain('1. Before you edit, read the affected code.');
      expect(lean.brief).toContain('Read the owning code and trace one real input before editing;');
      expect(Buffer.byteLength(lean.brief, 'utf8')).toBeLessThan(Buffer.byteLength(launch.brief, 'utf8'));
      return { ...launch, tab: '#1' };
    },
  });
  await executeDispatch(plan, context, run.base);
  expect(launched).toEqual(['worker-helium-xhigh']);
  expect(comments[0]).toContain('Agent: worker-helium-xhigh, session #1');
  expect(comments[0]).toContain('Harness: guided');
  expect(comments[0]).toContain('Seat choice: worker-helium-xhigh; the selection returned worker-opus-high; reason: owner asked for this model');
});

test('a named seat on an exhausted account is refused, and so is a named Pi seat for a credentials issue', () => {
  const exhausted = namedUnit(['route:deep'], 'worker-astra-medium', FIXED_SEATS, { ...NORMAL, chatgpt: { state: 'exhausted', remaining: 0, mode: 'normal', credits: 'off' } });
  expect(exhausted.decisions[0]).toMatchObject({ action: 'skip', reason: 'no_route', detail: expect.stringContaining('worker-astra-medium cannot start:') });
  const withPi = { ...FIXED_SEATS, workers: { ...FIXED_SEATS.workers, ...workerSeats({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' }) } };
  const pi = namedUnit(['route:deep', 'touches:credentials'], 'worker-pi-neon-high', withPi);
  expect(pi.decisions[0]).toMatchObject({ action: 'skip', reason: 'no_route', detail: expect.stringContaining('worker-pi-neon-high cannot start:') });
  expect(namedUnit(['route:deep'], 'worker-pi-neon-high', withPi).decisions[0]).toMatchObject({ action: 'dispatch', seat: 'worker-pi-neon-high' });
});

test('a named seat whose provider refuses the launch is not replaced', async () => {
  const plan = namedUnit(['route:deep'], 'worker-helium-xhigh');
  const next = mock(() => ({ id: 'worker-opus-high', line: 'route deep: worker-opus-high' }) as const);
  const launched: string[] = [];
  const run = ports({ launch: async seat => { launched.push(seat); throw providerRefused(seat); } });
  await expect(executeDispatch(plan, { ...context, next }, run.base)).rejects.toMatchObject({ code: 'seat_provider_unavailable' });
  expect(next).not.toHaveBeenCalled();
  expect(launched).toEqual(['worker-helium-xhigh']);
  expect(run.calls).toEqual(['worktree 1']);
});

test('a section without any worker entry stops the dispatch, and one empty list refuses its issues with its name', () => {
  const parent = read([issue(1, { labels: ['route:frontend'] })], 4, [1]);
  expect(() => planDispatch({ seats: DEFAULT_SEATS_CONFIG, quota: NORMAL, terminals: [], parent })).toThrow(SeatTiersMissingError);
  const noFrontend = { ...FIXED_SEATS, routing: { ...FIXED_SEATS.routing, frontend: [] } };
  expect(planDispatch({ seats: noFrontend, quota: NORMAL, terminals: [], parent }).decisions[0]).toMatchObject({
    action: 'skip', reason: 'no_route', detail: 'route frontend: none (seats.routing.frontend has no seat)',
  });
});

test('seats of equal priority: the account with fewer running workers goes first', () => {
  const seats = { ...FIXED_SEATS, routing: { ...FIXED_SEATS.routing, deep: [{ seat: 'worker-opus-high', priority: 1 }, { seat: 'worker-astra-medium', priority: 1 }] as const } };
  const plan = (terminals: Parameters<typeof planDispatch>[0]['terminals']) =>
    planDispatch({ seats, quota: NORMAL, terminals, parent: read([issue(1)], 4, [1]) }).decisions[0];
  expect(plan([])).toMatchObject({ action: 'dispatch', seat: 'worker-opus-high' });
  expect(plan([{ state: 'live', status: 'working', labels: { seat: 'worker-opus-high', issue: '50', parent: '999' } }]))
    .toMatchObject({ action: 'dispatch', seat: 'worker-astra-medium' });
});

test.skipIf(process.platform === 'win32')('runDispatch starting three units probes the seat pool once and reads quota once (#3896)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-reuse-preflight-'));
  const repo = tmpWorkspace('dispatch-reuse-repo-');
  try {
    initGitRepo(repo);
    const bin = join(home, 'bin');
    const logPath = join(home, 'pool-and-quota.jsonl');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
    const at = '2026-12-04T00:00:00.000Z';
    writeFileSync(join(home, '.repo-harness', 'registered-repos.json'), JSON.stringify({
      version: 1,
      authorizationRevision: 0,
      repos: [{ id: repoHarnessRepoIdFor(repo), path: repo, source: 'manual', registeredAt: at, lastSeenAt: at, panePrefix: 'rh' }],
    }));
    const claudeQuotaPath = join(home, '.repo-harness', 'quota', 'claude.json');
    const resetsAt = Math.floor(Date.now() / 1000) + 84 * 3600;
    writeFileSync(claudeQuotaPath, JSON.stringify({
      observed_at: new Date().toISOString(),
      rate_limits: { five_hour: { used_percentage: 20, resets_at: resetsAt }, seven_day: { used_percentage: 20, resets_at: resetsAt } },
    }));
    const seats = {
      ...DEFAULT_SEATS_CONFIG,
      workers: {
        ...workerSeats({ runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'high' }),
        'worker-opus-high': { ...newWorkerSeat({ runtime: 'claude', model: 'opus', effort: 'high' }) },
      },
      routing: {
        ...DEFAULT_SEATS_CONFIG.routing,
        deep: routeList('worker-astra-high'),
        normal: routeList('worker-opus-high'),
        fast: routeList('worker-astra-medium'),
      },
    };
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex'], uses: { review: [] } },
      seats,
    }));
    const fakeCli = `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const id = basename(process.argv[1]);
const record = (call) => appendFileSync(process.env.SEAT_POOL_LOG, JSON.stringify({ id, call }) + '\\n');
const args = process.argv.slice(2).join(' ');
record(args);
if (args === '--version') { console.log(id === 'claude' ? '99.0.0 (Claude Code)' : 'codex-cli 99.0.0'); process.exit(0); }
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true, email: 'fixture@example.invalid' })); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (!args.startsWith('-p --input-format stream-json') && args !== 'app-server --listen stdio://' && args !== 'app-server') process.exit(9);
const out = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const method = id === 'claude' ? message.request.subtype : message.method;
  record(method);
  switch (method) {
    case 'list_models':
      out({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response: { models: [{ value: 'opus' }] } } });
      break;
    case 'initialize':
      out({ id: message.id, result: {} });
      break;
    case 'initialized':
      break;
    case 'model/list':
      out({ id: message.id, result: { data: [{ model: 'gpt-6.3-astra' }], nextCursor: null } });
      break;
    case 'config/read':
      out({ id: message.id, result: { config: { model: 'gpt-6.3-astra' } } });
      break;
    case 'account/rateLimits/read':
      out({ id: message.id, result: { rateLimits: {
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 2 * 3600 },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 84 * 3600 },
        credits: { hasCredits: false, unlimited: false, balance: null },
        planType: 'pro',
        rateLimitReachedType: null,
      } } });
      break;
    default:
      process.exit(9);
  }
});
`;
    writeFileSync(join(bin, 'claude'), fakeCli, { mode: 0o755 });
    writeFileSync(join(bin, 'codex'), fakeCli, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      TMPDIR: home,
      SEAT_POOL_LOG: logPath,
    };
    const threeUnitPlan = `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
      protocol: 3, kind: 'repo-harness.plan', merge_order: [1, 2, 3], holds: [], seat_limits: { worker: 4 },
    })}\n\`\`\``;
    const placed: HerdrSeatPlacement[] = [];
    const result = await runDispatch({
      repo_root: repo,
      repository: 'o/r',
      parent: 100,
      host: { seatTerminals: () => ({ status: 'observed', terminals: [] }) } as unknown as Parameters<typeof runDispatch>[0]['host'],
      launch: (seat, labels, cwd, preflight) => seatLaunch(seat, labels, env, cwd, undefined, preflight),
      dry_run: false,
      bundle: null,
      gh_runner: routeDispatchGh(['route:deep', 'route:normal', 'route:fast'], threeUnitPlan),
      ports: {
        claudeRepositoryRefusal: () => null,
        startWorktree: issueNumber => {
          // Mutate Claude capture to exhausted before unit 2 launches: if seatLaunch re-read Claude quota, unit 2 would refuse.
          if (issueNumber === 2) {
            writeFileSync(claudeQuotaPath, JSON.stringify({
              observed_at: new Date().toISOString(),
              rate_limits: { five_hour: { used_percentage: 100, resets_at: resetsAt }, seven_day: { used_percentage: 100, resets_at: resetsAt } },
            }));
          }
          return { path: repo, branch: `feat/issue-${issueNumber}` };
        },
        comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-1`,
        resolveSpace: () => ({ id: 's1', tabs: [] }),
        placePane: placement => {
          placed.push(placement);
          return { tab: `tb-${placed.length}`, terminal: `t${placed.length}` };
        },
      },
      env,
    });
    expect(result.started.map(entry => [entry.issue, entry.seat])).toEqual([
      [1, 'worker-astra-high'],
      [2, 'worker-opus-high'],
      [3, 'worker-astra-medium'],
    ]);
    expect(placed).toHaveLength(3);
    const calls = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { id: string; call: string });
    expect(calls.filter(entry => entry.id === 'claude' && entry.call === 'list_models')).toHaveLength(1);
    expect(calls.filter(entry => entry.id === 'codex' && entry.call === 'model/list')).toHaveLength(1);
    expect(calls.filter(entry => entry.id === 'codex' && entry.call === 'account/rateLimits/read')).toHaveLength(1);

    // The replacement of a refused seat ranks by the running workers too: Claude runs one, so the Codex seat of equal priority goes first.
    writeFileSync(claudeQuotaPath, JSON.stringify({
      observed_at: new Date().toISOString(),
      rate_limits: { five_hour: { used_percentage: 20, resets_at: resetsAt }, seven_day: { used_percentage: 20, resets_at: resetsAt } },
    }));
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex'], uses: { review: [] } },
      seats: { ...seats, routing: { ...seats.routing, deep: [
        { seat: 'worker-astra-high', priority: 1 },
        { seat: 'worker-opus-high', priority: 2 },
        { seat: 'worker-astra-medium', priority: 2 },
      ] } },
    }));
    const replaced = await runDispatch({
      repo_root: repo,
      repository: 'o/r',
      parent: 100,
      host: { seatTerminals: () => ({ status: 'observed', terminals: [{ state: 'live', status: 'working', labels: { seat: 'worker-opus-high' } }] }) } as unknown as Parameters<typeof runDispatch>[0]['host'],
      launch: async seat => {
        if (seat === 'worker-astra-high') throw providerRefused(seat);
        return { argv: [seat], tab: '#1', runtime: 'codex' };
      },
      dry_run: false,
      bundle: null,
      gh_runner: routeDispatchGh(['route:deep'], `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
        protocol: 3, kind: 'repo-harness.plan', merge_order: [1], holds: [], seat_limits: { worker: 4 },
      })}\n\`\`\``),
      ports: {
        claudeRepositoryRefusal: () => null,
        startWorktree: () => ({ path: repo, branch: 'feat/issue-1' }),
        comment: () => 'https://github.com/o/r/issues/1#issuecomment-1',
        resolveSpace: () => ({ id: 's1', tabs: [] }),
        placePane: () => ({ tab: 'tb1', terminal: 't1' }),
      },
      env,
    });
    expect(replaced.started.map(entry => entry.seat)).toEqual(['worker-astra-medium']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    removeLaunchHomes([home]);
  }
});

test('planDispatch and executeDispatch pick a worker seat on an agy Claude model and track its occupancy (#3958)', async () => {
  const customSeats = {
    ...FIXED_SEATS,
    workers: { ...FIXED_SEATS.workers, ...workerSeats({ runtime: 'agy', model: 'claude-opus-5-5-high', effort: null }) },
    routing: {
      ...FIXED_SEATS.routing,
      deep: routeList('worker-agy-opus-high', 'worker-astra-medium'),
    },
  };
  const plan = planDispatch({
    parent: read([
      issue(1, { labels: ['route:deep', 'tier:medium'] }),
      issue(3, { labels: ['route:deep', 'tier:medium'] }),
    ], 4, [1, 3]),
    terminals: [{ state: 'live', status: 'working', labels: { seat: 'worker-agy-opus-high', issue: '3', parent: '100' } }],
    seats: customSeats,
    quota: { ...NORMAL, agy_other: { state: 'surplus', remaining: 80, pace: -40 } },
  });
  expect(plan.live_workers).toBe(1);
  expect(plan.decisions).toEqual([
    expect.objectContaining({
      issue: 1,
      action: 'dispatch',
      route_class: 'deep',
      seat: 'worker-agy-opus-high',
      route_line: expect.stringContaining('route deep: worker-agy-opus-high (agy claude-opus-5-5-high'),
    }),
    expect.objectContaining({
      issue: 3,
      action: 'skip',
      reason: 'claimed',
    }),
  ]);
  const comments: { issue: number; body: string }[] = [];
  const started = await executeDispatch(plan, {
    repositoryId: '9', parent: 100, repo_root: '/repo', dry_run: false,
    model: seat => (seat === 'worker-agy-opus-high' ? 'claude-opus-5-5-high' : null),
  }, {
    claudeRepositoryRefusal: () => null,
    startWorktree: number => ({ path: `/tmp/wt-${number}`, branch: `feat/${number}` }),
    comment: (number, body) => { comments.push({ issue: number, body }); return `https://github.com/o/r/issues/${number}#issuecomment-1`; },
    writeDispatchInputFile: (worktreePath, leadIssue) => `${worktreePath}/${dispatchInputRelativePath(leadIssue)}`,
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => ({ tab: 'tb-1', terminal: 't1' }),
    launch: async (seat) => ({ argv: ['agy', '--model', 'claude-opus-5-5-high'], tab: '#1', runtime: seat === 'worker-agy-opus-high' ? 'agy' : 'pi' }),
  });
  expect(started).toMatchObject([{ issue: 1, seat: 'worker-agy-opus-high', worktree: '/tmp/wt-1', claim_url: 'https://github.com/o/r/issues/1#issuecomment-1' }]);
  expect(comments[0]?.body).toContain('Agent: worker-agy-opus-high, session #1');
  expect(comments[0]?.body).toContain('Runtime: agy');
  expect(comments[0]?.body).toContain('Model: claude-opus-5-5-high');
});

test.skipIf(process.platform === 'win32')('runDispatch refuses a Herdr space bound to another repository before creating a worktree, posting claims, or opening a tab (#3973)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-space-guard-'));
  const repo = tmpWorkspace('dispatch-space-repo-');
  const other = tmpWorkspace('dispatch-space-other-');
  try {
    initGitRepo(repo);
    initGitRepo(other);
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    mkdirSync(join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    writeFileSync(join(home, '.pi', 'agent', 'extensions', 'magpie.ts'), '');
    writeFileSync(join(bin, 'pi'), '#!/bin/sh\necho "0.1.0"\n', { mode: 0o755 });
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['pi'], uses: { review: [] } },
      seats: { ...DEFAULT_SEATS_CONFIG, workers: workerSeats({ runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: null }),
        routing: { ...DEFAULT_SEATS_CONFIG.routing, fast: routeList('worker-deepseek-flash-default') } },
    }));
    const layout = {
      spaces: [
        { id: 'sp-same', name: 'same', folder: repo, machine: null, active: true, tabs: [] },
        { id: 'sp-other', name: basename(repo), folder: other, machine: null, active: false, tabs: [] },
      ],
    };
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: [bin, '/usr/bin', '/bin'].join(delimiter), TMPDIR: home };
    // The default trust read of the Claude seat below finds the primary checkout trusted.
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [realpathSync.native(repo)]: { hasTrustDialogAccepted: true } } }));
    const startWorktree = mock((issueNumber: number) => ({ path: repo, branch: `feat/issue-${issueNumber}` }));
    const comment = mock((issueNumber: number) => `https://github.com/o/r/issues/${issueNumber}#issuecomment-1`);
    const placePane = mock((_placement: HerdrSeatPlacement) => ({ tab: 'tb1', terminal: 't1' }));
    const writeLayout = (spaces: readonly unknown[]) =>
      writeFileSync(join(bin, 'herdr-app'), `#!/bin/sh\nprintf '%s' '${JSON.stringify({ spaces })}'\n`, { mode: 0o755 });
    const runOnce = () => runDispatch({
      repo_root: repo,
      repository: 'o/r',
      parent: 100,
      host: { seatTerminals: () => ({ status: 'observed', terminals: [] }) } as unknown as Parameters<typeof runDispatch>[0]['host'],
      launch: async () => ({ argv: ['claude'], tab: '#1', runtime: 'claude' }),
      dry_run: false,
      bundle: null,
      gh_runner: routeDispatchGh(['route:fast'], planBody(4, [1])),
      ports: { startWorktree, comment, placePane },
      env,
    });
    // Only a space of another repository, named like this one: no worktree, claim or tab (#3973, #4067).
    writeLayout([layout.spaces[1]]);
    await expect(runOnce()).rejects.toMatchObject({ name: 'seat_space_missing', code: 'seat_space_missing' });
    expect(startWorktree).not.toHaveBeenCalled();
    expect(comment).not.toHaveBeenCalled();
    expect(placePane).not.toHaveBeenCalled();
    writeLayout(layout.spaces);
    const matched = await runOnce();
    expect(matched.started.map(entry => entry.issue)).toEqual([1]);
    expect(startWorktree).toHaveBeenCalledTimes(1);
    expect(comment).toHaveBeenCalledTimes(1);
    expect(placePane).toHaveBeenCalledTimes(1);
    expect(placePane.mock.calls[0]![0]).toMatchObject({ command: 'tab.new', args: { space: 'sp-same', folder: repo } });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('planDispatch sends a wave to the seat with share left today, counts the busy workers of its account, and executeDispatch logs one reason line per issue (#3972)', async () => {
  const waveQuota: SeatAccountQuotas = {
    claude: { state: 'tight', remaining: 25, mode: 'normal', pace: 38 },
    chatgpt: { state: 'normal', remaining: 75, mode: 'normal', credits: 'off', pace: -64.3 },
    agy_gemini: { state: 'normal', remaining: 66, pace: -16, day: { share_percent: 16.5, left_percent: 5, next_at: '2026-11-05T00:00:00.000Z' } },
    agy_other: { state: 'unknown', remaining: null, pace: null },
    google_ai_ultra: { state: 'unknown', remaining: null, pace: null },
    gemini_app: { state: 'unknown', remaining: null, pace: null },
  };
  const waveSeats = FIXED_SEATS;
  const fiveIssues = [1, 3, 4, 5, 6].map(number => issue(number, { labels: ['route:deep', 'tier:medium'] }));
  const wavePlan = planDispatch({
    seats: waveSeats,
    quota: waveQuota,
    terminals: [],
    parent: read(fiveIssues, 5, [1, 3, 4, 5, 6]),
  });
  const dispatched = wavePlan.decisions.filter((decision): decision is Extract<typeof decision, { action: 'dispatch' }> => decision.action === 'dispatch');
  expect(dispatched.map(decision => decision.seat)).toEqual(fiveIssues.map(() => 'worker-neon-xhigh'));

  // Each issue claim logs one Dispatch reading reason line showing state, rule, pace, and running count at pick time.
  const claimBodies: string[] = [];
  await executeDispatch(wavePlan, {
    repositoryId: '1', parent: 100, repo_root: '/repo', dry_run: false,
    model: seat => getSeatConfig(waveSeats, seat)?.model ?? null,
  }, {
    claudeRepositoryRefusal: () => null,
    startWorktree: number => ({ path: `/tmp/wt-${number}`, branch: `feat/${number}` }),
    comment: (number, body) => { claimBodies.push(body); return `https://example.test/claim-${number}`; },
    writeDispatchInputFile: (worktreePath, leadIssue) => `${worktreePath}/${dispatchInputRelativePath(leadIssue)}`,
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => ({ tab: 'tb1', terminal: 't1' }),
    launch: async (seat) => ({ argv: ['codex'], tab: '#1', runtime: seat === 'worker-neon-xhigh' ? 'agy' : 'codex' }),
  });
  expect(claimBodies.map(body => body.split('\n').find(line => line.startsWith('Dispatch reading:')))).toEqual([0, 1, 2, 3, 4].map(running =>
    `Dispatch reading: route deep: worker-neon-xhigh (agy gemini-4-neon-xhigh; agy_gemini normal, share left today 5%, priority 2, pace -16, ${running} running)`));

  // Existing live busy workers across parents count against their account; done/idle workers do not.
  const preloaded = planDispatch({
    seats: waveSeats,
    quota: waveQuota,
    terminals: [
      { state: 'live', status: 'working', labels: { seat: 'worker-neon-high', issue: '50', parent: '100' } },
      { state: 'live', status: 'working', labels: { seat: 'worker-neon-xhigh', issue: '51', parent: '999' } },
      { state: 'live', status: 'done', labels: { seat: 'worker-neon-xhigh', issue: '52', parent: '100' } },
      { state: 'live', status: 'idle', labels: { seat: 'worker-neon-high', issue: '53', parent: '100' } },
    ],
    parent: read([issue(1, { labels: ['route:deep', 'tier:medium'] })], 5, [1]),
  });
  expect(preloaded.decisions[0]).toMatchObject({
    action: 'dispatch',
    seat: 'worker-neon-xhigh',
    route_line: 'route deep: worker-neon-xhigh (agy gemini-4-neon-xhigh; agy_gemini normal, share left today 5%, priority 2, pace -16, 2 running)',
  });
});

test.skipIf(process.platform === 'win32')('runDispatch launches each unit of a wave on its planned route (#3972)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dispatch-rank-wave-'));
  const repo = tmpWorkspace('dispatch-rank-repo-');
  try {
    initGitRepo(repo);
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });
    const nowSec = Math.floor(Date.now() / 1000);
    writeFileSync(join(home, '.repo-harness', 'quota', 'claude.json'), JSON.stringify({
      observed_at: new Date().toISOString(),
      rate_limits: {
        five_hour: { used_percentage: 10, resets_at: nowSec + 4 * 3600 },
        seven_day: { used_percentage: 30, resets_at: nowSec + 84 * 3600 },
      },
    }));
    const seats = {
      ...FIXED_SEATS,
      routing: { ...FIXED_SEATS.routing, deep: routeList('worker-opus-high', 'worker-astra-medium') },
    };
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({
      agents: { enabled: ['claude', 'codex'], uses: { review: [] } },
      seats,
    }));
    const fakeCli = `#!${process.execPath}
const { basename } = require('node:path');
const id = basename(process.argv[1]);
const args = process.argv.slice(2).join(' ');
if (args === '--version') { console.log(id === 'claude' ? '99.0.0 (Claude Code)' : 'codex-cli 99.0.0'); process.exit(0); }
if (args === 'app-server --help') { console.log('Usage: codex app-server'); process.exit(0); }
if (args === 'auth status --json') { console.log(JSON.stringify({ loggedIn: true, email: 'fixture@example.invalid' })); process.exit(0); }
if (args === 'login status') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (!args.startsWith('-p --input-format stream-json') && args !== 'app-server --listen stdio://' && args !== 'app-server') process.exit(9);
const out = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const method = id === 'claude' ? message.request.subtype : message.method;
  if (method === 'list_models') out({ type: 'control_response', response: { request_id: message.request_id, subtype: 'success', response: { models: [{ value: 'opus' }] } } });
  else if (method === 'initialize') out({ id: message.id, result: {} });
  else if (method === 'model/list') out({ id: message.id, result: { data: [{ model: 'gpt-6.2-sol' }, { model: 'gpt-6.3-astra' }], nextCursor: null } });
  else if (method === 'config/read') out({ id: message.id, result: { config: { model: 'gpt-6.2-sol' } } });
  else if (method === 'account/rateLimits/read') {
    out({ id: message.id, result: { rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 4 * 3600 },
      secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 18 * 3600 },
      credits: { hasCredits: false, unlimited: false, balance: null },
      planType: 'pro',
      rateLimitReachedType: null,
    } } });
  }
});
`;
    writeFileSync(join(bin, 'claude'), fakeCli, { mode: 0o755 });
    writeFileSync(join(bin, 'codex'), fakeCli, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: [bin, '/usr/bin', '/bin'].join(delimiter), TMPDIR: home };
    const fiveUnitPlan = `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
      protocol: 3, kind: 'repo-harness.plan', merge_order: [1, 2, 3, 4, 5], holds: [], seat_limits: { worker: 5 },
    })}\n\`\`\``;
    const launchedRoutes: Array<{ issue: string; seat: string; plannedSeat: string }> = [];
    const result = await runDispatch({
      repo_root: repo,
      repository: 'o/r',
      parent: 100,
      host: { seatTerminals: () => ({ status: 'observed', terminals: [] }) } as unknown as Parameters<typeof runDispatch>[0]['host'],
      launch: async (seat, labels, _cwd, preflight) => {
        launchedRoutes.push({ issue: labels.issue, seat, plannedSeat: preflight.routeClass });
        return { argv: [seat === 'worker-opus-high' ? 'claude' : 'codex'], tab: `#${labels.issue}`, runtime: seat === 'worker-opus-high' ? 'claude' : 'codex' };
      },
      dry_run: false,
      bundle: null,
      gh_runner: routeDispatchGh(Array.from({ length: 5 }, () => 'route:deep'), fiveUnitPlan),
      ports: {
        claudeRepositoryRefusal: () => null,
        startWorktree: issueNumber => ({ path: repo, branch: `feat/issue-${issueNumber}` }),
        comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-1`,
        resolveSpace: () => ({ id: 's1', tabs: [] }),
        placePane: () => ({ tab: 'tb1', terminal: 't1' }),
      },
      env,
    });
    // Both accounts have share left, so the first seat of the route takes the wave.
    expect(result.started.map(entry => entry.seat)).toEqual(Array(5).fill('worker-opus-high'));
    expect(launchedRoutes).toEqual([1, 2, 3, 4, 5].map(issue => ({ issue: String(issue), seat: 'worker-opus-high', plannedSeat: 'deep' })));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('renderDispatchInputDocument renders deterministic, redacted offline dispatch-input with metadata, plan slice, ADRs, verification commands, and filtered comments (#4183)', () => {
  expect(dispatchInputRelativePath(4183)).toBe('.repo-harness/dispatch-input/4183.md');
  expect(DISPATCH_TIME_CEILING_MINUTES).toBe(Math.floor(A12_NO_PR_MS / 60_000));
  expect(DISPATCH_TIME_CEILING_MINUTES).toBe(120);
  expect(dispatchExecutionModeLine('frontend')).toBe(dispatchExecutionModeLine('deep'));
  expect(new Set(['deep', 'normal', 'fast'].map(routeClass => dispatchExecutionModeLine(routeClass as 'deep'))).size).toBe(3);

  expect(matchModuleAdrPaths([
    { path: 'docs/adr/ADR-0006-board.md', content: '---\nschemaVersion: archcontext.adr/v1\nappliesTo:\n  - capability.organization.board\n---\n# ADR-0006\n' },
    { path: 'docs/adr/ADR-0001-other.md', content: '---\nschemaVersion: archcontext.adr/v1\nappliesTo: [capability.runtime-mcp.general-repo-access]\n---\n# ADR-0001\n' },
  ], ['capability.organization.board'])).toEqual(['docs/adr/ADR-0006-board.md']);

  const body = [
    '## Goal',
    'Bundle offline dispatch input.',
    'API_KEY=sk-live-secret-12345678901234567890',
    '```sh',
    'Test: should-be-ignored-inside-fence',
    '```',
    '## Acceptance',
    '- Verify: `bun run check:type && bun run test:files tests/board-dispatch.test.ts`',
  ].join('\n');
  expect(extractIssueVerificationCommands(body)).toEqual([
    'bun run check:type && bun run test:files tests/board-dispatch.test.ts',
  ]);

  const input = {
    parent: 4180,
    lead_issue: 4183,
    bundle_issues: [4183, 4184],
    route_class: 'deep' as const,
    tier: 'medium' as const,
    branch: 'feat/4183-dispatch-input',
    claim_urls: [
      { issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-11' },
      { issue: 4184, url: 'https://github.com/o/r/issues/4184#issuecomment-12' },
    ],
    coordinator: 'https://github.com/o/r/issues/4180#issuecomment-1',
    plan: {
      protocol: 3 as const,
      kind: 'repo-harness.plan' as const,
      merge_order: [4181, [4183, 4184], 4185] as const,
      holds: [{ issue: 4185, reason: 'waits for owner API_TOKEN=hold-secret-999' }],
      seat_limits: { worker: 4 },
    },
    plan_comment_url: 'https://github.com/o/r/issues/4180#issuecomment-2',
    parent_comments: {
      truncated: false,
      comments: [
        {
          url: 'https://github.com/o/r/issues/4180#issuecomment-5',
          created_at: '2026-12-09T01:00:00Z',
          author_association: 'OWNER',
          body: 'repo-harness decision\nRe: parent\nDecision: keep shared helper under src/effects/board\nWhy: reuse review-input guards\nApplies to: #4183',
        },
        {
          url: 'https://github.com/o/r/issues/4180#issuecomment-6',
          created_at: '2026-12-09T01:05:00Z',
          author_association: 'OWNER',
          body: 'repo-harness decision\nRe: parent\nDecision: unrelated\nWhy: other issue\nApplies to: #4185',
        },
      ],
    },
    issues: [
      {
        status: 'observed' as const,
        issue: 4183,
        title: 'Pre-bundle dispatch input',
        body,
        comments: {
          truncated: false,
          comments: [
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-1',
              created_at: '2026-12-09T01:10:00Z',
              author_association: 'OWNER',
              body: 'repo-harness issue claim\nStatus: active\nRole: writer',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-2',
              created_at: '2026-12-09T01:11:00Z',
              author_association: 'MEMBER',
              body: 'repo-harness scope change\nRe: coordinator decision\nChanged: Do -> redact ghp_abcdefghijklmnopqrstuvwxyz123456\nWhy: I1\nAffects: #4183',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-3',
              created_at: '2026-12-09T01:12:00Z',
              author_association: 'OWNER',
              body: 'Bot progress comment that must be excluded',
              performed_via_github_app: { slug: 'github-actions' },
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-4',
              created_at: '2026-12-09T01:13:00Z',
              author_association: 'NONE',
              body: 'Untrusted third-party chatter that must be excluded',
            },
          ],
        },
      },
      { status: 'unavailable' as const, issue: 4184, title: 'Peer issue', reason: 'gh read failed' },
    ],
    adr_paths: ['docs/adr/ADR-0006-board.md'],
  };

  const doc = renderDispatchInputDocument(input);
  expect(doc).toBe(renderDispatchInputDocument(input));
  const [line1, line2, ...restLines] = doc.split('\n');
  expect(line1).toBe(DISPATCH_INPUT_VERSION_MARKER);
  expect(line2).toMatch(/^<!-- repo-harness-dispatch-input:v1 issue=4183 sha256=[0-9a-f]{64} -->$/u);
  expect(isHarnessOwnedDispatchInput(doc, 4183)).toBe(true);
  expect(isHarnessOwnedDispatchInput(doc, 4184)).toBe(false);
  expect(isHarnessOwnedDispatchInput(`${DISPATCH_INPUT_VERSION_MARKER}\n${restLines.join('\n')}`, 4183)).toBe(false);
  expect(isHarnessOwnedDispatchInput(`${line2}\n${restLines.join('\n')}`, 4183)).toBe(false);
  expect(doc).not.toContain('## Current Work Contract');
  expect(doc).toContain('- Lead issue: #4183');
  expect(doc).toContain('- Bundle issues: #4183, #4184');
  expect(doc).toContain('- Route class: deep');
  expect(doc).toContain('- Execution mode: deep');
  expect(doc).toContain('- Time ceiling: 120 min (A12)');
  expect(doc).not.toContain('- Dispatched at:');
  expect(doc).toContain('- Resource posture: use available time to reach verified convergence; do not stop early for handoff unless blocked.');
  expect(doc).toContain('- Tier: medium');
  expect(doc).toContain('- Branch: feat/4183-dispatch-input');
  expect(doc).toContain('https://github.com/o/r/issues/4183#issuecomment-11');
  expect(doc).toContain('- Merge order position: 2 of 3');
  expect(doc).toContain('- Merge order: #4181, **[#4183, #4184]**, #4185');
  expect(doc).toContain('- #4185: waits for owner API_TOKEN=[REDACTED]');
  expect(doc).toContain('keep shared helper under src/effects/board');
  expect(doc).not.toContain('unrelated');
  expect(doc).toContain('- `docs/adr/ADR-0006-board.md`');
  expect(doc).toContain('- #4183: `bun run check:type && bun run test:files tests/board-dispatch.test.ts`');
  expect(doc).toContain('[scope change]');
  expect(doc).toContain('ghp_[REDACTED]');
  expect(doc).toContain('API_KEY=[REDACTED]');
  expect(doc).not.toContain('sk-live-secret-12345678901234567890');
  expect(doc).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  expect(doc).not.toContain('hold-secret-999');
  expect(doc).not.toContain('Bot progress comment');
  expect(doc).not.toContain('Untrusted third-party chatter');
  expect(doc).not.toContain('repo-harness issue claim');
  expect(doc).toContain('unavailable: gh read failed');
});

test('dispatch packet presents the current write-access PM App instruction and targeted changes before historical body', () => {
  const record = (id: number, body: string, association = 'MEMBER') => ({
    url: `https://github.com/o/r/issues/4201#issuecomment-${id}`,
    created_at: `2026-12-09T01:0${id}:00Z`, body, author_association: association,
    author_login: 'rh[bot]', performed_via_github_app: { slug: 'repo-harness' },
  });
  const source = 'https://github.com/o/r/issues/4201';
  const instruction = (goal: string) => renderInstruction({
    work_intent: 'refactor', goal: { text: goal, source },
    limits: [{ text: 'Keep native user settings', source }],
    done_when: [{ text: 'Old implementation is retired', source }, { text: 'Verify: `bun test current.test.ts`', source }, { text: 'Verify: user sees correct page', source }], modules: [],
  });
  const change = (why: string, affects = '#4201') => [
    'repo-harness scope change', 'Re: coordinator decision', 'Changed: confirmed replacement scope',
    `Why: ${why}`, `Affects: ${affects}`,
  ].join('\n');
  const doc = renderDispatchInputDocument({
    lead_issue: 4201, bundle_issues: [4201], parent: 4200, route_class: 'fast', tier: 'medium', branch: 'feat/4201',
    claim_urls: [], adr_paths: [],
    plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4201], holds: [], seat_limits: { worker: 1 } },
    parent_comments: { truncated: false, comments: [
      { ...record(5, change('Parent confirms the retirement')), url: 'https://github.com/o/r/issues/4200#issuecomment-5' },
      { ...record(6, change('Unrelated scope', '#9999')), url: 'https://github.com/o/r/issues/4200#issuecomment-6' },
    ] },
    issues: [{ status: 'observed', issue: 4201, title: 'Replace implementation',
      body: 'Original body suggests an obsolete narrow patch.\n\n- Verify: `bun test stale.test.ts`',
      comments: { truncated: false, comments: [
        record(1, instruction('Superseded goal')), record(2, instruction('Replace the retired implementation')),
        record(3, instruction('Untrusted goal'), 'NONE'), record(4, 'App chatter is not an instruction'),
        { ...record(7, instruction('Cloud-origin goal')), performed_via_github_app: { slug: 'claude' } },
        record(8, 'repo-harness scope change confirmed\nRe: https://github.com/o/r/issues/4200#issuecomment-5'),
      ] },
    }],
  });
  expect(doc.indexOf('## Current Work Contract')).toBeLessThan(doc.indexOf('## Unit Metadata'));
  expect(doc.indexOf('Replace the retired implementation')).toBeLessThan(doc.indexOf('#### Body'));
  expect(doc.indexOf('Parent confirms the retirement')).toBeLessThan(doc.indexOf('#### Body'));
  expect(doc).toContain('Effective observed work intent: refactor');
  expect(doc).toContain('Keep native user settings');
  expect(doc).toContain('Old implementation is retired');
  expect(doc).toContain('issuecomment-2');
  expect(doc).toContain('issuecomment-5');
  expect(doc).toContain('authority is not independently verified');
  expect(doc).not.toContain('Superseded goal');
  expect(doc).not.toContain('Untrusted goal');
  expect(doc).not.toContain('Cloud-origin goal');
  expect(doc).toContain('Observed scope confirmation (worker identity unverified): https://github.com/o/r/issues/4200#issuecomment-5');
  const commands = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
  expect(commands).toContain('bun test current.test.ts');
  expect(commands).not.toContain('bun test stale.test.ts');
  expect(commands).not.toContain('user sees correct page');
  expect(commands).not.toContain('source]');
  expect(doc).not.toContain('App chatter');
  expect(doc).not.toContain('Unrelated scope');
  expect(doc).not.toContain('<=10-file');
  expect(doc).not.toContain('L2 skeleton');
});

test('bundled worker derives each issue contract from sibling and parent scope changes without replacing its own instruction', () => {
  const record = (issue: number, id: number, body: string): BoardCommentV1 => ({
    body, url: `https://github.com/o/r/issues/${issue}#issuecomment-${id}`,
    created_at: `2027-01-01T00:00:0${id}Z`, author_association: 'OWNER',
  });
  const instruction = (issue: number, id: number, work_intent: 'fix' | 'feature', goal: string, modules: string[]) =>
    record(issue, id, renderInstruction({
      work_intent, goal: { text: goal, source: `https://github.com/o/r/issues/${issue}` },
      limits: [], done_when: [], modules,
    }));
  const scope = (issue: number, id: number, affected: number, workIntent: string, modules: string) =>
    record(issue, id, [
      'repo-harness scope change', 'Re: coordinator decision', 'Changed: target intent amended',
      'Why: owner clarification', `Affects: #${affected}`, `Work intent: ${workIntent}`, `Modules: ${modules}`,
    ].join('\n'));
  const doc = renderDispatchInputDocument({
    parent: 9, lead_issue: 10, bundle_issues: [10, 11], route_class: 'deep', tier: 'medium', branch: 'feat/10',
    claim_urls: [], adr_paths: [],
    plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [[10, 11]], holds: [], seat_limits: { worker: 1 } },
    parent_comments: { truncated: false, comments: [scope(9, 4, 11, 'performance', 'capability.parent-target')] },
    issues: [
      { status: 'observed', issue: 10, title: 'Own', body: 'Historical 10', comments: { truncated: false, comments: [
        instruction(10, 1, 'fix', 'Own issue result', ['capability.old-own']),
      ] } },
      { status: 'observed', issue: 11, title: 'Sibling', body: 'Historical 11', comments: { truncated: false, comments: [
        instruction(11, 2, 'feature', 'Sibling result', ['capability.old-sibling']),
        scope(11, 3, 10, 'refactor', 'capability.sibling-target'),
      ] } },
    ],
  });
  const own = doc.slice(doc.indexOf('### Issue #10 — observed PM contract'), doc.indexOf('### Issue #11 — observed PM contract'));
  const sibling = doc.slice(doc.indexOf('### Issue #11 — observed PM contract'), doc.indexOf('## Unit Metadata'));
  expect(own).toContain('Own issue result');
  expect(own).not.toContain('Sibling result');
  expect(own).toContain('Effective observed work intent: refactor');
  expect(own).toContain('Effective observed modules: capability.sibling-target');
  expect(own).toContain('https://github.com/o/r/issues/11#issuecomment-3');
  expect(own).not.toContain('capability.parent-target');
  expect(sibling).toContain('Sibling result');
  expect(sibling).not.toContain('Own issue result');
  expect(sibling).toContain('Effective observed work intent: performance');
  expect(sibling).toContain('Effective observed modules: capability.parent-target');
  expect(sibling).toContain('https://github.com/o/r/issues/9#issuecomment-4');
  expect(sibling).not.toContain('capability.sibling-target');
});

test('dispatch-input maps every RoutingClass value to its execution mode with A12 time ceiling, dispatched_at redaction, resource posture, and SHA-256 ownership integrity', () => {
  const baseInput = {
    parent: 4200,
    lead_issue: 4201,
    bundle_issues: [4201],
    tier: 'medium' as const,
    branch: 'feat/4201-bands',
    claim_urls: [{ issue: 4201, url: 'https://github.com/o/r/issues/4201#issuecomment-1' }],
    plan: { protocol: 3 as const, kind: 'repo-harness.plan' as const, merge_order: [4201], holds: [], seat_limits: { worker: 4 } },
    issues: [{ status: 'observed' as const, issue: 4201, title: 'Band check', body: '## Goal\nCheck band metadata.', comments: { truncated: false, comments: [] } }],
    adr_paths: [],
  };

  const cases = [
    {
      routeClass: 'deep' as const,
      label: 'deep',
      posture: 'use available time to reach verified convergence; do not stop early for handoff unless blocked.',
    },
    {
      routeClass: 'frontend' as const,
      label: 'deep',
      posture: 'use available time to reach verified convergence; do not stop early for handoff unless blocked.',
    },
    {
      routeClass: 'normal' as const,
      label: 'normal',
      posture: 'converge efficiently and verify the intended outcome.',
    },
    {
      routeClass: 'fast' as const,
      label: 'fast',
      posture: 'use focused effort and targeted checks; raise a real blocker if needed.',
    },
  ] as const;

  const expectedCeiling = `${Math.floor(A12_NO_PR_MS / 60_000)} min (A12)`;
  for (const entry of cases) {
    expect(dispatchExecutionModeLine(entry.routeClass), entry.routeClass).toStartWith(`Execution mode: ${entry.label} — `);

    const doc = renderDispatchInputDocument({
      ...baseInput,
      route_class: entry.routeClass,
      dispatched_at: '2026-12-09T03:45:00.000Z',
    });
    expect(isHarnessOwnedDispatchInput(doc, 4201), entry.routeClass).toBe(true);
    expect(doc, entry.routeClass).toContain(`- Route class: ${entry.routeClass}`);
    expect(doc, entry.routeClass).toContain(`- Execution mode: ${entry.label}`);
    expect(doc, entry.routeClass).toContain(`- Time ceiling: ${expectedCeiling}`);
    expect(doc, entry.routeClass).toContain('- Dispatched at: 2026-12-09T03:45:00.000Z');
    expect(doc, entry.routeClass).toContain(`- Resource posture: ${entry.posture}`);
    // Tampering with any budget metadata line breaks SHA-256 ownership integrity.
    expect(isHarnessOwnedDispatchInput(doc.replace('120 min (A12)', '240 min (A12)'), 4201), `${entry.routeClass} ceiling tamper`).toBe(false);
    expect(isHarnessOwnedDispatchInput(doc.replace('2026-12-09T03:45:00.000Z', '2026-12-09T04:00:00.000Z'), 4201), `${entry.routeClass} dispatched_at tamper`).toBe(false);
  }

  // Omitted, null, and whitespace-only dispatched_at omit the line; non-empty values redact secrets and stay single-line.
  for (const absent of [undefined, null, '', '   \n\t  '] as const) {
    const doc = renderDispatchInputDocument({ ...baseInput, route_class: 'frontend', dispatched_at: absent });
    expect(isHarnessOwnedDispatchInput(doc, 4201)).toBe(true);
    expect(doc).not.toContain('- Dispatched at:');
  }
  const secretDoc = renderDispatchInputDocument({
    ...baseInput,
    route_class: 'frontend',
    dispatched_at: '2026-12-09T03:45:00Z\nAPI_TOKEN=dispatch-at-secret-123',
  });
  expect(isHarnessOwnedDispatchInput(secretDoc, 4201)).toBe(true);
  expect(secretDoc).not.toContain('dispatch-at-secret-123');
  expect(secretDoc).toContain('- Dispatched at: 2026-12-09T03:45:00Z API_TOKEN=[REDACTED]');
});

test('executeDispatch writes ignored offline dispatch-input into a real Git worktree, emits tier-aware packets, and fails closed on unsafe paths or dry_run (#4183)', async () => {
  const gitEnv = withoutRepositorySelectingGitEnv();
  const gitIn = (cwd: string, ...args: readonly string[]) => {
    const res = run('git', ['-C', cwd, ...args], cwd, gitEnv);
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  };
  const makeLinkedWorktree = () => {
    const base = mkdtempSync(join(tmpdir(), 'rh-wt-dispatch-input-'));
    const primary = join(base, 'primary');
    const worktree = join(base, 'linked-wt');
    mkdirSync(join(primary, 'docs', 'adr'), { recursive: true });
    writeFileSync(join(primary, 'docs', 'adr', 'ADR-0006-board.md'), '---\nschemaVersion: archcontext.adr/v1\nappliesTo:\n  - capability.organization.board\n---\n# ADR-0006\n');
    writeFileSync(join(primary, 'docs', 'adr', 'ADR-0001-other.md'), '---\nschemaVersion: archcontext.adr/v1\nappliesTo:\n  - capability.runtime-mcp.general-repo-access\n---\n# ADR-0001\n');
    writeFileSync(join(primary, 'src.ts'), 'export const value = 1;\n');
    gitIn(primary, 'init', '-b', 'main');
    gitIn(primary, 'add', '.');
    gitIn(primary, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-m', 'init');
    gitIn(primary, 'worktree', 'add', '-b', 'feat/1', worktree, 'HEAD');
    expect(lstatSync(join(worktree, '.git')).isFile()).toBe(true);
    return { base, primary, worktree };
  };

  // Positive: non-dry-run executeDispatch writes dispatch-input in a real linked worktree, keeps git status clean, and emits tier-aware packets.
  const positive = makeLinkedWorktree();
  try {
    const fixedNow = '2026-12-09T03:45:00.000Z';
    const subIssues = [
      issue(1, { labels: ['route:deep', 'tier:medium', 'module:capability.organization.board'] }),
      issue(3, { labels: ['route:normal', 'tier:medium', 'module:capability.organization.board'] }),
      issue(4, { labels: ['route:fast', 'tier:low'] }),
      issue(5, { labels: ['route:frontend', 'tier:medium'] }),
    ];
    const parentRead = read(subIssues, 4, [1, 2, 3, 4, 5]);
    const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: parentRead });
    const placedTasks: { readonly issue: number; readonly task: string }[] = [];
    const started = await executeDispatch(plan, { ...context, repo_root: positive.primary }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: issueNumber => ({ path: positive.worktree, branch: `feat/${issueNumber}` }),
      comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-100`,
      readIssueDocument: issueNumber => ({
        status: 'observed',
        issue: issueNumber,
        title: `issue ${issueNumber}`,
        labels: issueNumber === 3 ? ['module:capability.organization.board'] : [],
        body: `## Goal\nImplement #${issueNumber}.\n\n## Acceptance\n- Verify: \`bun run test:files tests/board-dispatch.test.ts\``,
        comments: {
          truncated: false,
          comments: [
            ...(issueNumber === 3 ? [{
              url: `https://github.com/o/r/issues/3#issuecomment-51`, created_at: '2026-12-09T01:01:00Z', author_association: 'OWNER',
              performed_via_github_app: { slug: 'repo-harness' },
              body: renderInstruction({ work_intent: 'refactor', goal: { text: 'New module target', source: 'https://github.com/o/r/issues/3' }, limits: [], done_when: [], modules: ['capability.organization.board'] }),
            }, {
              url: 'https://github.com/o/r/issues/3#issuecomment-52', created_at: '2026-12-09T01:02:00Z', author_association: 'OWNER',
              body: 'repo-harness scope change\nRe: coordinator decision\nChanged: target moved\nWhy: architecture decision\nAffects: #3\nModules: capability.runtime-mcp.general-repo-access',
            }] : []),
            {
              url: `https://github.com/o/r/issues/${issueNumber}#issuecomment-50`,
              created_at: '2026-12-09T01:00:00Z',
              author_association: 'OWNER',
              body: 'repo-harness decision\nRe: parent\nDecision: keep demo_secret_token=secret-abc-123 redacted\nWhy: I1\nApplies to: #1',
            },
          ],
        },
      }),
      now: () => new Date(fixedNow),
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: placement => {
        if (placement.command === 'tab.new') {
          const task = String(placement.args.task);
          const match = /#(\d+)/u.exec(task);
          placedTasks.push({ issue: Number(match?.[1]), task });
        }
      },
      launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
    });
    expect(started.map(entry => entry.issue)).toEqual([1, 3, 4, 5]);
    const written1 = readFileSync(join(positive.worktree, dispatchInputRelativePath(1)), 'utf8');
    const [writtenLine1, writtenLine2] = written1.split('\n');
    expect(writtenLine1).toBe(DISPATCH_INPUT_VERSION_MARKER);
    expect(writtenLine2).toMatch(/^<!-- repo-harness-dispatch-input:v1 issue=1 sha256=[0-9a-f]{64} -->$/u);
    expect(isHarnessOwnedDispatchInput(written1, 1)).toBe(true);
    expect(written1).toContain('- Execution mode: deep');
    expect(written1).toContain('- Time ceiling: 120 min (A12)');
    expect(written1).toContain(`- Dispatched at: ${fixedNow}`);
    expect(written1).toContain('- Resource posture: use available time to reach verified convergence; do not stop early for handoff unless blocked.');
    expect(written1).toContain('Implement #1.');
    expect(written1).toContain('https://github.com/o/r/issues/1#issuecomment-100');
    expect(written1).toContain('- Merge order position: 1 of 5');
    expect(written1).toContain('- #2: owner first');
    expect(written1).toContain('- `docs/adr/ADR-0006-board.md`');
    expect(written1).not.toContain('ADR-0001-other.md');
    expect(written1).toContain('demo_secret_token=[REDACTED]');
    expect(written1).not.toContain('secret-abc-123');
    const written3 = readFileSync(join(positive.worktree, dispatchInputRelativePath(3)), 'utf8');
    expect(isHarnessOwnedDispatchInput(written3, 3)).toBe(true);
    expect(written3).toContain('- Execution mode: normal');
    expect(written3).toContain('- `docs/adr/ADR-0001-other.md`');
    expect(written3).not.toContain('ADR-0006-board.md');
    expect(written3).toContain('Effective observed modules: capability.runtime-mcp.general-repo-access');
    expect(written3).toContain('No explicit code-formatted verification commands in the observed PM contract');
    expect(written3).toContain(`- Dispatched at: ${fixedNow}`);
    expect(written3).toContain('- Resource posture: converge efficiently and verify the intended outcome.');
    const written4 = readFileSync(join(positive.worktree, dispatchInputRelativePath(4)), 'utf8');
    expect(isHarnessOwnedDispatchInput(written4, 4)).toBe(true);
    expect(written4).toContain('- Execution mode: fast');
    expect(written4).toContain(`- Dispatched at: ${fixedNow}`);
    expect(written4).toContain('- Resource posture: use focused effort and targeted checks; raise a real blocker if needed.');
    const written5 = readFileSync(join(positive.worktree, dispatchInputRelativePath(5)), 'utf8');
    expect(isHarnessOwnedDispatchInput(written5, 5)).toBe(true);
    expect(written5).toContain('- Execution mode: deep');
    expect(written5).toContain(`- Dispatched at: ${fixedNow}`);
    expect(written5).toContain('- Resource posture: use available time to reach verified convergence; do not stop early for handoff unless blocked.');
    expect(gitIn(positive.worktree, 'status', '--porcelain')).toBe('');
    expect(gitIn(positive.primary, 'status', '--porcelain')).toBe('');

    const byIssue = new Map(placedTasks.map(entry => [entry.issue, entry.task] as const));
    expect(byIssue.get(1)).toContain('Read .repo-harness/dispatch-input/1.md first (online fallback: gh issue view 1 --comments).');
    expect(byIssue.get(1)).toContain(dispatchExecutionModeLine('deep'));
    expect(byIssue.get(3)).toContain('Read .repo-harness/dispatch-input/3.md first (online fallback: gh issue view 3 --comments).');
    expect(byIssue.get(3)).toContain(dispatchExecutionModeLine('normal'));
    expect(byIssue.get(4)).toContain('Read .repo-harness/dispatch-input/4.md first (online fallback: gh issue view 4 --comments).');
    expect(byIssue.get(4)).toContain(dispatchExecutionModeLine('fast'));
    expect(byIssue.get(5)).toContain('Read .repo-harness/dispatch-input/5.md first (online fallback: gh issue view 5 --comments).');
    expect(byIssue.get(5)).toContain(dispatchExecutionModeLine('deep'));

    // Integrity check (I2): unmodified harness-generated file replaces cleanly on retry (also verifying default wall-clock Dispatched at), while user-appended notes fail closed and stay preserved.
    const dispatchFile1 = join(positive.worktree, dispatchInputRelativePath(1));
    await executeDispatch(planOf(['route:deep']), { ...context, repo_root: positive.primary }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: () => ({ path: positive.worktree, branch: 'feat/1' }),
      comment: () => 'https://github.com/o/r/issues/1#issuecomment-101',
      readIssueDocument: () => ({ status: 'observed', issue: 1, title: 'issue 1', body: '## Goal\nUpdated #1.', comments: { truncated: false, comments: [] } }),
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: () => {},
      launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
    });
    const retried1 = readFileSync(dispatchFile1, 'utf8');
    expect(isHarnessOwnedDispatchInput(retried1, 1)).toBe(true);
    expect(retried1).toMatch(/^- Dispatched at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/mu);
    const editedContent = `${retried1}\nUser local note that must survive.\n`;
    writeFileSync(dispatchFile1, editedContent, 'utf8');
    expect(isHarnessOwnedDispatchInput(editedContent, 1)).toBe(false);
    const postedEdited: string[] = [];
    let launchedEdited = false;
    await expect(executeDispatch(planOf(['route:deep']), { ...context, repo_root: positive.primary }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: () => ({ path: positive.worktree, branch: 'feat/1' }),
      comment: (_issue, body) => { postedEdited.push(body); return 'https://github.com/o/r/issues/1#issuecomment-102'; },
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: () => { launchedEdited = true; },
      launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
    })).rejects.toBeInstanceOf(BoardCollectError);
    expect(launchedEdited).toBe(false);
    expect(readFileSync(dispatchFile1, 'utf8')).toBe(editedContent);
    expect(postedEdited[1]).toContain('Claim: https://github.com/o/r/issues/1#issuecomment-102\nStatus: released');
  } finally {
    rmSync(positive.base, { recursive: true, force: true });
  }

  // Negative 1: symlink escaping worktree at .repo-harness/dispatch-input fails closed with BoardCollectError, releases claim, and does not launch.
  const symlinkCase = makeLinkedWorktree();
  try {
    const outside = join(symlinkCase.base, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(symlinkCase.worktree, '.repo-harness'), { recursive: true });
    symlinkSync(outside, join(symlinkCase.worktree, '.repo-harness', 'dispatch-input'));
    const posted: string[] = [];
    let launched = false;
    await expect(executeDispatch(planOf(['route:deep']), { ...context, repo_root: symlinkCase.primary }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: () => ({ path: symlinkCase.worktree, branch: 'feat/1' }),
      comment: (_issue, body) => { posted.push(body); return 'https://github.com/o/r/issues/1#issuecomment-1'; },
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: () => { launched = true; },
      launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
    })).rejects.toBeInstanceOf(BoardCollectError);
    expect(launched).toBe(false);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toContain('Claim: https://github.com/o/r/issues/1#issuecomment-1\nStatus: released');
  } finally {
    rmSync(symlinkCase.base, { recursive: true, force: true });
  }

  // Negative 2: pre-existing non-harness file (including version-marker-only without valid SHA-256 header) fails closed with BoardCollectError, releases claim, and does not launch.
  const collisionCase = makeLinkedWorktree();
  try {
    const target = join(collisionCase.worktree, dispatchInputRelativePath(1));
    mkdirSync(join(collisionCase.worktree, '.repo-harness', 'dispatch-input'), { recursive: true });
    for (const [label, seed] of [
      ['plain user notes', '# user-owned local notes\n'],
      ['version marker without SHA-256 header', `${DISPATCH_INPUT_VERSION_MARKER}\n# user-owned local notes\n`],
      ['SHA-256 header without version marker', `${withDispatchInputOwnershipMarker(1, '# stale\n').split('\n').slice(1).join('\n')}`],
    ] as const) {
      writeFileSync(target, seed, 'utf8');
      const posted: string[] = [];
      let launched = false;
      await expect(executeDispatch(planOf(['route:deep']), { ...context, repo_root: collisionCase.primary }, {
        claudeRepositoryRefusal: () => null,
        startWorktree: () => ({ path: collisionCase.worktree, branch: 'feat/1' }),
        comment: (_issue, body) => { posted.push(body); return 'https://github.com/o/r/issues/1#issuecomment-2'; },
        resolveSpace: () => ({ id: 's1', tabs: [] }),
        placePane: () => { launched = true; },
        launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
      }), label).rejects.toBeInstanceOf(BoardCollectError);
      expect(launched, label).toBe(false);
      expect(readFileSync(target, 'utf8'), label).toBe(seed);
      expect(posted, label).toHaveLength(2);
      expect(posted[1], label).toContain('Claim: https://github.com/o/r/issues/1#issuecomment-2\nStatus: released');
    }
  } finally {
    rmSync(collisionCase.base, { recursive: true, force: true });
  }

  // Negative 3: tracked file collision at .repo-harness/dispatch-input/<leadIssue>.md fails closed with BoardCollectError, releases claim, and does not launch.
  const trackedCase = makeLinkedWorktree();
  try {
    const target = join(trackedCase.worktree, dispatchInputRelativePath(1));
    mkdirSync(join(trackedCase.worktree, '.repo-harness', 'dispatch-input'), { recursive: true });
    writeFileSync(target, withDispatchInputOwnershipMarker(1, 'tracked\n'), 'utf8');
    gitIn(trackedCase.worktree, 'add', '-f', dispatchInputRelativePath(1));
    const posted: string[] = [];
    let launched = false;
    await expect(executeDispatch(planOf(['route:deep']), { ...context, repo_root: trackedCase.primary }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: () => ({ path: trackedCase.worktree, branch: 'feat/1' }),
      comment: (_issue, body) => { posted.push(body); return 'https://github.com/o/r/issues/1#issuecomment-3'; },
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: () => { launched = true; },
      launch: async () => ({ argv: ['agent'], tab: '#1', runtime: 'claude' }),
    })).rejects.toBeInstanceOf(BoardCollectError);
    expect(launched).toBe(false);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toContain('Claim: https://github.com/o/r/issues/1#issuecomment-3\nStatus: released');
  } finally {
    rmSync(trackedCase.base, { recursive: true, force: true });
  }

  // Negative 4: dry_run: true writes no .repo-harness/dispatch-input/ directory or file.
  const dryCase = makeLinkedWorktree();
  try {
    const started = await executeDispatch(planOf(['route:deep']), { ...context, repo_root: dryCase.primary, dry_run: true }, {
      claudeRepositoryRefusal: () => null,
      startWorktree: () => ({ path: dryCase.worktree, branch: 'feat/1' }),
      comment: () => { throw new Error('dry_run must not comment'); },
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: () => { throw new Error('dry_run must not placePane'); },
      launch: async () => { throw new Error('dry_run must not launch'); },
    });
    expect(started).toEqual([]);
    expect(existsSync(join(dryCase.worktree, '.repo-harness', 'dispatch-input'))).toBe(false);
    expect(existsSync(join(dryCase.worktree, dispatchInputRelativePath(1)))).toBe(false);
  } finally {
    rmSync(dryCase.base, { recursive: true, force: true });
  }
});

test('dispatch-input delegates secret redaction exclusively to canonical redactReviewInputText across body, verification, comments, parent decisions, and holds (#4183)', async () => {
  const capturedDocs: string[] = [];
  const bundlePlanComment = comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify({
    protocol: 3,
    kind: 'repo-harness.plan',
    merge_order: [[101, 102], 103],
    holds: [{ issue: 103, reason: 'waits for API_TOKEN="hold-dummy" confirmation' }],
    seat_limits: { worker: 2 },
  })}\n\`\`\``);
  const bundleParent: BoardParentReadV1 = {
    repository: { database_id: 1, name_with_owner: 'o/r', default_branch: 'main' },
    parent: {
      number: 100,
      title: 'parent',
      url: '',
      state: 'open',
      labels: [],
      milestone: null,
      comments: { truncated: false, comments: [coordinator, bundlePlanComment] },
    },
    sub_issues: [
      issue(101, { labels: ['route:deep', 'tier:medium', 'module:capability.organization.board'] }),
      issue(102, { labels: ['route:deep', 'tier:medium', 'module:capability.organization.board'] }),
      issue(103, { labels: ['route:deep', 'tier:medium', 'module:capability.organization.board'] }),
    ],
    repair_candidates: [],
  };
  const plan = planDispatch({ seats: FIXED_SEATS, quota: NORMAL, terminals: [], parent: bundleParent });
  const parentDecisionBody = [
    'repo-harness decision',
    'Re: parent',
    'Decision: reject machine example.invalid login alice password synthetic-parent-netrc and Authorization: Bearer parent-bearer-secret',
    'Why: I1 redaction parity',
    'Applies to: #101, #102',
  ].join('\n');
  const parentComments = {
    truncated: false,
    comments: [
      {
        url: 'https://github.com/o/r/issues/10#issuecomment-801',
        created_at: '2026-12-09T01:00:00Z',
        author_association: 'OWNER',
        body: parentDecisionBody,
      },
    ],
  };
  const childCommentBody = [
    'Note with .netrc stanza:',
    'machine example.invalid',
    'login alice',
    'password synthetic-child-netrc',
    '',
    'Set API_TOKEN="comment-dummy"',
    '',
    'Trailing comment paragraph stays intact.',
  ].join('\n');
  const issue101CurlCmd = 'curl -u alice:curl-secret https://example.invalid';
  const issue101VerifyCmd = 'API_TOKEN="dummy" bun run check:type';
  const issue101Body = [
    '## Goal',
    'First bundled child body text.',
    'machine example.invalid login alice password synthetic-body-netrc',
    'Token literal: ghp_abcdefghijklmnopqrstuvwxyz123456',
    '',
    '## Acceptance',
    `- Test: \`${issue101CurlCmd}\``,
    `- Verify: \`${issue101VerifyCmd}\``,
  ].join('\n');

  const started = await executeDispatch(plan, { ...context, parent_comments: parentComments }, {
    claudeRepositoryRefusal: () => null,
    startWorktree: issueNumber => ({ path: `/tmp/wt-${issueNumber}`, branch: `feat/${issueNumber}` }),
    comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-200`,
    readIssueDocument: issueNumber => (
      issueNumber === 101
        ? {
          status: 'observed',
          issue: 101,
          title: 'First bundled child',
          body: issue101Body,
          comments: {
            truncated: false,
            comments: [
              {
                url: 'https://github.com/o/r/issues/101#issuecomment-901',
                created_at: '2026-12-09T01:05:00Z',
                author_association: 'OWNER',
                body: childCommentBody,
              },
            ],
          },
        }
        : {
          status: 'observed',
          issue: 102,
          title: 'Second bundled child',
          body: '## Goal\nSecond bundled child body text.\n\n## Acceptance\n- Verify: `bun run check:state-boundaries`',
          comments: { truncated: false, comments: [] },
        }
    ),
    writeDispatchInputFile: (_worktreePath, leadIssue, content) => {
      capturedDocs.push(content);
      return `/tmp/wt-${leadIssue}/.repo-harness/dispatch-input/${leadIssue}.md`;
    },
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => {},
    launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
  });

  expect(started.map(entry => entry.issue)).toEqual([101, 102]);
  expect(capturedDocs).toHaveLength(1);
  const doc = capturedDocs[0]!;
  expect(isHarnessOwnedDispatchInput(doc, 101)).toBe(true);
  for (const secret of [
    'synthetic-body-netrc',
    'synthetic-child-netrc',
    'synthetic-parent-netrc',
    'parent-bearer-secret',
    'ghp_abcdefghijklmnopqrstuvwxyz123456',
    'curl-secret',
    '"dummy"',
    'hold-dummy',
    'comment-dummy',
  ]) {
    expect(doc).not.toContain(secret);
  }
  // Exact parity with canonical `redactReviewInputText` per source field, with field isolation preserving bundled siblings.
  expect(doc).toContain(`- #103: ${redactReviewInputText('waits for API_TOKEN="hold-dummy" confirmation')}`);
  expect(doc).toContain(`- #101: \`${redactReviewInputText(issue101CurlCmd).trim()}\``);
  expect(doc).toContain('API_TOKEN=[REDACTED]');
  expect(doc).toContain('- #102: `bun run check:state-boundaries`');
  expect(doc).toContain(redactReviewInputText(issue101Body).trim());
  expect(doc).toContain('machine example.invalid login alice password [REDACTED]');
  expect(doc).toContain('Authorization: [REDACTED]');
  expect(doc).toContain('ghp_[REDACTED]');
  expect(doc).toContain('Set API_TOKEN=[REDACTED]');
  expect(doc).toContain('Trailing comment paragraph stays intact.');
  expect(doc).toContain('## Bundle Issues');
  expect(doc).toContain('### Issue #101: First bundled child');
  expect(doc).toContain('### Issue #102: Second bundled child');
  expect(doc).toContain('Second bundled child body text.');
  expect(doc).toContain('Why: I1 redaction parity');
});

test('dispatch-input validates comment authority, AST verification extraction with globs, and YAML ADR frontmatter (#4183)', () => {
  // Quoted appliesTo keys and multiline flow lists parse identically to YAML frontmatter.
  const quotedKeyAdr = '---\nschemaVersion: archcontext.adr/v1\n"appliesTo":\n  - capability.organization.board\n---\n# Quoted\n';
  const multilineFlowAdr = [
    '---',
    'schemaVersion: archcontext.adr/v1',
    "'appliesTo': [",
    '  capability.organization.board,',
    '  capability.verification.evals-checks',
    ']',
    '---',
    '# Flow',
  ].join('\n');
  const invalidScalarAdr = '---\nschemaVersion: archcontext.adr/v1\nappliesTo: capability.organization.board\n---\n# Invalid\n';
  expect(extractAdrAppliesTo(quotedKeyAdr)).toEqual(['capability.organization.board']);
  expect(extractAdrAppliesTo(multilineFlowAdr)).toEqual(['capability.organization.board', 'capability.verification.evals-checks']);
  expect(extractAdrAppliesTo(invalidScalarAdr)).toEqual([]);
  expect(matchModuleAdrPaths([
    { path: 'docs/adr/ADR-0010-quoted.md', content: quotedKeyAdr },
    { path: 'docs/adr/ADR-0011-flow.md', content: multilineFlowAdr },
    { path: 'docs/adr/ADR-0012-scalar.md', content: invalidScalarAdr },
  ], ['capability.organization.board'])).toEqual([
    'docs/adr/ADR-0010-quoted.md',
    'docs/adr/ADR-0011-flow.md',
  ]);

  // AST verification extraction: label + fenced shell block extracted, unquoted shell globs preserved, list-nested fences and HTML comments ignored.
  expect(extractIssueVerificationCommands([
    '- Verify: bun test tests/unit/*.test.ts tests/cli/*.test.ts',
    '- **Verify:** bun test tests/**/*.test.ts src/**/*.ts',
    '- Test: bun test tests/unit/_a_ _b_',
  ].join('\n'))).toEqual([
    'bun test tests/unit/*.test.ts tests/cli/*.test.ts',
    'bun test tests/**/*.test.ts src/**/*.ts',
    'bun test tests/unit/_a_ _b_',
  ]);

  const mdBody = [
    '<!--',
    'Test: fake-in-html-comment',
    '-->',
    '<!-- Verify: fake-inline-html -->',
    '- Example log:',
    '',
    '  ```text',
    '  Test: fake-in-list-fence',
    '  Verify: also-fake-in-list-fence',
    '  ```',
    '',
    'Test:',
    '',
    '```bash',
    'bun run check:type',
    '```',
    '',
    '- **Verify:**',
    '  ```sh',
    '  bun run test:files tests/board-dispatch.test.ts',
    '  ```',
    '- Verify: bun test tests/unit/*.test.ts tests/cli/*.test.ts',
  ].join('\n');
  expect(extractIssueVerificationCommands(mdBody)).toEqual([
    'bun run check:type',
    'bun run test:files tests/board-dispatch.test.ts',
    'bun test tests/unit/*.test.ts tests/cli/*.test.ts',
  ]);

  // Validate child decision/scope-change fields + bundle coverage and mark unverified authority. A decision of a retired advisor seat reads as an unverified decision.
  const doc = renderDispatchInputDocument({
    parent: 4180,
    lead_issue: 4183,
    bundle_issues: [4183],
    route_class: 'deep',
    tier: 'medium',
    branch: 'feat/4183',
    claim_urls: [{ issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-1' }],
    coordinator: 'https://github.com/o/r/issues/4180#issuecomment-1',
    plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4183], holds: [], seat_limits: { worker: 4 } },
    parent_comments: {
      truncated: false,
      comments: [
        {
          url: 'https://github.com/o/r/issues/4180#issuecomment-20',
          created_at: '2026-12-09T01:00:00Z',
          author_association: 'OWNER',
          body: 'repo-harness decision\nRe: parent\nDecision: advisor proposed split\nWhy: waiting for coordinator\nApplies to: #4183\nSeat: advisor t62a',
        },
        {
          url: 'https://github.com/o/r/issues/4180#issuecomment-21',
          created_at: '2026-12-09T01:01:00Z',
          author_association: 'OWNER',
          performed_via_github_app: { slug: 'repo-harness' },
          body: 'repo-harness decision\nRe: parent\nDecision: keep single helper\nWhy: reuse guards\nApplies to: #4183',
        },
      ],
    },
    issues: [
      {
        status: 'observed',
        issue: 4183,
        title: 'Authority checks',
        body: mdBody,
        comments: {
          truncated: false,
          comments: [
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-30',
              created_at: '2026-12-09T01:02:00Z',
              author_association: 'OWNER',
              body: 'repo-harness decision\nRe: parent\nDecision: advisor child proposal\nWhy: advisory only\nApplies to: #4183\nSeat: advisor t62a',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-31',
              created_at: '2026-12-09T01:03:00Z',
              author_association: 'OWNER',
              body: 'repo-harness decision\nDecision: missing required Re/Why/Applies to',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-32',
              created_at: '2026-12-09T01:04:00Z',
              author_association: 'OWNER',
              body: 'repo-harness decision\nRe: parent\nDecision: unrelated bundle\nWhy: wrong issue\nApplies to: #9999',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-33',
              created_at: '2026-12-09T01:05:00Z',
              author_association: 'OWNER',
              body: 'repo-harness scope change\nDelta: malformed without protocol fields',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-34',
              created_at: '2026-12-09T01:06:00Z',
              author_association: 'OWNER',
              body: 'repo-harness scope change\nRe: coordinator decision\nChanged: Do -> other issue\nWhy: unrelated\nAffects: #9999',
            },
            {
              url: 'https://github.com/o/r/issues/4183#issuecomment-35',
              created_at: '2026-12-09T01:07:00Z',
              author_association: 'OWNER',
              performed_via_github_app: { slug: 'repo-harness' },
              body: 'repo-harness scope change\nRe: coordinator decision\nChanged: Do -> narrow scope\nWhy: verified\nAffects: #4183',
            },
          ],
        },
      },
    ],
    adr_paths: [],
  });

  expect(doc).toContain('- [decision] [coordinator authority unverified] 2026-12-09T01:00:00Z (https://github.com/o/r/issues/4180#issuecomment-20)');
  expect(doc).toContain('- [decision] [coordinator authority unverified] 2026-12-09T01:01:00Z (https://github.com/o/r/issues/4180#issuecomment-21)');
  expect(doc).toContain('- [decision] [coordinator authority unverified] 2026-12-09T01:02:00Z (https://github.com/o/r/issues/4183#issuecomment-30)');
  expect(doc).toContain('- [scope change] [coordinator authority unverified] 2026-12-09T01:07:00Z (https://github.com/o/r/issues/4183#issuecomment-35)');
  expect(doc).not.toContain('missing required Re/Why/Applies to');
  expect(doc).not.toContain('unrelated bundle');
  expect(doc).not.toContain('malformed without protocol fields');
  expect(doc).not.toContain('Do -> other issue');

  const verifySection = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
  expect(verifySection).toContain('- #4183: `bun run check:type`');
  expect(verifySection).toContain('- #4183: `bun run test:files tests/board-dispatch.test.ts`');
  expect(verifySection).toContain('- #4183: `bun test tests/unit/*.test.ts tests/cli/*.test.ts`');
  expect(verifySection).not.toContain('tests/unit/.test.ts');
  expect(verifySection).not.toContain('fake-in-html-comment');
  expect(verifySection).not.toContain('fake-in-list-fence');
});

test('dispatch-input extracts verification commands from the redacted issue body so split code spans preserve credential context (#4183 R1 P1-verification-credential-context)', () => {
  const splitCases: readonly (readonly [string, string])[] = [
    ['adjacent 2-span assignment trigger', '- Test: `API_TOKEN=` `fixture-secret ./verify.sh`'],
    ['adjacent 3-span assignment', '- Test: `API_TOKEN=` `fixture-secret` `./verify.sh`'],
    ['semicolon-separated assignment', '- Test: `API_TOKEN=`; `fixture-secret`; `./verify.sh`'],
    ['HTML-comment-separated assignment (tight)', '- Test: `API_TOKEN=`<!-- split -->`fixture-secret` `./verify.sh`'],
    ['HTML-comment-separated assignment (multiline)', '- Test: `API_TOKEN=`<!--\nsplit\n-->`fixture-secret` `./verify.sh`'],
    ['HTML-comment-separated assignment (spaced)', '- Test: `API_TOKEN=` <!-- split --> `fixture-secret`'],
    ['adjacent Authorization Bearer', '- Test: `Authorization:` `Bearer fixture-secret`'],
    ['adjacent Authorization: Bearer split before token', '- Test: `Authorization: Bearer` `fixture-secret`'],
    ['adjacent Authorization Basic', '- Test: `Authorization:` `Basic fixture-secret`'],
    ['semicolon-separated Authorization', '- Test: `Authorization:`; `Bearer fixture-secret`'],
    ['HTML-comment-separated Authorization', '- Test: `Authorization:`<!-- split -->`Bearer fixture-secret`'],
    ['Markdown-escaped assignment redacted after AST unescaping', '- Test: API\\_TOKEN=fixture-secret'],
  ];

  for (const [label, line] of splitCases) {
    const doc = renderDispatchInputDocument({
      parent: 4180,
      lead_issue: 4183,
      bundle_issues: [4183],
      route_class: 'deep',
      tier: 'medium',
      branch: 'feat/4183',
      claim_urls: [{ issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4183], holds: [], seat_limits: { worker: 4 } },
      issues: [{
        status: 'observed',
        issue: 4183,
        title: label,
        body: `## Acceptance\n${line}`,
        comments: { truncated: false, comments: [] },
      }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(doc, 4183), label).toBe(true);
    const verifySection = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
    const bodySection = doc.slice(doc.indexOf('#### Body'));
    expect(doc, `${label} leaked credential`).not.toContain('fixture-secret');
    expect(verifySection, `${label} Verification Commands missing [REDACTED]`).toContain('[REDACTED]');
    expect(bodySection, `${label} Body missing [REDACTED]`).toContain('[REDACTED]');
  }
});

test('dispatch-input preserves later verification commands after earlier empty assignments while redacting split-span credentials (#4183 R2 P1-redaction-drops-verification-command)', async () => {
  // Exact Round-2 trigger end-to-end through executeDispatch on a fast-route child issue.
  const triggerBody = [
    '## Environment',
    '',
    '```sh',
    'API_TOKEN=',
    '```',
    '',
    '## Verification',
    '',
    '- Test: `bun run check:type`',
  ].join('\n');
  const captured: string[] = [];
  const started = await executeDispatch(planOf(['route:normal']), context, {
    claudeRepositoryRefusal: () => null,
    startWorktree: issueNumber => ({ path: `/tmp/wt-${issueNumber}`, branch: `feat/${issueNumber}` }),
    comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-400`,
    readIssueDocument: issueNumber => ({
      status: 'observed',
      issue: issueNumber,
      title: 'Fast child with empty fenced assignment',
      body: triggerBody,
      comments: { truncated: false, comments: [] },
    }),
    writeDispatchInputFile: (_worktreePath, leadIssue, content) => {
      captured.push(content);
      return `/tmp/wt-${leadIssue}/.repo-harness/dispatch-input/${leadIssue}.md`;
    },
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => {},
    launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
  });
  expect(started.map(entry => entry.issue)).toEqual([1]);
  expect(captured).toHaveLength(1);
  const endToEndDoc = captured[0]!;
  expect(isHarnessOwnedDispatchInput(endToEndDoc, 1)).toBe(true);
  const endToEndVerify = endToEndDoc.slice(endToEndDoc.indexOf('## Verification Commands'), endToEndDoc.indexOf('## Bundle Issues'));
  const endToEndBody = endToEndDoc.slice(endToEndDoc.indexOf('#### Body'));
  expect(endToEndVerify).toContain('- #1: `bun run check:type`');
  expect(endToEndVerify).not.toContain('None declared in issue body.');
  expect(endToEndBody).toContain('bun run check:type');
  expect(endToEndBody).toContain('```sh\nAPI_TOKEN=\n```');

  // Siblings: tilde fence, inline empty assignment, fenced verification block, bold labels, and combined split-span credential.
  const siblingCases: readonly (readonly [string, string, readonly string[], readonly string[], readonly string[]])[] = [
    [
      'tilde fenced empty assignment before Test',
      '## Environment\n\n~~~sh\nAPI_TOKEN=\n~~~\n\n## Verification\n\n- Test: `bun run check:type`',
      ['- #4183: `bun run check:type`'],
      ['bun run check:type', '~~~sh\nAPI_TOKEN=\n~~~'],
      ['None declared in issue body.'],
    ],
    [
      'inline empty assignment before Test',
      'Set `PASSWORD=` locally.\n\n## Verification\n\n- Test: `bun run check:type`',
      ['- #4183: `bun run check:type`'],
      ['bun run check:type'],
      ['None declared in issue body.'],
    ],
    [
      'fenced empty assignment before bare Test: fenced block',
      '## Environment\n\n```sh\nAPI_TOKEN=\n```\n\n## Verification\n\nTest:\n\n```sh\nbun run check:type\n```',
      ['- #4183: `bun run check:type`'],
      ['bun run check:type'],
      ['None declared in issue body.'],
    ],
    [
      'same-paragraph empty assignment before Verify',
      'Set `PASSWORD=` locally.\nVerify: `bun run check:type`',
      ['- #4183: `bun run check:type`'],
      ['bun run check:type'],
      ['None declared in issue body.'],
    ],
    [
      'bold Verify labels after fenced empty assignment',
      '```sh\nAPI_TOKEN=\n```\n\n- **Verify:** `bun run check:type`\n- **Verify**: `bun run check:cli-manifest`',
      ['- #4183: `bun run check:type`', '- #4183: `bun run check:cli-manifest`'],
      ['bun run check:type', 'bun run check:cli-manifest'],
      ['None declared in issue body.'],
    ],
    [
      'fenced empty assignment + clean Verify + split-span secret together',
      '```sh\nAPI_TOKEN=\n```\n\n- Verify: `bun run check:type`\n- Test: `API_TOKEN=` `fixture-secret ./verify.sh`',
      ['- #4183: `bun run check:type`', '[REDACTED]'],
      ['bun run check:type', '[REDACTED]'],
      ['fixture-secret', 'None declared in issue body.'],
    ],
  ];
  for (const [label, body, mustContainVerify, mustContainBody, mustNotContainDoc] of siblingCases) {
    const doc = renderDispatchInputDocument({
      parent: 4180,
      lead_issue: 4183,
      bundle_issues: [4183],
      route_class: 'normal',
      tier: 'medium',
      branch: 'feat/4183',
      claim_urls: [{ issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4183], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4183, title: label, body, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(doc, 4183), label).toBe(true);
    const verifySection = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
    const bodySection = doc.slice(doc.indexOf('#### Body'));
    for (const expected of mustContainVerify) expect(verifySection, `${label} Verify missing ${expected}`).toContain(expected);
    for (const expected of mustContainBody) expect(bodySection, `${label} Body missing ${expected}`).toContain(expected);
    for (const forbidden of mustNotContainDoc) expect(doc, `${label} leaked ${forbidden}`).not.toContain(forbidden);
  }
});

test('dispatch-input never restores values covered by enclosing YAML block scalar redaction across Body and Verification Commands (#4183 R3 P1-verification-restores-redacted-value)', async () => {
  // Exact Round-3 trigger end-to-end through executeDispatch, combined with R1 split-span and R2 fenced empty assignment.
  const combinedBody = [
    '## Environment',
    '',
    '```sh',
    'API_TOKEN=',
    '```',
    '',
    'DATABASE_URL: |',
    '  Test: `./verify.sh --value demo-placeholder`',
    '',
    '```yaml',
    'API_SECRET: |',
    '  Test: `./verify.sh --value yaml-fence-placeholder`',
    '```',
    '',
    '## Verification',
    '',
    '- Test: `bun run check:type`',
    '- Test: `API_TOKEN=` `split-span-placeholder` `./verify.sh`',
  ].join('\n');
  const captured: string[] = [];
  const started = await executeDispatch(planOf(['route:normal']), context, {
    claudeRepositoryRefusal: () => null,
    startWorktree: issueNumber => ({ path: `/tmp/wt-${issueNumber}`, branch: `feat/${issueNumber}` }),
    comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-500`,
    readIssueDocument: issueNumber => ({
      status: 'observed',
      issue: issueNumber,
      title: 'Combined R1/R2/R3 redaction regression',
      body: combinedBody,
      comments: { truncated: false, comments: [] },
    }),
    writeDispatchInputFile: (_worktreePath, leadIssue, content) => {
      captured.push(content);
      return `/tmp/wt-${leadIssue}/.repo-harness/dispatch-input/${leadIssue}.md`;
    },
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => {},
    launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
  });
  expect(started.map(entry => entry.issue)).toEqual([1]);
  expect(captured).toHaveLength(1);
  const endToEndDoc = captured[0]!;
  expect(isHarnessOwnedDispatchInput(endToEndDoc, 1)).toBe(true);
  const endToEndVerify = endToEndDoc.slice(endToEndDoc.indexOf('## Verification Commands'), endToEndDoc.indexOf('## Bundle Issues'));
  const endToEndBody = endToEndDoc.slice(endToEndDoc.indexOf('#### Body'));
  for (const secret of ['demo-placeholder', 'yaml-fence-placeholder', 'split-span-placeholder']) {
    expect(endToEndDoc, `end-to-end doc leaked ${secret}`).not.toContain(secret);
    expect(endToEndVerify, `end-to-end Verify leaked ${secret}`).not.toContain(secret);
    expect(endToEndBody, `end-to-end Body leaked ${secret}`).not.toContain(secret);
  }
  expect(endToEndVerify).toContain('- #1: `bun run check:type`');
  expect(endToEndBody).toContain('bun run check:type');
  expect(endToEndBody).toContain('DATABASE_URL: [REDACTED]');
  expect(endToEndBody).toContain('API_SECRET: [REDACTED]');

  // Standalone enclosing YAML block scalar cases: exact prose trigger, fenced yaml block scalar, and indented `#` comment inside YAML block scalar.
  const yamlCases: readonly (readonly [string, string])[] = [
    ['exact Round-3 prose YAML block scalar', 'DATABASE_URL: |\n  Test: `./verify.sh --value demo-placeholder`'],
    ['fenced yaml block scalar', '```yaml\nDATABASE_URL: |\n  Test: `./verify.sh --value demo-placeholder`\n```'],
    ['prose YAML block scalar with indented # line', 'DATABASE_URL: |\n  # comment inside scalar\n  Test: `./verify.sh --value demo-placeholder`'],
  ];
  for (const [label, body] of yamlCases) {
    const doc = renderDispatchInputDocument({
      parent: 4180,
      lead_issue: 4183,
      bundle_issues: [4183],
      route_class: 'deep',
      tier: 'medium',
      branch: 'feat/4183',
      claim_urls: [{ issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4183], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4183, title: label, body, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(doc, 4183), label).toBe(true);
    const verifySection = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
    const bodySection = doc.slice(doc.indexOf('#### Body'));
    expect(doc, `${label} leaked demo-placeholder`).not.toContain('demo-placeholder');
    expect(verifySection, `${label} should not restore redacted YAML scalar`).toContain('None declared in issue body.');
    expect(bodySection, `${label} Body missing DATABASE_URL: [REDACTED]`).toContain('DATABASE_URL: [REDACTED]');
  }
});

test('dispatch-input preserves canonical multiline secret context across Markdown fences and ATX headings (#4183 P1-markdown-splitting-leaks-credentials)', async () => {
  // Exact Round-1 trigger on PR #4215 end-to-end through executeDispatch.
  const triggerBody = 'API_SECRET: |\n  ~~~text\n  synthetic-fixture-value\n  ~~~';
  const captured: string[] = [];
  const started = await executeDispatch(planOf(['route:deep']), context, {
    claudeRepositoryRefusal: () => null,
    startWorktree: issueNumber => ({ path: `/tmp/wt-${issueNumber}`, branch: `feat/${issueNumber}` }),
    comment: issueNumber => `https://github.com/o/r/issues/${issueNumber}#issuecomment-600`,
    readIssueDocument: issueNumber => ({
      status: 'observed',
      issue: issueNumber,
      title: 'YAML scalar containing tilde fence',
      body: triggerBody,
      comments: { truncated: false, comments: [] },
    }),
    writeDispatchInputFile: (_worktreePath, leadIssue, content) => {
      captured.push(content);
      return `/tmp/wt-${leadIssue}/.repo-harness/dispatch-input/${leadIssue}.md`;
    },
    resolveSpace: () => ({ id: 's1', tabs: [] }),
    placePane: () => {},
    launch: async () => ({ argv: ['agent'], tab: 'tab', runtime: 'claude' }),
  });
  expect(started.map(entry => entry.issue)).toEqual([1]);
  expect(captured).toHaveLength(1);
  const triggerDoc = captured[0]!;
  expect(isHarnessOwnedDispatchInput(triggerDoc, 1)).toBe(true);
  expect(triggerDoc).not.toContain('synthetic-fixture-value');
  expect(triggerDoc).toContain('API_SECRET: [REDACTED]');

  // Table-driven regression across YAML literal/folded/anchored/tagged scalars, indented/unindented next-line values,
  // single/double/backtick-quoted multiline values spanning ATX headings or fences, open-fence YAML scalars,
  // unclosed quotes inside fences, PEM blocks across fences, and subsequent real empty-assignment fences.
  const leakCases: readonly (readonly [string, string, readonly string[]])[] = [
    ['literal YAML scalar with backtick fence', 'API_SECRET: |\n  ```text\n  synthetic-fixture-value\n  ```', ['API_SECRET: [REDACTED]']],
    ['literal YAML scalar with tilde fence + Test line', 'API_SECRET: |\n  ~~~text\n  Test: `./verify.sh --value synthetic-fixture-value`\n  ~~~', ['API_SECRET: [REDACTED]']],
    ['literal YAML scalar with empty fence before Test line', 'DATABASE_URL: |\n  ```sh\n  ```\n  Test: `./verify.sh --value synthetic-fixture-value`', ['DATABASE_URL: [REDACTED]']],
    ['folded YAML scalar with backtick fence', 'API_SECRET: >\n  ```text\n  synthetic-fixture-value\n  ```', ['API_SECRET: [REDACTED]']],
    ['anchored YAML scalar with tilde fence', 'API_SECRET: &a |\n  ~~~text\n  synthetic-fixture-value\n  ~~~', ['API_SECRET: [REDACTED]']],
    ['tagged YAML scalar with backtick fence', 'API_SECRET: !secret |\n  ```text\n  synthetic-fixture-value\n  ```', ['API_SECRET: [REDACTED]']],
    ['YAML scalar with blank line before indented tilde fence', 'API_SECRET: |\n  line1\n\n  ~~~text\n  synthetic-fixture-value\n  ~~~', ['API_SECRET: [REDACTED]']],
    ['indented next-line value with tilde fence', 'API_SECRET=\n  ~~~text\n  synthetic-fixture-value\n  ~~~', ['[REDACTED]']],
    ['indented next-line value with backtick fence', 'API_SECRET:\n  ```text\n  synthetic-fixture-value\n  ```', ['[REDACTED]']],
    ['indented next-line value after first line with backtick fence', 'API_SECRET=\n  first-line\n  ```text\n  synthetic-fixture-value\n  ```', ['[REDACTED]']],
    ['unindented next-line value with backtick fence', 'API_SECRET=\n```text\nsynthetic-fixture-value\n```', ['[REDACTED]']],
    ['double-quoted multiline across ATX heading with Test line', 'API_SECRET="line1\n## Verification\nTest: `./verify.sh --value synthetic-fixture-value`"', ['API_SECRET=[REDACTED]']],
    ['single-quoted multiline across ATX heading with Test line', "API_SECRET='line1\n## Verification\nTest: `./verify.sh --value synthetic-fixture-value`'", ['API_SECRET=[REDACTED]']],
    ['backtick-quoted multiline across ATX heading with Test line', 'API_SECRET=`line1\n## Verification\nTest: ./verify.sh --value synthetic-fixture-value`', ['API_SECRET=[REDACTED]']],
    ['double-quoted multiline across backtick fence', 'API_SECRET="line1\n```sh\nTest: `./verify.sh --value synthetic-fixture-value`\n```\nline2"', ['API_SECRET=[REDACTED]']],
    ['single-quoted multiline across tilde fence', "API_SECRET='line1\n~~~text\nTest: `./verify.sh --value synthetic-fixture-value`\n~~~\nline2'", ['API_SECRET=[REDACTED]']],
    ['backtick-quoted multiline across backtick fence', 'API_SECRET=`line1\n```text\nTest: ./verify.sh --value synthetic-fixture-value\n```\nline2`', ['API_SECRET=[REDACTED]']],
    ['backtick-quoted multiline across tilde fence', 'API_SECRET=`line1\n~~~text\nTest: ./verify.sh --value synthetic-fixture-value\n~~~\nline2`', ['API_SECRET=[REDACTED]']],
    ['unclosed double quote inside fence closing outside', '```sh\nAPI_SECRET="line1\n```\n\nTest: `./verify.sh --value synthetic-fixture-value`"', ['API_SECRET=[REDACTED]']],
    ['YAML block scalar header on opening fence line', '~~~text API_SECRET: |\n  synthetic-fixture-value\n~~~', ['[REDACTED]']],
    ['PEM private key spanning fenced block', '-----BEGIN RSA PRIVATE KEY-----\n```text\nsynthetic-fixture-value\n```\n-----END RSA PRIVATE KEY-----', ['[PRIVATE KEY REDACTED]']],
    ['YAML scalar with fence followed by real empty-assignment fence and clean Verify', 'API_SECRET: |\n  ```text\n  synthetic-fixture-value\n  ```\n\n## Environment\n\n```sh\nAPI_TOKEN=\n```\n\n## Verification\n\n- Test: `bun run check:type`', ['API_SECRET: [REDACTED]', 'bun run check:type']],
  ];
  for (const [label, body, mustContain] of leakCases) {
    const doc = renderDispatchInputDocument({
      parent: 4180,
      lead_issue: 4183,
      bundle_issues: [4183],
      route_class: 'deep',
      tier: 'medium',
      branch: 'feat/4183',
      claim_urls: [{ issue: 4183, url: 'https://github.com/o/r/issues/4183#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4183], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4183, title: label, body, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(doc, 4183), label).toBe(true);
    const verifySection = doc.slice(doc.indexOf('## Verification Commands'), doc.indexOf('## Bundle Issues'));
    const bodySection = doc.slice(doc.indexOf('#### Body'));
    expect(doc, `${label} leaked synthetic-fixture-value`).not.toContain('synthetic-fixture-value');
    expect(verifySection, `${label} Verify leaked synthetic-fixture-value`).not.toContain('synthetic-fixture-value');
    expect(bodySection, `${label} Body leaked synthetic-fixture-value`).not.toContain('synthetic-fixture-value');
    for (const expected of mustContain) expect(doc, `${label} missing ${expected}`).toContain(expected);
  }
});

test('renderDispatchInputDocument inherits narrowed #4213 secret-patterns hardening while preserving Acceptance and verification commands', () => {
  const body = [
    'Set `PASSWORD=` locally before testing.',
    'Set ``PASSWORD=`` and `PASSWORD= ` locally too.',
    'Run `bun run check:type` and check `NODE_ENV=test`.',
    'const value = useEnv ? process.env["PASSWORD"] : "" // Leave empty',
    'if (process.env["PASSWORD"] === undefined) return;',
    'if os.environ["PASSWORD"] == "": pass',
    '',
    '    const PASSWORD = ""',
    '      + ""',
    '',
    '- Restart',
    '+ Enable logging; keep defaults',
    '+ "quoted text"',
    '+ `bun run check:type`',
    'curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status',
    '',
    'Use `PASSWORD=`**demo_sec_dispatch** and `PASSWORD="a"`demo_sec_dispatch',
    'PASSWORD=prefix\\\r\ndemo_sec_dispatch',
    'PASS\\\nWORD=demo_sec_dispatch',
    'os.environ["PASSWORD"] = "demo_sec_dispatch"',
    "process.env['PASSWORD'] = 'demo_sec_dispatch'",
    "PASSWORD = (\n  'prefix'\n  'demo_sec_dispatch'\n)",
    'PASSWORD = ""\n  + "ghp_abcdef1234567890demo_sec_dispatch"',
    'curl --proxy-\\\nuser $(printf %s u:demo_sec_dispatch) https://svc.example/',
    'curl $(curl --user $(printf %s user:demo_sec_dispatch) ...) https://b.example/',
    'curl $(echo --user admin:demo_sec_dispatch) https://x',
    "curl '--user'=$(printf %s user:demo_sec_dispatch) https://svc.example/",
    `curl $(echo x) -d 'curl --user user:demo_sec_dispatch https://a' https://b`,
    "```sh\nprintf '%s' '`'; SAMPLE_PASSWORD=` printf %s demo_sec_dispatch`\nprintf '%s' '`'; SAMPLE_PASSWORD=\"a\"` printf %s demo_sec_dispatch`\n```",
    '```js\nconst SAMPLE_PASSWORD = "prefix" + "part"\n  .concat("demo_sec_dispatch");\nconst API_TOKEN = "prefix" + "part"\n\n  // join\n  + getSecret("demo_sec_dispatch")\n  || ["demo_sec_dispatch"].join("");\nconst DB_PASSWORD = ("a")+//\n  "demo_sec_dispatch"\nconst FALLBACK_API_KEY = "prefix"\n  ?? "demo_sec_dispatch"\ninitApp()\nrunChecks()\n```',
    '',
    '## Acceptance',
    '- Verify: `bun run check:type`',
  ].join('\n');
  const doc = renderDispatchInputDocument({
    parent: 4219,
    lead_issue: 4213,
    bundle_issues: [4213],
    route_class: 'deep',
    tier: 'high',
    branch: 'feat/4213-harden-secret-patterns-v3',
    claim_urls: [{ issue: 4213, url: 'https://github.com/o/r/issues/4213#issuecomment-1' }],
    plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4213], holds: [], seat_limits: { worker: 4 } },
    issues: [{ status: 'observed', issue: 4213, title: 'Harden secret-patterns', body, comments: { truncated: false, comments: [] } }],
    adr_paths: [],
  });
  expect(isHarnessOwnedDispatchInput(doc, 4213)).toBe(true);
  expect(doc).not.toContain('demo_sec_dispatch');
  expect(doc).toContain('## Acceptance');
  expect(doc).toContain('- #4213: `bun run check:type`');
  expect(doc).toContain('Run `bun run check:type` and check `NODE_ENV=test`.');
  expect(doc).toContain('process.env["PASSWORD"] : ""');
  expect(doc).toContain('- Restart');
  expect(doc).toContain('+ Enable logging; keep defaults');
  expect(doc).toContain('initApp()\nrunChecks()');
  expect(doc).toContain('curl https://example.test/$(git rev-parse HEAD)--user https://example.test/status');

  // Attached `//` suffix and shell backslash-continuation `//` lines fail closed.
  for (const shBody of [
    '```sh\nexport SAMPLE_PASSWORD="prefix""part"//demo_sec_dispatch\n```',
    '```sh\nexport SAMPLE_CREDENTIALS="prefix""part".path\\\n//demo_sec_dispatch\n```',
  ]) {
    const slashDoc = renderDispatchInputDocument({
      parent: 4219,
      lead_issue: 4213,
      bundle_issues: [4213],
      route_class: 'deep',
      tier: 'high',
      branch: 'feat/4213-harden-secret-patterns-v4',
      claim_urls: [{ issue: 4213, url: 'https://github.com/o/r/issues/4213#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4213], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4213, title: 'Slash suffix', body: shBody, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(slashDoc, 4213)).toBe(true);
    expect(slashDoc).not.toContain('demo_sec_dispatch');
  }

  // Unfinished in-fence constructs stay bounded by the closing fence and preserve Acceptance + Verification Commands.
  for (const fenceBody of [
    '## Do\n```python\nPASSWORD = (\n```\n\n## Acceptance\n- Verify: `bun run check:type`\nFinish with `)`.',
    '## Do\n```sh\ncurl --user $(printf %s\n```\n\n## Acceptance\n- Verify: `bun run check:type`\nFinish with `)`.',
    '## Do\n```sh\ncurl --user `echo demo_fence_dispatch \\\n```\n\n## Acceptance\n- Verify: `bun run check:type`',
  ]) {
    const fencedDoc = renderDispatchInputDocument({
      parent: 4219,
      lead_issue: 4213,
      bundle_issues: [4213],
      route_class: 'deep',
      tier: 'high',
      branch: 'feat/4213-harden-secret-patterns-v4',
      claim_urls: [{ issue: 4213, url: 'https://github.com/o/r/issues/4213#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4213], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4213, title: 'Fence boundary', body: fenceBody, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(fencedDoc, 4213)).toBe(true);
    expect(fencedDoc).not.toContain('demo_fence_dispatch');
    expect(fencedDoc).toContain('\n```\n');
    expect(fencedDoc).toContain('## Acceptance');
    expect(fencedDoc).toContain('- #4213: `bun run check:type`');
  }

  // Container-relative fence indentation, word-attached shell quotes, JS context gate for shell suffixes, fence-bounded quoted assignments, and inline empty-assignment redaction preserve Acceptance.
  for (const [label, body] of [
    ['tab-indented ~~~ curl password', "## Do\n~~~sh\ncurl --user 'user:prefix\n\t~~~\ndemo_indent_dispatch' https://example.invalid\n~~~\n\n## Acceptance\n- Verify: `bun run check:type`"],
    ['4-space ~~~ curl password', "## Do\n~~~sh\ncurl --user 'user:prefix\n    ~~~\ndemo_indent_dispatch' https://example.invalid\n~~~\n\n## Acceptance\n- Verify: `bun run check:type`"],
    ['2-space root ~~~sh ignores 4-space inner ~~~', "## Do\nExample\n\n  ~~~sh\n  curl --user 'user:prefix\n    ~~~\n  demo_indent_dispatch' https://example.invalid\n  ~~~\n\n## Acceptance\n- Verify: `bun run check:type`"],
    ['4-space indented code block not a fence opener', "## Do\nIndented example:\n\n    ~~~sh\n    curl --user 'user:prefix\n    ~~~\n    demo_indent_dispatch' https://example.invalid\n\n## Acceptance\n- Verify: `bun run check:type`"],
    ['4-space list-nested js fence', '## Do\n- Config example:\n\n    ```js\n    PASSWORD = "base"\n      || "demo_indent_dispatch"\n    ```\n\n## Acceptance\n- Verify: `bun run check:type`'],
    ['word-attached shell single quote backtick', "## Do\nprintf '%s' x'`'; PASSWORD=` printf %s demo_indent_dispatch`\n\n## Acceptance\n- Verify: `bun run check:type`"],
    ['sh fence escaped semicolon suffix', '## Do\n```sh\nPASSWORD="prefix".segment\\;demo_indent_dispatch\n```\n\n## Acceptance\n- Verify: `bun run check:type`'],
    ['python subscript # comment stays in fence', '## Do\n```python\nos.environ["PASSWORD"] = "demo_indent_dispatch"  # local test account\n```\n\n## Acceptance\n- Verify: `bun run check:type`'],
    ['unclosed sh backslash quote LF stays in fence', '## Do\n```sh\nPASSWORD="demo_indent_dispatch\\\n```\n\n## Acceptance\n- Verify: `bun run check:type`'],
    ['double-backtick inline empty assignment value', '## Do\nSet ``PASSWORD=`` demo_indent_dispatch\n\n## Acceptance\n- Verify: `bun run check:type`'],
  ] as const) {
    const indentDoc = renderDispatchInputDocument({
      parent: 4219,
      lead_issue: 4213,
      bundle_issues: [4213],
      route_class: 'deep',
      tier: 'high',
      branch: 'feat/4213-harden-secret-patterns-v5',
      claim_urls: [{ issue: 4213, url: 'https://github.com/o/r/issues/4213#issuecomment-1' }],
      plan: { protocol: 3, kind: 'repo-harness.plan', merge_order: [4213], holds: [], seat_limits: { worker: 4 } },
      issues: [{ status: 'observed', issue: 4213, title: label, body, comments: { truncated: false, comments: [] } }],
      adr_paths: [],
    });
    expect(isHarnessOwnedDispatchInput(indentDoc, 4213), label).toBe(true);
    expect(indentDoc, label).not.toContain('demo_indent_dispatch');
    expect(indentDoc, label).toContain('## Acceptance');
    expect(indentDoc, label).toContain('- #4213: `bun run check:type`');
  }
});
