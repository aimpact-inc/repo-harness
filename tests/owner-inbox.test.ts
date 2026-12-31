import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { assertBotEvent } from '../assets/herdr/github-events/bot-event.mjs';
import { buildOwnerCommand, type OwnerCommandPorts } from '../src/cli/commands/autopilot';
import { buildBoardCommand } from '../src/cli/commands/board';
import { buildPublicationCommand } from '../src/cli/commands/publication';
import { seatLabels } from '../src/cli/commands/seats-labels';
import { buildProgram } from '../src/cli/index';
import type { AttentionHostPortsV1 } from '../src/core/board/attention-inbox/attention-delivery';
import { BOARD_PROTOCOL, type BoardHostPortsV1, type BoardItemV1, type BoardPullRequestV1, type BoardV1 } from '../src/core/board/board-contract';
import { readMergeHold } from '../src/core/board/merge-hold';
import {
  ATTENTION_FINDING_EVENT_KIND,
  DECISION_HEADER,
  DEFAULT_OWNER_DIGEST_TIMES,
  MERGE_OUTCOME_UNKNOWN_EVENT_KIND,
  OWNER_DIGEST_LOCK_RELATIVE_PATH,
  OWNER_DIGEST_TIMES_ENV_KEY,
  OWNER_INBOX_KIND,
  OWNER_INBOX_PROTOCOL,
  OwnerInboxError,
  RELEASE_SET_GO_HEADER,
  buildMergeOutcomeUnknownNotifyEvent,
  classifyBoardBlockedContext,
  dueDigestSlot,
  findingTouchesI1OrI2,
  formatOwnerInboxDigest,
  notifyContentSha256,
  parseDigestTimes,
  parseIsoDeadline,
  parseOwnerInboxCommentFields,
  projectOwnerInbox,
  shouldNotifyHumanChannel,
  splitHumanChannelText,
  type OwnerInboxV1,
} from '../src/core/board/attention-inbox/owner-inbox';
import { BOARD_PARENTS_KIND, BOARD_PARENTS_PROTOCOL, type BoardParentsV1 } from '../src/core/board/board-snapshot/parents';
import { BoardSourceError, type BoardCommentPageV1, type BoardCommentV1 } from '../src/core/board/source';
import { runAttentionWindow } from '../src/effects/board/attention-inbox/attention-watch';
import * as boardMergeModule from '../src/effects/board/acceptance-gate/merge';
import * as pubMergeModule from '../src/effects/publication/merge-executor';
import {
  classifyBlockedTurnFromBoard,
  collectOwnerInbox,
  createScheduledOwnerDigestRunner,
  isOwnerNotifyConfigured,
  ownerDigestStatePath,
  readOwnerDigestState,
  runOwnerInboxDigest,
  type OwnerDigestNotify,
  type OwnerNotifyDeliveryV1,
} from '../src/effects/board/attention-inbox/owner-inbox';
import { createSupervisorClock } from '../src/effects/board/supervisor-clock';
import { resolveGitCommonDirectory } from '../src/effects/git/common-directory';
import { gitSpawnSync } from '../src/effects/git/runner';
import { acquireExclusiveDirectoryLock } from '../src/effects/locking/exclusive-directory-lock';
import { attentionHostPorts, boardHostPorts } from '../src/effects/terminal/herdr-board-ports';
import { RH_LABEL } from '../src/effects/terminal/herdr-labels';
import { notifyConfigPath } from '../src/effects/terminal/notify-read';
import { postNotifyEventDetailed } from '../src/effects/terminal/notify-relay';
import { commitAll, initGitRepo, tmpWorkspace } from './helpers/repo-fixture';

const REPO = 'aimpact-inc/repo-harness';
const SHA = 'a'.repeat(40);
const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function createTempGitRepo(prefix = 'rh-owner-inbox-'): string {
  const dir = tmpWorkspace(prefix);
  cleanupPaths.push(dir);
  initGitRepo(dir);
  writeFileSync(join(dir, 'README.md'), 'owner inbox fixture\n');
  commitAll(dir, 'init');
  return dir;
}

function comment(
  number: number,
  id: number,
  createdAt: string,
  body: string,
  association = 'OWNER',
  kind: 'issues' | 'pull' = 'issues',
): BoardCommentV1 {
  return {
    url: `https://github.com/${REPO}/${kind}/${number}#issuecomment-${id}`,
    created_at: createdAt,
    author_association: association,
    body,
  };
}

function page(comments: readonly BoardCommentV1[], truncated = false): BoardCommentPageV1 {
  return { truncated, comments };
}

function makeItem(number: number, comments: BoardCommentPageV1, state: 'open' | 'closed' = 'open'): BoardItemV1 {
  return {
    number,
    title: `Issue #${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    state,
    labels: ['tier:medium'],
    tier: 'medium',
    milestone: null,
    blocked_by: [],
    claim: { status: 'none' },
    claim_status: { status_kind: 'none' },
    writer_completion: null,
    open_questions: { status: 'observed', questions: [] },
    pull_requests: [],
    merge_hold: readMergeHold(comments, false),
  };
}

function makePr(number: number, comments: BoardCommentPageV1, state: 'open' | 'closed' | 'merged' = 'open'): BoardPullRequestV1 {
  return {
    number,
    url: `https://github.com/${REPO}/pull/${number}`,
    state,
    is_draft: false,
    base_ref: 'main',
    base_sha: SHA,
    head_ref: `feat/${number}`,
    head_sha: SHA,
    head_committed_at: '2026-12-03T00:00:00.000Z',
    merged_at: null,
    closes: [],
    refs: [],
    files: ['src/core/board/owner-inbox.ts'],
    cleared_hazard_paths: [],
    required_check: { status: 'success', completed_at: '2026-12-03T00:05:00.000Z', contexts: [] },
    acceptance: { status: 'not_accepted' },
    review_fail: null,
    review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } },
    open_questions: { status: 'observed', questions: [] },
    merge_readiness: null,
    merge_readiness_observed_at: null,
    tier: 'medium',
    dual_review: false,
    second_review: 'not_required',
    gatekeeper_review: 'none',
    writer_models: [],
    writer_family: null,
    merge_hold: readMergeHold(comments, false, SHA),
  };
}

function makeBoard(input: {
  readonly parent: number;
  readonly observedAt: string;
  readonly parentComments: BoardCommentPageV1;
  readonly items?: readonly BoardItemV1[];
  readonly pullRequests?: readonly BoardPullRequestV1[];
  readonly state?: 'open' | 'closed';
}): BoardV1 {
  return {
    protocol: BOARD_PROTOCOL,
    kind: 'repo-harness.board',
    observed_at: input.observedAt,
    repository: REPO,
    default_branch: 'main',
    acceptance_merge: 'on',
    parent: {
      number: input.parent,
      title: `Parent #${input.parent}`,
      url: `https://github.com/${REPO}/issues/${input.parent}`,
      state: input.state ?? 'open',
      labels: [],
      milestone: null,
    },
    plan: { status: 'absent', truncated: false },
    merge_hold: readMergeHold(input.parentComments, true),
    items: input.items ?? [],
    pull_requests: input.pullRequests ?? [],
    path_owners: { status: 'observed', owners: [] },
    execution: { status: 'observed', terminals: [] },
    seat_liveness: { status: 'observed', probes: [] },
    daily_run: { status: 'unavailable', reason: 'test_fixture' },
    tooling: {
      hc: { status: 'observed', version: '0.1.25', min_version: '0.1.22' },
      herdr_app: { status: 'not_pinned' },
    },
  };
}

const unusedHost: BoardHostPortsV1 = {
  seatTerminals: () => ({ status: 'observed', terminals: [] }),
  closeoutTerminals: () => ({ status: 'observed', terminals: [] }),
  hcVersion: () => ({ status: 'observed', version: '0.1.25' }),
  seatRead: () => ({ status: 'unavailable', reason: 'unused' }),
  childProcessCounts: () => ({ status: 'unavailable', reason: 'unused' }),
  closeTerminal: () => ({ status: 'unavailable', reason: 'unused' }),
};

async function runOwnerCli(args: readonly string[], ports: OwnerCommandPorts) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = new Command().name('rh');
  program.addCommand(buildOwnerCommand(ports));
  const out = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { stdout.push(String(chunk)); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
  const prev = process.exitCode;
  process.exitCode = 0;
  try {
    await program.parseAsync([...args], { from: 'user' });
    return { exitCode: process.exitCode, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    process.exitCode = prev;
    out.mockRestore();
    err.mockRestore();
  }
}

describe('owner inbox projection and CLI', () => {
  test('multi-parent rh owner inbox --json projects all 4 fields plus provenance without synthesizing missing defaults or deadlines', async () => {
    const observedAt = '2026-12-03T01:00:00.000Z';
    const issue101Comments = page([
      comment(101, 1001, '2026-12-02T10:00:00.000Z', [
        'repo-harness merge hold',
        'Category: owner_question',
        'Non-blocking: true',
        'Reason: Keep digest default times at 09:00 and 18:00?',
        'Recommendation: Keep 09:00 and 18:00 local time.',
        'Default: Keep 09:00 and 18:00.',
        'After: 24h',
      ].join('\n')),
    ]);
    const issue102ReleasedComments = page([
      comment(102, 1002, '2026-12-02T08:00:00.000Z', 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Already cleared'),
      comment(102, 1003, '2026-12-02T09:00:00.000Z', 'repo-harness merge hold released\nReason: Owner answered locally'),
    ]);
    const pr201Comments = page([
      comment(201, 2001, '2026-12-02T11:30:00.000Z', [
        'repo-harness merge hold',
        'Category: high_security_uncertain',
        'Non-blocking: true',
        'Reason: Approve I1 secret-env allowlist change on PR #201.',
        'Recommendation: Approve scoped allowlist.',
      ].join('\n'), 'OWNER', 'pull'),
    ]);
    const parent3800Comments = page([]);
    const parent3810Comments = page([
      comment(3810, 3001, '2026-12-02T12:00:00.000Z', [
        'repo-harness merge hold',
        'Reason: Hold batch #3810 until owner approves schema cutover.',
        'Deadline: 2026-12-05T12:00:00Z',
      ].join('\n')),
      comment(3810, 3002, '2026-12-02T13:00:00.000Z', [
        RELEASE_SET_GO_HEADER,
        'Reason: Give GO for v0.39.0 release set (#3819, #3820).',
        'Recommendation: Ship v0.39.0 after daily CI passes.',
      ].join('\n')),
      // Resolved release-set GO must be excluded (canonical repo-harness decision via parseDecisionComment).
      comment(3810, 3003, '2026-12-01T10:00:00.000Z', `${RELEASE_SET_GO_HEADER}\nReason: Give GO for v0.38.4.`),
      comment(3810, 3004, '2026-12-01T11:00:00.000Z', [
        DECISION_HEADER,
        `Re: https://github.com/${REPO}/issues/3810#issuecomment-3003`,
        'Decision: Shipped v0.38.4.',
        'Why: Owner approved release locally.',
        'Applies to: #3810',
      ].join('\n')),
    ]);

    const parentsDoc: BoardParentsV1 = {
      protocol: BOARD_PARENTS_PROTOCOL,
      kind: BOARD_PARENTS_KIND,
      observed_at: observedAt,
      repository: REPO,
      parents: [
        { number: 3800, title: 'Parent #3800', url: `https://github.com/${REPO}/issues/3800`, updated_at: observedAt, sub_issues: { total: 2, completed: 0 } },
        { number: 3810, title: 'Parent #3810', url: `https://github.com/${REPO}/issues/3810`, updated_at: observedAt, sub_issues: { total: 1, completed: 0 } },
      ],
    };
    const boardsByParent = new Map<number, BoardV1>([
      [3800, makeBoard({
        parent: 3800,
        observedAt,
        parentComments: parent3800Comments,
        items: [makeItem(101, issue101Comments), makeItem(102, issue102ReleasedComments)],
        pullRequests: [makePr(201, pr201Comments)],
      })],
      [3810, makeBoard({
        parent: 3810,
        observedAt,
        parentComments: parent3810Comments,
      })],
    ]);
    const commentsByNumber = new Map<number, BoardCommentPageV1>([
      [3800, parent3800Comments],
      [3810, parent3810Comments],
      [101, issue101Comments],
      [102, issue102ReleasedComments],
      [201, pr201Comments],
    ]);

    const repoRoot = createTempGitRepo();
    const res = await runOwnerCli(['owner', 'inbox', '--json'], {
      cwd: () => repoRoot,
      now: () => new Date(observedAt),
      collectInbox: (root, at) => collectOwnerInbox({
        repo_root: root,
        host: unusedHost,
        now: () => at,
        collect_parents: () => parentsDoc,
        collect_board: (parent) => boardsByParent.get(parent)!,
        read_comments: (_repo, number) => commentsByNumber.get(number) ?? page([]),
      }),
    });

    expect(res.exitCode, res.stderr).toBe(0);
    const inbox = JSON.parse(res.stdout) as OwnerInboxV1;
    expect(inbox.protocol).toBe(OWNER_INBOX_PROTOCOL);
    expect(inbox.kind).toBe(OWNER_INBOX_KIND);
    expect(inbox.parents).toEqual([3800, 3810]);
    expect(inbox.items).toEqual([
      {
        parent: 3800,
        target_kind: 'issue',
        target_number: 101,
        category: 'owner_question',
        question: 'Keep digest default times at 09:00 and 18:00?',
        recommendation: 'Keep 09:00 and 18:00 local time.',
        default_action: 'Keep 09:00 and 18:00.',
        deadline: '2026-12-03T10:00:00.000Z',
        url: `https://github.com/${REPO}/issues/101#issuecomment-1001`,
        created_at: '2026-12-02T10:00:00.000Z',
      },
      {
        parent: 3800,
        target_kind: 'pull_request',
        target_number: 201,
        category: 'high_security_uncertain',
        question: 'Approve I1 secret-env allowlist change on PR #201.',
        recommendation: 'Approve scoped allowlist.',
        default_action: null,
        deadline: null,
        url: `https://github.com/${REPO}/pull/201#issuecomment-2001`,
        created_at: '2026-12-02T11:30:00.000Z',
      },
      {
        parent: 3810,
        target_kind: 'parent',
        target_number: 3810,
        category: 'blocking_hold',
        question: 'Hold batch #3810 until owner approves schema cutover.',
        recommendation: null,
        default_action: null,
        deadline: null,
        url: `https://github.com/${REPO}/issues/3810#issuecomment-3001`,
        created_at: '2026-12-02T12:00:00.000Z',
      },
      {
        parent: 3810,
        target_kind: 'parent',
        target_number: 3810,
        category: 'release_set_go',
        question: 'Give GO for v0.39.0 release set (#3819, #3820).',
        recommendation: 'Ship v0.39.0 after daily CI passes.',
        default_action: null,
        deadline: null,
        url: `https://github.com/${REPO}/issues/3810#issuecomment-3002`,
        created_at: '2026-12-02T13:00:00.000Z',
      },
    ]);
  });

  test('buildProgram registers rh owner inbox and rh owner digest commands', () => {
    const program = buildProgram();
    const owner = program.commands.find(command => command.name() === 'owner');
    expect(owner).toBeDefined();
    expect(owner!.commands.map(command => command.name()).sort()).toEqual(['digest', 'inbox']);
  });

  test('projectOwnerInbox keeps plan block holds alongside separate comment holds or parks on the same parent or child issue', () => {
    const observedAt = '2026-12-03T02:00:00.000Z';
    const parentComments = page([
      comment(3800, 6101, '2026-12-02T10:00:00.000Z', [
        'repo-harness merge hold',
        'Category: owner_question',
        'Non-blocking: true',
        'Reason: Parent comment park stays open.',
      ].join('\n')),
    ]);
    const issue101Comments = page([
      comment(101, 6102, '2026-12-02T11:00:00.000Z', [
        'repo-harness merge hold',
        'Category: owner_question',
        'Non-blocking: true',
        'Reason: Issue #101 comment park stays open.',
      ].join('\n')),
    ]);
    const board: BoardV1 = {
      ...makeBoard({
        parent: 3800,
        observedAt,
        parentComments,
        items: [makeItem(101, issue101Comments)],
      }),
      plan: {
        status: 'observed',
        comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-6100`,
        created_at: '2026-12-02T09:00:00.000Z',
        revision: 1,
        block: {
          protocol: 3,
          kind: 'repo-harness.plan',
          merge_order: [101],
          holds: [
            { issue: 3800, reason: 'Plan hold on parent #3800 awaits owner approval.' },
            { issue: 101, reason: 'Plan hold on issue #101 awaits cutover sign-off.' },
          ],
          seat_limits: { worker: 5 },
        },
      },
    };
    const inbox = projectOwnerInbox({
      observed_at: observedAt,
      repository: REPO,
      boards: [{ board, comments: new Map([[3800, parentComments], [101, issue101Comments]]) }],
    });
    expect(inbox.items.map(item => [item.target_kind, item.target_number, item.category, item.question, item.url])).toEqual([
      ['parent', 3800, 'blocking_hold', 'Plan hold on parent #3800 awaits owner approval.', `https://github.com/${REPO}/issues/3800#issuecomment-6100`],
      ['parent', 3800, 'owner_question', 'Parent comment park stays open.', `https://github.com/${REPO}/issues/3800#issuecomment-6101`],
      ['issue', 101, 'blocking_hold', 'Plan hold on issue #101 awaits cutover sign-off.', `https://github.com/${REPO}/issues/3800#issuecomment-6100`],
      ['issue', 101, 'owner_question', 'Issue #101 comment park stays open.', `https://github.com/${REPO}/issues/101#issuecomment-6102`],
    ]);
  });
});

describe('owner digest scheduling and empty suppression', () => {
  test('dueDigestSlot fires once per local morning/evening slot and rejects invalid times', () => {
    const beforeMorning = new Date(2026, 11, 3, 8, 59, 0);
    const atMorning = new Date(2026, 11, 3, 9, 0, 0);
    const midday = new Date(2026, 11, 3, 13, 30, 0);
    const atEvening = new Date(2026, 11, 3, 18, 0, 0);
    const nextMorning = new Date(2026, 11, 4, 9, 0, 0);

    expect(dueDigestSlot(beforeMorning, DEFAULT_OWNER_DIGEST_TIMES, null)).toBeNull();
    expect(dueDigestSlot(atMorning, DEFAULT_OWNER_DIGEST_TIMES, null)).toBe('2026-12-03@09:00');
    expect(dueDigestSlot(midday, DEFAULT_OWNER_DIGEST_TIMES, '2026-12-03@09:00')).toBeNull();
    expect(dueDigestSlot(atEvening, DEFAULT_OWNER_DIGEST_TIMES, '2026-12-03@09:00')).toBe('2026-12-03@18:00');
    expect(dueDigestSlot(atEvening, DEFAULT_OWNER_DIGEST_TIMES, '2026-12-03@18:00')).toBeNull();
    expect(dueDigestSlot(nextMorning, DEFAULT_OWNER_DIGEST_TIMES, '2026-12-03@18:00')).toBe('2026-12-04@09:00');
    expect(parseDigestTimes('20:15,08:30')).toEqual(['08:30', '20:15']);
    expect(() => parseDigestTimes('09:00')).toThrow(OwnerInboxError);
    expect(() => parseDigestTimes('09:00,09:00')).toThrow(OwnerInboxError);
    expect(() => parseDigestTimes('25:00,18:00')).toThrow(OwnerInboxError);
  });

  test('empty inbox sends nothing and writes no digest state; non-empty digest sends once per due slot with actionable webhook data', async () => {
    const repoRoot = createTempGitRepo();
    const stateFile = ownerDigestStatePath(repoRoot);
    const sentEvents: Array<{
      readonly kind: string;
      readonly repository: string | null;
      readonly text: string;
      readonly data: Record<string, unknown>;
      readonly skip_channels?: readonly string[];
    }> = [];
    const okDelivery: OwnerNotifyDeliveryV1 = { status: 'sent', succeeded_channels: ['webhook', 'slack'], failed_channels: [] };
    const notify: OwnerDigestNotify = async (_env, event) => {
      sentEvents.push(event);
      return okDelivery;
    };
    const morning = new Date(2026, 11, 3, 9, 5, 0);
    const evening = new Date(2026, 11, 3, 18, 5, 0);
    const emptyInbox: OwnerInboxV1 = {
      protocol: OWNER_INBOX_PROTOCOL,
      kind: OWNER_INBOX_KIND,
      observed_at: morning.toISOString(),
      repository: REPO,
      parents: [3800],
      items: [],
    };
    expect(formatOwnerInboxDigest(emptyInbox)).toBeNull();

    const emptyResult = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      notify,
      collect_inbox: () => emptyInbox,
    });
    expect(emptyResult.outcome).toBe('skipped_empty');
    expect(emptyResult.text).toBeNull();
    expect(sentEvents).toHaveLength(0);
    expect(existsSync(stateFile)).toBe(false);

    const nonEmptyInbox: OwnerInboxV1 = {
      ...emptyInbox,
      items: [{
        parent: 3800,
        target_kind: 'pull_request',
        target_number: 201,
        category: 'deployment_request',
        question: 'Approve v0.39.0 release.',
        recommendation: 'Publish v0.39.0.',
        default_action: null,
        deadline: '2026-12-05T12:00:00.000Z',
        url: `https://github.com/${REPO}/pull/201#issuecomment-2001`,
        created_at: '2026-12-03T00:00:00.000Z',
      }],
    };

    const dryRun = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      dry_run: true,
      notify,
      collect_inbox: () => nonEmptyInbox,
    });
    expect(dryRun.outcome).toBe('dry_run');
    expect(dryRun.text).toContain('Approve v0.39.0 release.');
    expect(sentEvents).toHaveLength(0);
    expect(existsSync(stateFile)).toBe(false);

    const firstSend = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      notify,
      collect_inbox: () => nonEmptyInbox,
    });
    expect(firstSend.outcome).toBe('sent');
    expect(firstSend.slot).toBe('2026-12-03@09:00');
    expect(sentEvents).toHaveLength(1);
    expect(sentEvents[0]!.kind).toBe('owner.digest');
    expect(sentEvents[0]!.repository).toBe('repo-harness');
    expect(sentEvents[0]!.data.text).toContain('Approve v0.39.0 release.');
    expect(sentEvents[0]!.data.items).toEqual([{
      parent: 3800,
      target_kind: 'pull_request',
      target_number: 201,
      category: 'deployment_request',
      question: 'Approve v0.39.0 release.',
      recommendation: 'Publish v0.39.0.',
      default_action: null,
      deadline: '2026-12-05T12:00:00.000Z',
      url: `https://github.com/${REPO}/pull/201#issuecomment-2001`,
      created_at: '2026-12-03T00:00:00.000Z',
    }]);
    expect(readOwnerDigestState(repoRoot).state.last_sent_slot).toBe('2026-12-03@09:00');

    // Same slot does not double-send.
    const midday = new Date(2026, 11, 3, 12, 0, 0);
    const repeatSameSlot = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: midday,
      real_now: () => midday,
      notify,
      collect_inbox: () => nonEmptyInbox,
    });
    expect(repeatSameSlot.outcome).toBe('skipped_not_due');
    expect(sentEvents).toHaveLength(1);

    // Evening slot sends once and updates state.
    const eveningSend = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: evening,
      real_now: () => evening,
      notify,
      collect_inbox: () => nonEmptyInbox,
    });
    expect(eveningSend.outcome).toBe('sent');
    expect(eveningSend.slot).toBe('2026-12-03@18:00');
    expect(sentEvents).toHaveLength(2);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({ protocol: 1, last_sent_slot: '2026-12-03@18:00' });

    // Corrupted digest state fails closed.
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, '{"protocol": 99}\n');
    await expect(runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: evening,
      real_now: () => evening,
      notify,
      collect_inbox: () => nonEmptyInbox,
    })).rejects.toThrow(OwnerInboxError);

    // CLI option handling: --times, --now, --dry-run, --json and invalid --times exit 2.
    rmSync(stateFile);
    const localMorningIso = new Date(2026, 11, 3, 8, 35, 0).toISOString();
    const cliDryRun = await runOwnerCli(['owner', 'digest', '--times', '08:30,20:15', '--now', localMorningIso, '--dry-run', '--json'], {
      cwd: () => repoRoot,
      now: () => morning,
      host: unusedHost,
      notify,
      collectInbox: () => nonEmptyInbox,
    });
    expect(cliDryRun.exitCode, cliDryRun.stderr).toBe(0);
    expect(JSON.parse(cliDryRun.stdout)).toMatchObject({ outcome: 'dry_run', slot: '2026-12-03@08:30', times: ['08:30', '20:15'], item_count: 1 });
    expect(existsSync(stateFile)).toBe(false);

    // Live future timestamps (both same-day later clock times and future calendar dates) are refused; --dry-run allows previewing.
    const sameDayEveningIso = new Date(2026, 11, 3, 18, 5, 0).toISOString();
    const cliSameDayFutureLive = await runOwnerCli(['owner', 'digest', '--now', sameDayEveningIso, '--json'], {
      cwd: () => repoRoot,
      now: () => morning,
      host: unusedHost,
      notify,
      collectInbox: () => nonEmptyInbox,
    });
    expect(cliSameDayFutureLive.exitCode).toBe(2);
    expect(JSON.parse(cliSameDayFutureLive.stderr)).toMatchObject({ ok: false, error: 'owner_inbox_invalid_option' });
    expect(sentEvents).toHaveLength(2);
    expect(existsSync(stateFile)).toBe(false);

    const cliSameDayFutureDry = await runOwnerCli(['owner', 'digest', '--now', sameDayEveningIso, '--dry-run', '--json'], {
      cwd: () => repoRoot,
      now: () => morning,
      host: unusedHost,
      notify,
      collectInbox: () => nonEmptyInbox,
    });
    expect(cliSameDayFutureDry.exitCode, cliSameDayFutureDry.stderr).toBe(0);
    expect(JSON.parse(cliSameDayFutureDry.stdout)).toMatchObject({ outcome: 'dry_run', slot: '2026-12-03@18:00' });
    expect(existsSync(stateFile)).toBe(false);

    const tomorrowIso = new Date(2026, 11, 4, 9, 5, 0).toISOString();
    const cliFutureLive = await runOwnerCli(['owner', 'digest', '--now', tomorrowIso, '--json'], {
      cwd: () => repoRoot,
      now: () => morning,
      host: unusedHost,
      notify,
      collectInbox: () => nonEmptyInbox,
    });
    expect(cliFutureLive.exitCode).toBe(2);
    expect(JSON.parse(cliFutureLive.stderr)).toMatchObject({ ok: false, error: 'owner_inbox_invalid_option' });
    expect(sentEvents).toHaveLength(2);
    expect(existsSync(stateFile)).toBe(false);

    const cliFutureDry = await runOwnerCli(['owner', 'digest', '--now', tomorrowIso, '--dry-run', '--json'], {
      cwd: () => repoRoot,
      now: () => morning,
      host: unusedHost,
      notify,
      collectInbox: () => nonEmptyInbox,
    });
    expect(cliFutureDry.exitCode, cliFutureDry.stderr).toBe(0);
    expect(JSON.parse(cliFutureDry.stdout)).toMatchObject({ outcome: 'dry_run', slot: '2026-12-04@09:00' });
    expect(existsSync(stateFile)).toBe(false);

    const cliInvalid = await runOwnerCli(['owner', 'digest', '--times', '99:00'], { cwd: () => repoRoot, host: unusedHost });
    expect(cliInvalid.exitCode).toBe(2);
    expect(JSON.parse(cliInvalid.stderr)).toMatchObject({ ok: false, error: 'owner_inbox_invalid_option' });

    // ExclusiveLockContentionError during live digest send maps cleanly to exit 1 JSON error.
    const heldLock = acquireExclusiveDirectoryLock(resolveGitCommonDirectory(repoRoot), OWNER_DIGEST_LOCK_RELATIVE_PATH);
    try {
      const cliLocked = await runOwnerCli(['owner', 'digest', '--json'], {
        cwd: () => repoRoot,
        now: () => morning,
        host: unusedHost,
        notify,
        collectInbox: () => nonEmptyInbox,
      });
      expect(cliLocked.exitCode).toBe(1);
      expect(JSON.parse(cliLocked.stderr)).toMatchObject({ ok: false, error: 'owner_inbox_lock_busy' });
    } finally {
      heldLock.release();
    }
  });

  test('partial channel and mid-chunk failure persists progress without advancing last_sent_slot and resumes via skip_channels and skip_chunks on retry', async () => {
    const repoRoot = createTempGitRepo();
    const stateFile = ownerDigestStatePath(repoRoot);
    const morning = new Date(2026, 11, 3, 9, 10, 0);
    const retryAt = new Date(2026, 11, 3, 9, 15, 0);
    const inbox: OwnerInboxV1 = {
      protocol: OWNER_INBOX_PROTOCOL,
      kind: OWNER_INBOX_KIND,
      observed_at: morning.toISOString(),
      repository: REPO,
      parents: [3800],
      items: [{
        parent: 3800,
        target_kind: 'issue',
        target_number: 101,
        category: 'owner_question',
        question: 'Keep digest retry state?',
        recommendation: 'Yes.',
        default_action: null,
        deadline: null,
        url: `https://github.com/${REPO}/issues/101#issuecomment-1001`,
        created_at: '2026-12-03T00:00:00.000Z',
      }],
    };
    const seenAttempts: Array<{ readonly skip_channels?: readonly string[]; readonly skip_chunks?: Readonly<Record<string, number>> }> = [];
    let attempt = 0;
    const notify: OwnerDigestNotify = async (_env, event) => {
      seenAttempts.push({ skip_channels: event.skip_channels, skip_chunks: event.skip_chunks });
      attempt += 1;
      if (attempt === 1) {
        return {
          status: 'failed',
          succeeded_channels: ['webhook', 'slack'],
          failed_channels: ['discord', 'telegram'],
          channel_chunks_sent: { discord: 1 },
        };
      }
      return { status: 'sent', succeeded_channels: ['discord', 'telegram'], failed_channels: [] };
    };

    const first = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      notify,
      collect_inbox: () => inbox,
    });
    expect(first.outcome).toBe('failed');
    expect(first.last_sent_slot).toBeNull();
    const expectedSha = notifyContentSha256(formatOwnerInboxDigest(inbox)!);
    expect(readOwnerDigestState(repoRoot).state).toEqual({
      protocol: 1,
      last_sent_slot: null,
      last_sent_at: null,
      pending_slot: {
        slot: '2026-12-03@09:00',
        sent_channels: ['webhook', 'slack'],
        sent_chunks: { discord: 1 },
        content_sha256: expectedSha,
      },
    });

    const retry = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: retryAt,
      real_now: () => retryAt,
      notify,
      collect_inbox: () => inbox,
    });
    expect(retry.outcome).toBe('sent');
    expect(retry.last_sent_slot).toBe('2026-12-03@09:00');
    expect(seenAttempts).toEqual([
      { skip_channels: undefined, skip_chunks: undefined },
      { skip_channels: ['webhook', 'slack'], skip_chunks: { discord: 1 } },
    ]);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({
      protocol: 1,
      last_sent_slot: '2026-12-03@09:00',
      last_sent_at: retryAt.toISOString(),
    });

    // When the digest text shrinks or changes before retry, stale sent_chunks is discarded so failed channels restart at chunk 0.
    const editedRepo = createTempGitRepo('rh-owner-digest-edited-');
    const longInbox: OwnerInboxV1 = {
      ...inbox,
      items: [
        ...inbox.items,
        {
          parent: 3800,
          target_kind: 'issue',
          target_number: 102,
          category: 'owner_question',
          question: 'Second item later cleared before retry?',
          recommendation: 'Yes.',
          default_action: null,
          deadline: null,
          url: `https://github.com/${REPO}/issues/102#issuecomment-1002`,
          created_at: '2026-12-03T00:05:00.000Z',
        },
      ],
    };
    const editedSkips: Array<{ readonly skip_channels?: readonly string[]; readonly skip_chunks?: Readonly<Record<string, number>>; readonly text: string }> = [];
    let editedAttempt = 0;
    const editedNotify: OwnerDigestNotify = async (_env, event) => {
      editedSkips.push({ skip_channels: event.skip_channels, skip_chunks: event.skip_chunks, text: event.text });
      editedAttempt += 1;
      if (editedAttempt === 1) {
        return { status: 'failed', succeeded_channels: ['webhook', 'slack'], failed_channels: ['discord'], channel_chunks_sent: { discord: 1 } };
      }
      return { status: 'sent', succeeded_channels: ['discord'], failed_channels: [] };
    };
    const editedFirst = await runOwnerInboxDigest({
      repo_root: editedRepo,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      notify: editedNotify,
      collect_inbox: () => longInbox,
    });
    expect(editedFirst.outcome).toBe('failed');
    const editedRetry = await runOwnerInboxDigest({
      repo_root: editedRepo,
      host: unusedHost,
      at: retryAt,
      real_now: () => retryAt,
      notify: editedNotify,
      collect_inbox: () => inbox,
    });
    expect(editedRetry.outcome).toBe('sent');
    expect(editedSkips[1]).toEqual({
      skip_channels: ['webhook', 'slack'],
      skip_chunks: undefined,
      text: formatOwnerInboxDigest(inbox)!,
    });

    // End-to-end destination swap: replacing DISCORD_WEBHOOK_URL invalidates the old destination's chunk cursor
    // and delivers from chunk 0 to the new destination while keeping unchanged completed channels skipped and
    // storing only hashed destination identities (no raw URLs) in owner-digest-state.json.
    const swapRepo = createTempGitRepo('rh-owner-digest-swap-');
    const swapHome = tmpWorkspace('rh-owner-digest-swap-home-');
    cleanupPaths.push(swapHome);
    const swapEnv: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: swapHome };
    const OLD_DISCORD = 'https://discord.example/hook/old-dest';
    const NEW_DISCORD = 'https://discord.example/hook/new-dest';
    const SLACK_URL = 'https://slack.example/hook/slack-dest';
    const NEW_SLACK = 'https://slack.example/hook/slack-dest-2';
    const makeNotifyEnv = (discordUrl: string, slackUrl = SLACK_URL) => [
      `WEBHOOK_URL='https://bot.example/routine'`,
      `WEBHOOK_KEY='swap-secret-key'`,
      `SLACK_WEBHOOK_URL='${slackUrl}'`,
      `DISCORD_WEBHOOK_URL='${discordUrl}'`,
      `TELEGRAM_BOT_TOKEN='123456:swap-telegram-token'`,
      `TELEGRAM_CHAT_ID='-42'`,
    ].join('\n') + '\n';
    mkdirSync(join(swapHome, 'herdr'), { recursive: true, mode: 0o700 });
    writeFileSync(notifyConfigPath(swapEnv), makeNotifyEnv(OLD_DISCORD), { mode: 0o600 });
    const bigInbox: OwnerInboxV1 = {
      protocol: OWNER_INBOX_PROTOCOL,
      kind: OWNER_INBOX_KIND,
      observed_at: morning.toISOString(),
      repository: REPO,
      parents: [3800],
      items: Array.from({ length: 18 }, (_, i) => ({
        parent: 3800,
        target_kind: 'issue' as const,
        target_number: 200 + i,
        category: 'owner_question' as const,
        question: `Confirm item #${i + 1} ${'context '.repeat(14)}`,
        recommendation: 'Approve.',
        default_action: null,
        deadline: null,
        url: `https://github.com/${REPO}/issues/${200 + i}#issuecomment-${3000 + i}`,
        created_at: '2026-12-03T00:00:00.000Z',
      })),
    };
    const wirePosts: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
    let oldDiscordCalls = 0;
    let failNewSlackOnce = true;
    const swapSend = (async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = String(url);
      wirePosts.push({ url: targetUrl, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (targetUrl === OLD_DISCORD) {
        oldDiscordCalls += 1;
        if (oldDiscordCalls === 2) return new Response('', { status: 429 });
      }
      if (targetUrl === NEW_SLACK && failNewSlackOnce) {
        failNewSlackOnce = false;
        return new Response('', { status: 500 });
      }
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const swapNotify: OwnerDigestNotify = (env, event) => postNotifyEventDetailed(env, event, swapSend);
    const swapFirst = await runOwnerInboxDigest({
      repo_root: swapRepo,
      host: unusedHost,
      env: swapEnv,
      at: morning,
      real_now: () => morning,
      notify: swapNotify,
      collect_inbox: () => bigInbox,
    });
    expect(swapFirst.outcome).toBe('failed');
    const savedStateText = readFileSync(ownerDigestStatePath(swapRepo), 'utf8');
    expect(savedStateText).not.toContain(OLD_DISCORD);
    expect(savedStateText).not.toContain(SLACK_URL);
    expect(readOwnerDigestState(swapRepo).state.pending_slot?.sent_chunks).toEqual({ discord: 1 });

    // Swap DISCORD_WEBHOOK_URL (partial) + SLACK_WEBHOOK_URL (previously completed):
    // Discord delivers all chunks from chunk 0 to NEW_DISCORD; NEW_SLACK is un-skipped and, on failure, removed from sent_channels.
    writeFileSync(notifyConfigPath(swapEnv), makeNotifyEnv(NEW_DISCORD, NEW_SLACK), { mode: 0o600 });
    const postsBeforeSwapRetry = wirePosts.length;
    const swapRetry = await runOwnerInboxDigest({
      repo_root: swapRepo,
      host: unusedHost,
      env: swapEnv,
      at: retryAt,
      real_now: () => retryAt,
      notify: swapNotify,
      collect_inbox: () => bigInbox,
    });
    expect(swapRetry.outcome).toBe('failed');
    const swapRetryPosts = wirePosts.slice(postsBeforeSwapRetry);
    const newDiscordPosts = swapRetryPosts.filter(post => post.url === NEW_DISCORD);
    expect(newDiscordPosts.map(post => String(post.body.content)).join('\n')).toBe(formatOwnerInboxDigest(bigInbox)!);
    expect(swapRetryPosts.some(post => post.url === NEW_SLACK)).toBe(true);
    expect(swapRetryPosts.some(post => post.url === SLACK_URL || post.url === OLD_DISCORD)).toBe(false);
    const afterSwapFailure = readOwnerDigestState(swapRepo).state.pending_slot;
    expect(afterSwapFailure?.sent_channels).toEqual(expect.arrayContaining(['webhook', 'telegram', 'discord']));
    expect(afterSwapFailure?.sent_channels).not.toContain('slack');

    // Final retry delivers only to NEW_SLACK and advances last_sent_slot.
    const postsBeforeFinal = wirePosts.length;
    const swapFinal = await runOwnerInboxDigest({
      repo_root: swapRepo,
      host: unusedHost,
      env: swapEnv,
      at: retryAt,
      real_now: () => retryAt,
      notify: swapNotify,
      collect_inbox: () => bigInbox,
    });
    expect(swapFinal.outcome).toBe('sent');
    const finalPosts = wirePosts.slice(postsBeforeFinal);
    expect(finalPosts.length).toBeGreaterThan(0);
    expect(finalPosts.every(post => post.url === NEW_SLACK)).toBe(true);
  });

  test('scheduled owner digest runner takes its times from REPO_HARNESS_OWNER_DIGEST_TIMES versus default 09:00,18:00 without real sends', async () => {
    const repoRoot = createTempGitRepo('rh-watcher-times-');
    const makeEmptyInbox = (at: Date): OwnerInboxV1 => ({
      protocol: OWNER_INBOX_PROTOCOL,
      kind: OWNER_INBOX_KIND,
      observed_at: at.toISOString(),
      repository: REPO,
      parents: [3800],
      items: [],
    });
    const noSendNotify: OwnerDigestNotify = async () => {
      throw new Error('unexpected notify send on empty inbox');
    };
    // Default 09:00,18:00: 08:35 is not due, 09:05 is due.
    const defaultRunner = createScheduledOwnerDigestRunner({
      repo_root: repoRoot,
      host: unusedHost,
      env: {},
      notify: noSendNotify,
      collect_inbox: () => makeEmptyInbox(new Date(2026, 11, 3, 9, 5, 0)),
    });
    expect(await defaultRunner(new Date(2026, 11, 3, 8, 35, 0))).toBeNull();
    const defaultDue = await defaultRunner(new Date(2026, 11, 3, 9, 5, 0));
    expect(defaultDue).toMatchObject({ outcome: 'skipped_empty', slot: '2026-12-03@09:00', times: ['09:00', '18:00'] });

    // Configured via REPO_HARNESS_OWNER_DIGEST_TIMES=08:30,20:15: 08:25 is not due, 08:35 is due.
    const envRunner = createScheduledOwnerDigestRunner({
      repo_root: repoRoot,
      host: unusedHost,
      env: { [OWNER_DIGEST_TIMES_ENV_KEY]: '08:30,20:15' },
      notify: noSendNotify,
      collect_inbox: () => makeEmptyInbox(new Date(2026, 11, 3, 8, 35, 0)),
    });
    expect(await envRunner(new Date(2026, 11, 3, 8, 25, 0))).toBeNull();
    const envDue = await envRunner(new Date(2026, 11, 3, 8, 35, 0));
    expect(envDue).toMatchObject({ outcome: 'skipped_empty', slot: '2026-12-03@08:30', times: ['08:30', '20:15'] });

    expect(() => createScheduledOwnerDigestRunner({ repo_root: repoRoot, host: unusedHost, env: { [OWNER_DIGEST_TIMES_ENV_KEY]: 'bad' } })).toThrow(OwnerInboxError);
  });

  test('seatLabels adds repo-harness.notify=on when bound to issue, pr, or parent and omits it when unbound', () => {
    expect(seatLabels('worker-astra-medium', { repositoryId: '1', issue: '42' })?.[RH_LABEL.notify]).toBe('on');
    expect(seatLabels('gatekeeper', { repositoryId: '1', pr: '99' })?.[RH_LABEL.notify]).toBe('on');
    expect(seatLabels('worker-astra-medium', { repositoryId: '1', parent: '10' })?.[RH_LABEL.notify]).toBe('on');
    expect(seatLabels('orchestrator', { repositoryId: '1' })?.[RH_LABEL.notify]).toBeUndefined();
  });

  test('scheduled owner digest runner sends at 09:00 and 18:00 without polling non-due or empty slots', async () => {
    const repoRoot = createTempGitRepo();
    let inboxReads = 0;
    const sentSlots: string[] = [];
    let hasItems = false;
    const makeInbox = (at: Date): OwnerInboxV1 => {
      inboxReads += 1;
      return {
        protocol: OWNER_INBOX_PROTOCOL,
        kind: OWNER_INBOX_KIND,
        observed_at: at.toISOString(),
        repository: REPO,
        parents: [3800],
        items: hasItems ? [{
          parent: 3800,
          target_kind: 'parent',
          target_number: 3800,
          category: 'release_set_go',
          question: 'Approve v0.39.0 release set.',
          recommendation: 'Ship v0.39.0.',
          default_action: null,
          deadline: null,
          url: `https://github.com/${REPO}/issues/3800#issuecomment-5001`,
          created_at: at.toISOString(),
        }] : [],
      };
    };
    const runOwnerDigest = createScheduledOwnerDigestRunner({
      repo_root: repoRoot,
      host: unusedHost,
      collect_inbox: () => makeInbox(currentNow),
      notify: async (_env, event) => {
        sentSlots.push(String(event.data.slot));
        return { status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] };
      },
    });
    let currentNow = new Date(2026, 11, 3, 8, 30, 0);
    const runCycle = () => runOwnerDigest(currentNow);

    // Before 09:00: zero inbox reads, zero sends.
    await runCycle();
    expect(inboxReads).toBe(0);
    expect(sentSlots).toEqual([]);

    // At 09:00 with empty inbox: reads once, sends nothing, writes no state, does not re-poll on 09:01.
    currentNow = new Date(2026, 11, 3, 9, 0, 0);
    await runCycle();
    currentNow = new Date(2026, 11, 3, 9, 1, 0);
    await runCycle();
    expect(inboxReads).toBe(1);
    expect(sentSlots).toEqual([]);
    expect(existsSync(ownerDigestStatePath(repoRoot))).toBe(false);

    // At 18:00 with open item: sends once and stamps state; 18:01 skips without reading inbox.
    hasItems = true;
    currentNow = new Date(2026, 11, 3, 18, 0, 0);
    await runCycle();
    currentNow = new Date(2026, 11, 3, 18, 1, 0);
    await runCycle();
    expect(inboxReads).toBe(2);
    expect(sentSlots).toEqual(['2026-12-03@18:00']);
    expect(readOwnerDigestState(repoRoot).state.last_sent_slot).toBe('2026-12-03@18:00');
  });

  test('the Supervisor clock reads a due digest in a thread, sends it once per slot, reads only the admitted repository and starts nothing after its stop', async () => {
    const [repoRoot, brokenRoot, movedRoot, foreignRoot, home] = ['rh-clock-', 'rh-clock-broken-', 'rh-clock-moved-', 'rh-clock-foreign-', 'rh-clock-home-']
      .map(prefix => createTempGitRepo(prefix)) as [string, string, string, string, string];
    const gh = join(home, 'gh');
    // The first read waits until this event loop answers, so a read on the loop fails.
    writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const path = process.argv[5];
fs.appendFileSync(${JSON.stringify(join(home, 'calls'))}, process.cwd() + ' ' + path + '\\n');
if (process.cwd().includes('broken')) process.exit(1);
if (path === 'repos/{owner}/{repo}') {
  for (let i = 0; !fs.existsSync(${JSON.stringify(join(home, 'release'))}); i += 1) { if (i > 500) process.exit(1); Bun.sleepSync(10); }
}
const empty = { nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false } };
const url = 'https://github.com/o/r/issues/11';
const reply = path === 'repos/{owner}/{repo}' ? { id: 4, full_name: 'o/r', default_branch: 'main' }
  : path.startsWith('repos/o/r/issues?') ? [[{ number: 11, title: 'Parent', html_url: url, state: 'open', body: null,
    created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', repository_url: 'https://api.github.com/repos/o/r',
    user: { login: 'owner' }, labels: [], sub_issues_summary: { total: 1, completed: 0 },
    issue_dependencies_summary: { total_blocked_by: 0 }, performed_via_github_app: null }]]
  : process.argv[3] === 'graphql' ? { data: { repository: { nameWithOwner: 'o/r', databaseId: 4, defaultBranchRef: { name: 'main' },
    issue: { number: 11, title: 'Parent', state: 'OPEN', url, labels: empty, milestone: null, comments: empty, subIssues: empty } },
    repairs: { issueCount: 0, nodes: [] } } }
  : path.includes('/issues/11/comments') ? [{ html_url: url + '#issuecomment-1', created_at: '2026-12-03T00:00:00Z',
    author_association: 'OWNER', body: ${JSON.stringify(`${RELEASE_SET_GO_HEADER}\nReason: Approve v1.`)} }] : undefined;
if (reply === undefined) process.exit(1);
console.log(JSON.stringify(reply));
`, { mode: 0o755 });
    const env = { HOME: home, REPO_HARNESS_HOME: home, PATH: '/bin:/usr/bin', REPO_HARNESS_GH_BIN: gh };
    mkdirSync(dirname(notifyConfigPath(env)), { recursive: true, mode: 0o700 });
    writeFileSync(notifyConfigPath(env), `WEBHOOK_URL='https://bot.example/hook'\nWEBHOOK_KEY='demo-key'\n`, { mode: 0o600 });
    const calls = () => existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') : [];
    const sent: unknown[] = [];
    const reports: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => { reports.push(String(chunk)); return true; });
    let now = new Date(2026, 11, 3, 8, 59);
    let tick!: () => Promise<void>;
    let stopped = 0;
    const gitDir = process.env.GIT_DIR;
    const restoreGitDir = () => { if (gitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = gitDir; };
    const clock = createSupervisorClock({
      env, host: unusedHost, now: () => now, every: run => { tick = run; return () => { stopped += 1; }; },
      notify: async (_env, event) => { sent.push(event.data.slot, event.text); return { status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] }; },
    });
    try {
      clock.serve(4, repoRoot);
      clock.serve(5, brokenRoot);
      await tick();
      expect(calls()).toEqual([]);

      now = new Date(2026, 11, 3, 9, 0);
      const due = tick();
      while (!calls().some(call => !call.includes('broken'))) await Bun.sleep(10);
      await tick();
      writeFileSync(join(home, 'release'), '');
      await due;
      expect(sent).toEqual(['2026-12-03@09:00', expect.stringContaining('Approve v1.')]);
      expect(readOwnerDigestState(repoRoot).state.last_sent_slot).toBe('2026-12-03@09:00');
      expect(reports.map(line => JSON.parse(line))).toEqual([
        { ok: false, warning: 'owner_digest_failed', repositoryId: 5, message: expect.stringContaining('gh api repos/{owner}/{repo} failed') },
      ]);

      const reads = calls().length;
      now = new Date(2026, 11, 3, 9, 1);
      await tick();
      expect(calls()).toHaveLength(reads);
      expect(sent).toHaveLength(2);

      // A later admission moves repository 4 to another checkout. The checkout of repository 6 now reads repository 4.
      clock.serve(4, movedRoot);
      clock.serve(6, foreignRoot);
      process.env.GIT_DIR = join(repoRoot, '.git');
      await tick();
      restoreGitDir();
      expect(sent.slice(2)).toEqual(['2026-12-03@09:00', expect.stringContaining('Approve v1.')]);
      expect(readOwnerDigestState(movedRoot).state.last_sent_slot).toBe('2026-12-03@09:00');
      expect(readOwnerDigestState(foreignRoot).state.last_sent_slot).toBeNull();
      expect(JSON.parse(reports.at(-1)!)).toEqual({
        ok: false, warning: 'owner_digest_failed', repositoryId: 6, message: 'the checkout of repository 6 now reads o/r',
      });

      const readsBeforeStop = calls().length;
      now = new Date(2026, 11, 3, 18, 0);
      const late = tick();
      clock.close();
      await late;
      expect(stopped).toBe(1);
      expect(calls()).toHaveLength(readsBeforeStop);
      expect(sent).toHaveLength(4);
      expect(reports).toHaveLength(2);
    } finally {
      restoreGitDir();
      clock.close();
      stderr.mockRestore();
    }
  });

  test('owner digest skips GitHub inbox reads when notify is unconfigured, settles not_configured per slot, and backs off on thrown collection errors', async () => {
    const repoRoot = createTempGitRepo('rh-digest-unconfigured-');
    const emptyHome = createTempGitRepo('rh-notify-home-');
    const unconfiguredEnv: NodeJS.ProcessEnv = { REPO_HARNESS_HOME: emptyHome };
    expect(isOwnerNotifyConfigured(unconfiguredEnv)).toBe(false);
    mkdirSync(dirname(notifyConfigPath(unconfiguredEnv)), { recursive: true, mode: 0o700 });
    writeFileSync(notifyConfigPath(unconfiguredEnv), `WEBHOOK_URL='https://bot.example/hook'\nWEBHOOK_KEY='demo-key'\n`, { mode: 0o600 });
    expect(isOwnerNotifyConfigured(unconfiguredEnv)).toBe(true);
    // Malformed notify.env still reports configured so delivery surfaces `failed` rather than hiding as `not_configured`.
    writeFileSync(notifyConfigPath(unconfiguredEnv), `WEBHOOK_URL='http://insecure.example/hook'\n`, { mode: 0o600 });
    expect(isOwnerNotifyConfigured(unconfiguredEnv)).toBe(true);

    // 1. Live run with `notify: undefined` or `is_notify_configured: () => false` performs zero `collect_inbox` reads.
    let unconfiguredReads = 0;
    const morning = new Date(2026, 11, 3, 9, 0, 0);
    const noNotifyRes = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      collect_inbox: () => {
        unconfiguredReads += 1;
        throw new Error('collect_inbox must not run when notify is omitted');
      },
    });
    expect(noNotifyRes).toMatchObject({ outcome: 'not_configured', slot: '2026-12-03@09:00', item_count: 0, text: null, inbox: null });
    expect(unconfiguredReads).toBe(0);

    let precheckReads = 0;
    const precheckFalseRes = await runOwnerInboxDigest({
      repo_root: repoRoot,
      host: unusedHost,
      at: morning,
      real_now: () => morning,
      notify: async () => { throw new Error('notify must not run when precheck is false'); },
      is_notify_configured: () => false,
      collect_inbox: () => {
        precheckReads += 1;
        throw new Error('collect_inbox must not run when precheck is false');
      },
    });
    expect(precheckFalseRes).toMatchObject({ outcome: 'not_configured', slot: '2026-12-03@09:00', item_count: 0, text: null, inbox: null });
    expect(precheckReads).toBe(0);

    // 2. Scheduled runner settles `not_configured` for the entire slot (no 5-minute retry), then re-checks the next slot.
    let scheduledChecks = 0;
    let configured = false;
    const settledRunner = createScheduledOwnerDigestRunner({
      repo_root: repoRoot,
      host: unusedHost,
      retry_backoff_ms: 5 * 60_000,
      is_notify_configured: () => {
        scheduledChecks += 1;
        return configured;
      },
      notify: async () => ({ status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] }),
      collect_inbox: () => ({
        protocol: OWNER_INBOX_PROTOCOL,
        kind: OWNER_INBOX_KIND,
        observed_at: '2026-12-03T10:00:00.000Z',
        repository: REPO,
        parents: [3800],
        items: [{
          parent: 3800,
          target_kind: 'parent',
          target_number: 3800,
          category: 'release_set_go',
          question: 'Approve release set.',
          recommendation: null,
          default_action: null,
          deadline: null,
          url: `https://github.com/${REPO}/issues/3800#issuecomment-5002`,
          created_at: '2026-12-03T09:00:00.000Z',
        }],
      }),
    });
    expect(await settledRunner(new Date(2026, 11, 3, 9, 0, 0))).toMatchObject({ outcome: 'not_configured', slot: '2026-12-03@09:00' });
    // Even past retry_backoff_ms (09:10), the same 09:00 slot stays settled with zero extra checks.
    expect(await settledRunner(new Date(2026, 11, 3, 9, 10, 0))).toBeNull();
    expect(scheduledChecks).toBe(1);
    // Next slot (18:00) re-checks and sends once configured.
    configured = true;
    expect(await settledRunner(new Date(2026, 11, 3, 18, 0, 0))).toMatchObject({ outcome: 'sent', slot: '2026-12-03@18:00' });
    expect(scheduledChecks).toBeGreaterThanOrEqual(2);

    // 3. Thrown collection errors obey `retry_backoff_ms` instead of retrying on every 30s tick.
    const errRepo = createTempGitRepo('rh-digest-err-backoff-');
    let errAttempts = 0;
    let shouldThrow = true;
    const backoffRunner = createScheduledOwnerDigestRunner({
      repo_root: errRepo,
      host: unusedHost,
      retry_backoff_ms: 5 * 60_000,
      notify: async () => ({ status: 'sent', succeeded_channels: ['webhook'], failed_channels: [] }),
      collect_inbox: () => {
        errAttempts += 1;
        if (shouldThrow) throw new OwnerInboxError('owner_inbox_read_failed', 'transient gh error');
        return {
          protocol: OWNER_INBOX_PROTOCOL,
          kind: OWNER_INBOX_KIND,
          observed_at: '2026-12-03T09:05:00.000Z',
          repository: REPO,
          parents: [3800],
          items: [{
            parent: 3800,
            target_kind: 'parent',
            target_number: 3800,
            category: 'release_set_go',
            question: 'Approve after transient error.',
            recommendation: null,
            default_action: null,
            deadline: null,
            url: `https://github.com/${REPO}/issues/3800#issuecomment-5003`,
            created_at: '2026-12-03T09:00:00.000Z',
          }],
        };
      },
    });
    await expect(backoffRunner(new Date(2026, 11, 3, 9, 0, 0))).rejects.toThrow('transient gh error');
    expect(errAttempts).toBe(1);
    // 30s and 4m59s later: skipped during backoff with zero extra collect_inbox attempts.
    expect(await backoffRunner(new Date(2026, 11, 3, 9, 0, 30))).toBeNull();
    expect(await backoffRunner(new Date(2026, 11, 3, 9, 4, 59))).toBeNull();
    expect(errAttempts).toBe(1);
    // At 09:05:00 (backoff elapsed): retries and succeeds.
    shouldThrow = false;
    expect(await backoffRunner(new Date(2026, 11, 3, 9, 5, 0))).toMatchObject({ outcome: 'sent', slot: '2026-12-03@09:00' });
    expect(errAttempts).toBe(2);
  });

  test('collectOwnerInbox reads release-set GO records on open child issues and open PRs without a merge hold', async () => {
    const observedAt = '2026-12-03T01:00:00.000Z';
    const childComments = page([
      comment(105, 5001, '2026-12-02T14:00:00.000Z', `${RELEASE_SET_GO_HEADER}\nReason: Ship issue #105 in v0.39.0.`),
    ]);
    const prComments = page([
      comment(205, 5002, '2026-12-02T15:00:00.000Z', `${RELEASE_SET_GO_HEADER}\nReason: Ship PR #205 in v0.39.0.\nRecommendation: Include PR #205.`, 'OWNER', 'pull'),
    ]);
    const board = makeBoard({
      parent: 3800,
      observedAt,
      parentComments: page([]),
      items: [makeItem(105, page([]))], // merge_hold.status === 'none'
      pullRequests: [makePr(205, page([]))], // merge_hold.status === 'none'
    });
    const commentsByNumber = new Map<number, BoardCommentPageV1>([
      [3800, page([])],
      [105, childComments],
      [205, prComments],
    ]);
    const inbox = await collectOwnerInbox({
      repo_root: createTempGitRepo(),
      host: unusedHost,
      now: () => new Date(observedAt),
      collect_parents: () => ({
        protocol: BOARD_PARENTS_PROTOCOL,
        kind: BOARD_PARENTS_KIND,
        observed_at: observedAt,
        repository: REPO,
        parents: [{ number: 3800, title: 'Parent #3800', url: `https://github.com/${REPO}/issues/3800`, updated_at: observedAt, sub_issues: { total: 1, completed: 0 } }],
      }),
      collect_board: () => board,
      read_comments: (_repo, number) => commentsByNumber.get(number) ?? page([]),
    });
    expect(inbox.items.map(item => [item.target_kind, item.target_number, item.category, item.question])).toEqual([
      ['issue', 105, 'release_set_go', 'Ship issue #105 in v0.39.0.'],
      ['pull_request', 205, 'release_set_go', 'Ship PR #205 in v0.39.0.'],
    ]);
  });
});

describe('human-channel immediate push gating and urgent producers', () => {
  test('allows immediate push only for new P0, new P1 on I1/I2, merge.outcome_unknown, and owner-park/I1-I2 agent.blocked', () => {
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P0', is_new: true })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P0', is_new: false })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P1', is_new: true, touches_i1_or_i2: true })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P1', is_new: true, touches_i1_or_i2: false })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P2', is_new: true })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P3', is_new: true })).toBe(false);
    // A stuck orchestrator has no seat that can take the finding, so its owner notice passes at each priority.
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P2', is_new: true, owner_notice: true })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: ATTENTION_FINDING_EVENT_KIND, priority: 'P2', is_new: false, owner_notice: true })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: MERGE_OUTCOME_UNKNOWN_EVENT_KIND })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'permission' })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'question' })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: null })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'high_security_uncertain' })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'deployment_request' })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'owner_question' })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'permission', owner_park_category: 'owner_question' })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'i1' })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'agent.blocked', blocked_kind: 'permission', touches_i1_or_i2: true })).toBe(true);
    expect(shouldNotifyHumanChannel({ kind: 'owner.digest', item_count: 0 })).toBe(false);
    expect(shouldNotifyHumanChannel({ kind: 'owner.digest', item_count: 1 })).toBe(true);
  });

  test('findingTouchesI1OrI2 classifies all autopilot high_security_uncertain owner-park paths without autopilot_merge or merge_hold', () => {
    const observedAt = '2026-12-03T10:00:00.000Z';
    const makeBoardWithPrFile = (file: string, issueLabels: readonly string[] = ['tier:medium']): BoardV1 => makeBoard({
      parent: 3800,
      observedAt,
      parentComments: page([]),
      items: [{ ...makeItem(310, page([])), labels: issueLabels, pull_requests: [410] }],
      pullRequests: [{ ...makePr(410, page([])), closes: [310], files: [file], merge_hold: { status: 'none' } }],
    });
    for (const securityFile of [
      'src/effects/evidence/secret-env.ts',
      'src/effects/host-config/gate.ts',
      'src/effects/state/coordination-worktree-topology.ts',
    ]) {
      const board = makeBoardWithPrFile(securityFile);
      expect(findingTouchesI1OrI2(board, { issues: [], pull_requests: [410] })).toBe(true);
      expect(findingTouchesI1OrI2(board, { issues: [310], pull_requests: [] })).toBe(true);
    }
    const routineBoard = makeBoardWithPrFile('src/core/board/owner-inbox.ts');
    expect(findingTouchesI1OrI2(routineBoard, { issues: [], pull_requests: [410] })).toBe(false);
    expect(findingTouchesI1OrI2(routineBoard, { issues: [310], pull_requests: [] })).toBe(false);
    const credLabeledBoard = makeBoardWithPrFile('src/core/board/owner-inbox.ts', ['tier:medium', 'touches:credentials']);
    expect(findingTouchesI1OrI2(credLabeledBoard, { issues: [], pull_requests: [410] })).toBe(true);
    const parentScopedHoldBoard: BoardV1 = {
      ...routineBoard,
      merge_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8101`, issues: [{ repository: REPO, number: 310 }], park: { category: 'high_security_uncertain', reason: 'Scoped security hold.' } }],
      },
    };
    expect(findingTouchesI1OrI2(parentScopedHoldBoard, { issues: [310], pull_requests: [] })).toBe(true);
    expect(findingTouchesI1OrI2(parentScopedHoldBoard, { issues: [], pull_requests: [410] })).toBe(true);
    expect(findingTouchesI1OrI2(parentScopedHoldBoard, { issues: [311], pull_requests: [] })).toBe(false);
    expect(findingTouchesI1OrI2(parentScopedHoldBoard, { issues: [], pull_requests: [] })).toBe(false);
    const crossRepoOtherChildHoldBoard: BoardV1 = {
      ...routineBoard,
      repository: 'aimpact-inc/gen-ui',
      parent: { ...routineBoard.parent, number: 2968, repository: 'aimpact-inc/byok-sdk' },
      merge_hold: {
        status: 'held',
        holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-8103', issues: [{ repository: 'astrozi-ai/mingli-ui', number: 310 }], park: { category: 'high_security_uncertain', reason: 'Foreign repo security hold.' } }],
      },
    };
    expect(findingTouchesI1OrI2(crossRepoOtherChildHoldBoard, { issues: [310], pull_requests: [] })).toBe(false);
    expect(() => findingTouchesI1OrI2({
      ...crossRepoOtherChildHoldBoard,
      merge_hold: {
        status: 'held',
        holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-8104', issues: [{ repository: null, number: 310 }], park: { category: 'high_security_uncertain', reason: 'Bare ref.' } }],
      },
    }, { issues: [310], pull_requests: [] })).toThrow(BoardSourceError);
    const parentWholeHoldBoard: BoardV1 = {
      ...routineBoard,
      merge_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8102`, issues: null, park: { category: 'high_security_uncertain', reason: 'Board security hold.' } }],
      },
    };
    expect(findingTouchesI1OrI2(parentWholeHoldBoard, { issues: [], pull_requests: [] })).toBe(true);
  });

  test('attention watcher notifies on new P0 and new I1/I2 P1 once while suppressing P2 and non-I1/I2 P1', async () => {
    const dir = tmpWorkspace('rh-owner-attention-');
    cleanupPaths.push(dir);
    const logPath = join(dir, 'attention-1-3800.jsonl');
    const observedAt = '2026-12-03T10:00:00.000Z';
    const stuckSinceMs = Date.parse('2026-12-03T09:40:00.000Z');
    const board: BoardV1 = {
      ...makeBoard({
        parent: 3800,
        observedAt,
        parentComments: page([]),
        items: [{
          ...makeItem(301, page([])),
          labels: ['tier:medium', 'touches:credentials'],
          tier: 'medium',
          pull_requests: [401],
        }],
        pullRequests: [{
          ...makePr(401, page([])),
          closes: [301],
          files: ['src/effects/evidence/secret-env.ts'],
          tier: 'high',
        }],
      }),
      execution: {
        status: 'observed',
        terminals: [{
          address: 't9',
          name: 'rh-w-301',
          agent: 'codex',
          state: 'live',
          status: 'blocked',
          status_kind: 'permission',
          status_msg: null,
          status_ms: stuckSinceMs,
          turn: 1,
          where: 'repo / #301',
          branch: 'feat/301',
          seat_status: 'observed',
          seat: 'worker-astra-medium',
          issue: 301,
          pr: 401,
        }],
      },
    };
    const attentionHost: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'hc_unavailable', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'hc_unavailable', detail: 'unused' }),
      send: () => ({ status: 'sent' }),
      state: () => ({ status: 'observed', ended: false, state: 'blocked' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'blocked' }),
    };
    const notified: Array<{ readonly kind: string; readonly repository: string | null; readonly data: Record<string, unknown>; readonly text: string }> = [];
    const notify: OwnerDigestNotify = async (_env, event) => {
      notified.push(event);
      return { status: 'sent', succeeded_channels: ['webhook', 'slack'], failed_channels: [] };
    };

    const sent1 = await runAttentionWindow({
      parent: 3800,
      repository_id: 1,
      deliver: true,
      log_path: logPath,
      collect: () => board,
      host: attentionHost,
      notify,
      now: () => new Date(observedAt),
      sleep: async () => {},
    });
    expect(notified.map(event => [event.kind, event.data.rule, event.data.priority, event.data.touches_i1_or_i2])).toEqual([
      [ATTENTION_FINDING_EVENT_KIND, 'A3', 'P0', true],
      [ATTENTION_FINDING_EVENT_KIND, 'R5', 'P1', true],
    ]);
    for (const event of notified) {
      expect(() => assertBotEvent({
        protocol: 'repo-harness.bot-event/v1',
        source: 'herdr',
        repository: event.repository,
        kind: event.kind,
        ts: observedAt,
        data: event.data,
      })).not.toThrow();
    }

    // Second window with the same open findings does not re-notify.
    await runAttentionWindow({
      parent: 3800,
      repository_id: 1,
      deliver: true,
      log_path: logPath,
      sent: sent1,
      collect: () => board,
      host: attentionHost,
      notify,
      now: () => new Date(Date.parse(observedAt) + 60_000),
      sleep: async () => {},
    });
    expect(notified).toHaveLength(2);
  });

  test('runAttentionWindow retries failed and partial urgent human pushes independently of hc send seat delivery state', async () => {
    const repoRoot = createTempGitRepo('rh-attention-urgent-retry-');
    const logPath = join(repoRoot, 'attention-1-3800.jsonl');
    const observedAt = '2026-12-03T10:00:00.000Z';
    const stuckSinceMs = Date.parse('2026-12-03T08:00:00.000Z');
    const board: BoardV1 = {
      ...makeBoard({
        parent: 3800,
        observedAt,
        parentComments: page([]),
        items: [
          {
            ...makeItem(301, page([])),
            labels: ['tier:medium', 'touches:credentials'],
            tier: 'medium',
            pull_requests: [401],
          },
          {
            ...makeItem(302, page([])),
            labels: ['tier:medium', 'touches:credentials'],
            tier: 'medium',
            pull_requests: [402],
          },
        ],
        pullRequests: [
          {
            ...makePr(401, page([])),
            closes: [301],
            files: ['src/effects/evidence/secret-env.ts'],
            tier: 'high',
          },
          {
            ...makePr(402, page([])),
            closes: [302],
            files: ['src/effects/evidence/secret-env.ts'],
            tier: 'high',
          },
        ],
      }),
      execution: {
        status: 'observed',
        terminals: [
          {
            address: 't-orch',
            name: 'orchestrator',
            state: 'live',
            agent: 'codex',
            status: 'idle',
            status_kind: null,
            status_msg: null,
            status_ms: stuckSinceMs,
            turn: 1,
            where: 'repo / orchestrator',
            branch: 'main',
            seat_status: 'observed',
            seat: 'orchestrator',
            issue: null,
            pr: null,
          },
          {
            address: 't-worker-1',
            name: 'worker-301',
            state: 'live',
            agent: 'codex',
            status: 'blocked',
            status_kind: 'permission',
            status_msg: null,
            status_ms: stuckSinceMs,
            turn: 1,
            where: 'repo / #301',
            branch: 'feat/301',
            seat_status: 'observed',
            seat: 'worker-astra-medium',
            issue: 301,
            pr: 401,
          },
          {
            address: 't-worker-2',
            name: 'worker-302',
            state: 'live',
            agent: 'codex',
            status: 'blocked',
            status_kind: 'permission',
            status_msg: null,
            status_ms: stuckSinceMs,
            turn: 1,
            where: 'repo / #302',
            branch: 'feat/302',
            seat_status: 'observed',
            seat: 'worker-astra-medium',
            issue: 302,
            pr: 402,
          },
        ],
      },
    };
    let hcSends = 0;
    const attentionHost: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'hc_unavailable', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'hc_unavailable', detail: 'unused' }),
      send: () => { hcSends += 1; return { status: 'sent' }; },
      state: () => ({ status: 'observed', ended: false, state: 'idle' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'idle' }),
    };
    const attempts: Array<{
      readonly rule: string;
      readonly terminal: string;
      readonly skip_channels?: readonly string[];
      readonly skip_chunks?: Readonly<Record<string, number>>;
    }> = [];
    let windowNumber = 1;
    const notify: OwnerDigestNotify = async (_env, event) => {
      const rule = String(event.data.rule);
      const terminal = String((event.data.terminals as readonly string[])[0] ?? '');
      attempts.push({ rule, terminal, skip_channels: event.skip_channels, skip_chunks: event.skip_chunks });
      if (windowNumber === 1) {
        if (terminal === 't-worker-1') {
          return { status: 'failed', succeeded_channels: ['webhook', 'slack'], failed_channels: ['discord'], channel_chunks_sent: { discord: 1 } };
        }
        return { status: 'failed', succeeded_channels: [], failed_channels: ['webhook', 'slack', 'discord'] };
      }
      return { status: 'sent', succeeded_channels: ['discord'], failed_channels: [] };
    };

    const sent1 = await runAttentionWindow({
      parent: 3800,
      repository_id: 1,
      deliver: true,
      log_path: logPath,
      collect: () => board,
      host: attentionHost,
      notify,
      now: () => new Date(observedAt),
      sleep: async () => {},
    });
    expect(hcSends).toBeGreaterThan(0);
    expect(sent1.size).toBeGreaterThan(0);
    expect(attempts).toEqual([
      { rule: 'A3', terminal: 't-worker-1', skip_channels: undefined, skip_chunks: undefined },
      { rule: 'A3', terminal: 't-worker-2', skip_channels: undefined, skip_chunks: undefined },
    ]);

    // Window 2 receives `sent1` from hc send, yet still retries unconfirmed urgent human pushes without replaying succeeded channels/chunks.
    windowNumber = 2;
    const sent2 = await runAttentionWindow({
      parent: 3800,
      repository_id: 1,
      deliver: true,
      log_path: logPath,
      sent: sent1,
      collect: () => board,
      host: attentionHost,
      notify,
      now: () => new Date(Date.parse(observedAt) + 60_000),
      sleep: async () => {},
    });
    expect(attempts).toEqual([
      { rule: 'A3', terminal: 't-worker-1', skip_channels: undefined, skip_chunks: undefined },
      { rule: 'A3', terminal: 't-worker-2', skip_channels: undefined, skip_chunks: undefined },
      { rule: 'A3', terminal: 't-worker-1', skip_channels: ['webhook', 'slack'], skip_chunks: { discord: 1 } },
      { rule: 'A3', terminal: 't-worker-2', skip_channels: undefined, skip_chunks: undefined },
    ]);

    // Window 3 does not re-notify once window 2 completed every channel.
    windowNumber = 3;
    await runAttentionWindow({
      parent: 3800,
      repository_id: 1,
      deliver: true,
      log_path: logPath,
      sent: sent2,
      collect: () => board,
      host: attentionHost,
      notify,
      now: () => new Date(Date.parse(observedAt) + 120_000),
      sleep: async () => {},
    });
    expect(attempts).toHaveLength(4);
  });

  test('board merge and publication merge exit 5 emit valid dotted merge.outcome_unknown notify events', async () => {
    const events: Array<{ readonly kind: string; readonly repository: string | null; readonly data: Record<string, unknown>; readonly text: string }> = [];
    const notify: OwnerDigestNotify = async (_env, event) => {
      events.push(event);
      return { status: 'sent', succeeded_channels: ['webhook', 'slack'], failed_channels: [] };
    };
    const boardMergeSpy = spyOn(boardMergeModule, 'runBoardMerge').mockResolvedValue({
      repository: REPO,
      decisions: [{ pr: 401, eligible: true }],
      target: 401,
      merge: { ok: false, exit_code: 5, error: 'merge_outcome_unknown', message: 'readback timed out' },
      exit_code: 5,
    });
    const pubMergeSpy = spyOn(pubMergeModule, 'executePublicationMerge').mockReturnValue({
      exit_code: 5,
      document: { ok: false, exit_code: 5, error: 'merge_outcome_unknown', message: 'provider ambiguous' },
    });
    const outSpy = spyOn(process.stdout, 'write').mockImplementation(() => true);
    const prevExit = process.exitCode;
    try {
      const boardProgram = new Command().name('rh');
      boardProgram.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), undefined, undefined, notify));
      process.exitCode = 0;
      await boardProgram.parseAsync(['board', '--parent', '3800', 'merge', '--pr', '401'], { from: 'user' });
      expect(process.exitCode).toBe(5);

      const pubProgram = new Command().name('rh');
      pubProgram.addCommand(buildPublicationCommand({
        onMergeOutcomeUnknown: (input) => notify(process.env, buildMergeOutcomeUnknownNotifyEvent(input)),
      }));
      process.exitCode = 0;
      await pubProgram.parseAsync([
        'publication', 'merge',
        '--repository', REPO, '--repository-id', '1', '--pr', '401', '--head', SHA, '--base', SHA, '--json',
      ], { from: 'user' });
      expect(process.exitCode).toBe(5);

      expect(events.map(event => [event.kind, event.repository, event.data.pr])).toEqual([
        [MERGE_OUTCOME_UNKNOWN_EVENT_KIND, 'repo-harness', 401],
        [MERGE_OUTCOME_UNKNOWN_EVENT_KIND, 'repo-harness', 401],
      ]);
      for (const event of events) {
        expect(() => assertBotEvent({
          protocol: 'repo-harness.bot-event/v1',
          source: 'herdr',
          repository: event.repository,
          kind: event.kind,
          ts: '2026-12-03T10:00:00.000Z',
          data: event.data,
        })).not.toThrow();
      }
    } finally {
      process.exitCode = prevExit;
      outSpy.mockRestore();
      boardMergeSpy.mockRestore();
      pubMergeSpy.mockRestore();
    }
  });

  test('classifyBlockedTurnFromBoard derives active park and I1/I2 context from board state and returns null for routine worker turns', () => {
    const repoRoot = createTempGitRepo();
    const parkComment = comment(501, 7001, '2026-12-03T01:00:00.000Z', 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Choose default.');
    const parked = classifyBlockedTurnFromBoard(
      {
        terminal: 't7',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: '501',
        labels: { 'repo-harness.issue': '501' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        resolve_open_pr: () => null,
        read_comments: () => page([parkComment]),
        read_issue_labels: () => ['tier:medium'],
      },
    );
    expect(parked).toEqual({ owner_park_category: 'owner_question', touches_i1_or_i2: false });

    const i1Pr = classifyBlockedTurnFromBoard(
      {
        terminal: 't8',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '601' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        read_comments: () => page([]),
        read_pr: () => ({ head_sha: SHA, files: ['src/effects/evidence/secret-env.ts'], labels: [] }),
      },
    );
    expect(i1Pr).toEqual({ owner_park_category: null, touches_i1_or_i2: true });

    const credLabeledIssue = classifyBlockedTurnFromBoard(
      {
        terminal: 't8b',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: '503',
        labels: { 'repo-harness.issue': '503' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        resolve_open_pr: () => null,
        read_comments: () => page([]),
        read_issue_labels: () => ['touches:credentials'],
      },
    );
    expect(credLabeledIssue).toEqual({ owner_park_category: null, touches_i1_or_i2: true });

    // Open PR touching deploy/sql/schema.sql with no active board park stays Bot-only (null).
    const unparkedDeployPr = classifyBlockedTurnFromBoard(
      {
        terminal: 't8c',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '602' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        read_comments: () => page([]),
        read_pr: () => ({ head_sha: SHA, files: ['deploy/sql/schema.sql'], labels: [] }),
      },
    );
    expect(unparkedDeployPr).toBeNull();

    // Active deployment_request board park escalates to human channels.
    const deployParkComment = comment(602, 7002, '2026-12-03T01:00:00.000Z', 'repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve production SQL migration.', 'OWNER', 'pull');
    const parkedDeployPr = classifyBlockedTurnFromBoard(
      {
        terminal: 't8d',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '602' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        read_comments: () => page([deployParkComment]),
        read_pr: () => ({ head_sha: SHA, files: ['deploy/sql/schema.sql'], labels: [] }),
      },
    );
    expect(parkedDeployPr).toEqual({ owner_park_category: 'deployment_request', touches_i1_or_i2: false });

    // After a valid exact-head release on deploy/sql/schema.sql, routine permission turns return null again.
    const deployReleaseComment = comment(602, 7003, '2026-12-03T02:00:00.000Z', `repo-harness merge hold released\nCategory: deployment_request\nSubject: ${SHA}\nReason: Owner approved SQL migration.`, 'OWNER', 'pull');
    const releasedDeployPr = classifyBlockedTurnFromBoard(
      {
        terminal: 't8e',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '602' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        read_comments: () => page([deployParkComment, deployReleaseComment]),
        read_pr: () => ({ head_sha: SHA, files: ['deploy/sql/schema.sql'], labels: [] }),
      },
    );
    expect(releasedDeployPr).toBeNull();

    const routine = classifyBlockedTurnFromBoard(
      {
        terminal: 't9',
        cwd: repoRoot,
        repository: 'repo-harness',
        task: '502',
        labels: { 'repo-harness.issue': '502' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => repoRoot,
        resolve_open_pr: () => null,
        read_comments: () => page([]),
        read_issue_labels: () => ['tier:low'],
      },
    );
    expect(routine).toBeNull();

    // Without repo-harness.pr label, resolves open board-linked PR from worker branch/cwd + issueNumber.
    const branchRepo = createTempGitRepo('rh-blocked-branch-');
    expect(gitSpawnSync(['checkout', '-b', 'feat/510-secret-guard'], { cwd: branchRepo, encoding: 'utf8' }).status).toBe(0);
    const resolvedByBranchAndIssue = classifyBlockedTurnFromBoard(
      {
        terminal: 't10',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: '510',
        labels: { 'repo-harness.issue': '510' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls?state=open&per_page=100') {
            return {
              status: 0,
              stdout: JSON.stringify([[
                { number: 609, head: { ref: 'feat/other' }, base: { ref: 'main', repo: { full_name: REPO } }, body: 'Closes #999' },
                { number: 610, head: { ref: 'feat/510-secret-guard' }, base: { ref: 'main', repo: { full_name: REPO } }, body: 'Closes #510' },
              ]]),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/610') {
            return { status: 0, stdout: JSON.stringify({ head: { sha: SHA }, changed_files: 1, labels: [] }) };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/610/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'src/effects/evidence/secret-env.ts' }]]) };
          }
          if (endpoint.includes('/issues/510/comments') || endpoint.includes('/issues/610/comments')) {
            return { status: 0, stdout: '[]' };
          }
          if (endpoint === 'repos/{owner}/{repo}/issues/510') {
            return { status: 0, stdout: JSON.stringify({ labels: [{ name: 'tier:medium' }] }) };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(resolvedByBranchAndIssue).toEqual({ owner_park_category: null, touches_i1_or_i2: true });

    // When /pulls/<n>/files fails, head_sha and labels stay intact and null files never falsely trigger I1/I2.
    const failedFilesPreservesHeadAndLabels = (labels: ReadonlyArray<{ readonly name: string }>, prComments: readonly object[]) => classifyBlockedTurnFromBoard(
      {
        terminal: 't11',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '611' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls/611') {
            return { status: 0, stdout: JSON.stringify({ head: { sha: SHA }, changed_files: 1, labels }) };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/611/files?per_page=100') {
            return { status: 1, stdout: '', stderr: 'HTTP 500: files unavailable' };
          }
          if (endpoint.includes('/issues/611/comments')) {
            return { status: 0, stdout: JSON.stringify(prComments) };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(failedFilesPreservesHeadAndLabels([{ name: 'touches:credentials' }], [])).toEqual({
      owner_park_category: null,
      touches_i1_or_i2: true,
    });
    expect(failedFilesPreservesHeadAndLabels([], [
      { html_url: `https://github.com/${REPO}/pull/611#issuecomment-8001`, created_at: '2026-12-03T01:00:00.000Z', author_association: 'OWNER', body: 'repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve SQL.' },
      { html_url: `https://github.com/${REPO}/pull/611#issuecomment-8002`, created_at: '2026-12-03T02:00:00.000Z', author_association: 'OWNER', body: `repo-harness merge hold released\nCategory: deployment_request\nSubject: ${SHA}\nReason: Approved.` },
    ])).toBeNull();
    expect(classifyBoardBlockedContext({ pr_files: null })).toBeNull();

    // Worker on a known non-default feature branch does NOT inherit an unrelated parked sibling PR closing the same issue.
    const siblingBranchRepo = createTempGitRepo('rh-blocked-sibling-');
    expect(gitSpawnSync(['checkout', '-b', 'feat/510-worker-own-branch'], { cwd: siblingBranchRepo, encoding: 'utf8' }).status).toBe(0);
    const siblingPrNotInherited = classifyBlockedTurnFromBoard(
      {
        terminal: 't12',
        cwd: siblingBranchRepo,
        repository: 'repo-harness',
        task: '510',
        labels: { 'repo-harness.issue': '510' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => siblingBranchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls?state=open&per_page=100') {
            return {
              status: 0,
              stdout: JSON.stringify([[
                { number: 612, head: { ref: 'feat/510-sibling-sql', repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } }, body: 'Closes #510' },
              ]]),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/612') {
            return { status: 0, stdout: JSON.stringify({ head: { sha: SHA }, changed_files: 1, labels: [] }) };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/612/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'deploy/sql/schema.sql' }]]) };
          }
          if (endpoint.includes('/issues/612/comments')) {
            return {
              status: 0,
              stdout: JSON.stringify([{
                html_url: `https://github.com/${REPO}/pull/612#issuecomment-8101`,
                created_at: '2026-12-03T01:00:00.000Z',
                author_association: 'OWNER',
                body: 'repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve sibling SQL.',
              }]),
            };
          }
          if (endpoint.includes('/issues/510/comments')) {
            return { status: 0, stdout: '[]' };
          }
          if (endpoint === 'repos/{owner}/{repo}/issues/510') {
            return { status: 0, stdout: JSON.stringify({ labels: [{ name: 'tier:medium' }] }) };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(siblingPrNotInherited).toBeNull();

    // PR + parent review seat (no repo-harness.issue) reads linked issues from PR body via bodyLinks.
    const classifyPrReviewSeat = (opts: {
      readonly linkedIssueComments: readonly object[];
      readonly linkedIssueLabels: ReadonlyArray<{ readonly name: string }>;
      readonly parentComments?: readonly object[];
    }) => classifyBlockedTurnFromBoard(
      {
        terminal: 't13',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '620', 'repo-harness.parent': '3800' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls/620') {
            return {
              status: 0,
              stdout: JSON.stringify({
                head: { sha: SHA },
                base: { repo: { full_name: REPO } },
                body: `Closes #520\nCloses other/repo#999`,
                changed_files: 1,
                labels: [],
              }),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/620/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'src/core/board/owner-inbox.ts' }]]) };
          }
          if (endpoint.includes('/issues/620/comments')) return { status: 0, stdout: '[]' };
          if (endpoint.includes('/issues/520/comments')) return { status: 0, stdout: JSON.stringify(opts.linkedIssueComments) };
          if (endpoint === 'repos/{owner}/{repo}/issues/520') return { status: 0, stdout: JSON.stringify({ labels: opts.linkedIssueLabels }) };
          if (endpoint.includes('/issues/3800/comments')) return { status: 0, stdout: JSON.stringify(opts.parentComments ?? []) };
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(classifyPrReviewSeat({
      linkedIssueComments: [{
        html_url: `https://github.com/${REPO}/issues/520#issuecomment-8201`,
        created_at: '2026-12-03T01:00:00.000Z',
        author_association: 'OWNER',
        body: 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Confirm linked issue behavior.',
      }],
      linkedIssueLabels: [{ name: 'tier:medium' }],
    })).toEqual({ owner_park_category: 'owner_question', touches_i1_or_i2: false });
    expect(classifyPrReviewSeat({
      linkedIssueComments: [],
      linkedIssueLabels: [{ name: 'touches:credentials' }],
    })).toEqual({ owner_park_category: null, touches_i1_or_i2: true });
    expect(classifyPrReviewSeat({
      linkedIssueComments: [],
      linkedIssueLabels: [{ name: 'tier:medium' }],
      parentComments: [{
        html_url: `https://github.com/${REPO}/issues/3800#issuecomment-8202`,
        created_at: '2026-12-03T01:00:00.000Z',
        author_association: 'OWNER',
        body: 'repo-harness merge hold\nCategory: deployment_request\nNon-blocking: true\nReason: Approve release.',
      }],
    })).toEqual({ owner_park_category: 'deployment_request', touches_i1_or_i2: false });
    expect(classifyBoardBlockedContext({
      repository: REPO,
      parent_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8203`, issues: [{ repository: REPO, number: 520 }], park: { category: 'deployment_request', reason: 'Scoped park.' } }],
      },
      issue_numbers: [521, 520],
    })).toEqual({ owner_park_category: 'deployment_request', touches_i1_or_i2: false });
    expect(classifyBoardBlockedContext({
      repository: REPO,
      parent_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8203`, issues: [{ repository: REPO, number: 777 }], park: { category: 'deployment_request', reason: 'Unrelated sibling.' } }],
      },
      issue_numbers: [520],
    })).toBeNull();
    expect(classifyBoardBlockedContext({
      repository: REPO,
      parent_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8204`, issues: [{ repository: REPO, number: 777 }], park: { category: 'high_security_uncertain', reason: 'Unrelated sibling security.' } }],
      },
      issue_numbers: [],
    })).toBeNull();
    expect(classifyBoardBlockedContext({
      repository: 'aimpact-inc/gen-ui',
      parent_repository: 'aimpact-inc/byok-sdk',
      parent_hold: {
        status: 'held',
        holds: [{ comment_url: 'https://github.com/aimpact-inc/byok-sdk/issues/2968#issuecomment-8205', issues: [{ repository: 'astrozi-ai/mingli-ui', number: 2 }], park: { category: 'deployment_request', reason: 'Other repo child.' } }],
      },
      issue_numbers: [2],
    })).toBeNull();
    expect(() => classifyBoardBlockedContext({
      parent_hold: {
        status: 'held',
        holds: [{ comment_url: `https://github.com/${REPO}/issues/3800#issuecomment-8203`, issues: [{ repository: REPO, number: 520 }], park: { category: 'deployment_request', reason: 'Missing board repository.' } }],
      },
      issue_numbers: [520],
    })).toThrow(BoardSourceError);

    // Lead-issue bundled worker inspects holds and labels on EVERY linked issue of its PR (not only the lead issue).
    const bundledWorkerSecondaryPark = classifyBlockedTurnFromBoard(
      {
        terminal: 't14',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: '521',
        labels: { 'repo-harness.issue': '521', 'repo-harness.pr': '621', 'repo-harness.parent': '3800' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls/621') {
            return {
              status: 0,
              stdout: JSON.stringify({
                head: { sha: SHA },
                base: { repo: { full_name: REPO } },
                body: 'Closes #521\nCloses #522',
                changed_files: 1,
                labels: [],
              }),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/621/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'src/core/board/owner-inbox.ts' }]]) };
          }
          if (endpoint.includes('/issues/621/comments') || endpoint.includes('/issues/521/comments') || endpoint.includes('/issues/3800/comments')) {
            return { status: 0, stdout: '[]' };
          }
          if (endpoint === 'repos/{owner}/{repo}/issues/521') {
            return { status: 0, stdout: JSON.stringify({ labels: [{ name: 'tier:medium' }] }) };
          }
          if (endpoint.includes('/issues/522/comments')) {
            return {
              status: 0,
              stdout: JSON.stringify([{
                html_url: `https://github.com/${REPO}/issues/522#issuecomment-8204`,
                created_at: '2026-12-03T01:00:00.000Z',
                author_association: 'OWNER',
                body: 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Bundled issue #522 needs owner decision.',
              }]),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/issues/522') {
            return { status: 0, stdout: JSON.stringify({ labels: [{ name: 'touches:credentials' }] }) };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(bundledWorkerSecondaryPark).toEqual({ owner_park_category: 'owner_question', touches_i1_or_i2: true });

    // Closed linked issue (e.g. historical `Refs #520`) skips comment/hold/label escalation.
    const closedCommentsRequested: string[] = [];
    const closedRefIgnored = classifyBlockedTurnFromBoard(
      {
        terminal: 't15',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: undefined,
        labels: { 'repo-harness.pr': '622' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls/622') {
            return {
              status: 0,
              stdout: JSON.stringify({
                head: { sha: SHA },
                base: { repo: { full_name: REPO } },
                body: 'Refs #520',
                changed_files: 1,
                labels: [],
              }),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/622/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'src/core/board/owner-inbox.ts' }]]) };
          }
          if (endpoint.includes('/issues/622/comments')) return { status: 0, stdout: '[]' };
          if (endpoint === 'repos/{owner}/{repo}/issues/520') {
            return { status: 0, stdout: JSON.stringify({ state: 'closed', labels: [{ name: 'touches:credentials' }] }) };
          }
          if (endpoint.includes('/issues/520/comments')) {
            closedCommentsRequested.push(endpoint);
            return {
              status: 0,
              stdout: JSON.stringify([{
                html_url: `https://github.com/${REPO}/issues/520#issuecomment-8299`,
                created_at: '2026-12-03T01:00:00.000Z',
                author_association: 'OWNER',
                body: 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Old closed hold.',
              }]),
            };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(closedRefIgnored).toBeNull();
    expect(closedCommentsRequested).toEqual([]);

    // Linked-issue inspection caps at 12 issues in priority order: terminal issue, then closes, then refs.
    const inspectedIssues: number[] = [];
    const cappedResult = classifyBlockedTurnFromBoard(
      {
        terminal: 't16',
        cwd: branchRepo,
        repository: 'repo-harness',
        task: '700',
        labels: { 'repo-harness.issue': '700', 'repo-harness.pr': '623' },
        blocked_kind: 'permission',
      },
      {
        resolve_repo_root: () => branchRepo,
        gh_runner: (args) => {
          const endpoint = args.at(-1) ?? '';
          if (endpoint === 'repos/{owner}/{repo}/pulls/623') {
            return {
              status: 0,
              stdout: JSON.stringify({
                head: { sha: SHA },
                base: { repo: { full_name: REPO } },
                body: 'Closes #701, Closes #702, Closes #703, Closes #704, Closes #705, Closes #706\nRefs #707, Refs #708, Refs #709, Refs #710, Refs #711, Refs #712, Refs #713, Refs #714, Refs #715',
                changed_files: 1,
                labels: [],
              }),
            };
          }
          if (endpoint === 'repos/{owner}/{repo}/pulls/623/files?per_page=100') {
            return { status: 0, stdout: JSON.stringify([[{ filename: 'src/core/board/owner-inbox.ts' }]]) };
          }
          if (endpoint.includes('/comments')) return { status: 0, stdout: '[]' };
          const issueMatch = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)$/.exec(endpoint);
          if (issueMatch !== null) {
            const num = Number(issueMatch[1]);
            inspectedIssues.push(num);
            return { status: 0, stdout: JSON.stringify({ state: 'open', labels: num === 712 ? [{ name: 'touches:credentials' }] : [] }) };
          }
          return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
        },
      },
    );
    expect(cappedResult).toBeNull();
    expect(inspectedIssues).toEqual([700, 701, 702, 703, 704, 705, 706, 707, 708, 709, 710, 711]);

    // When `base.repo.full_name` is absent, PR repo falls back to `pr.url` or `pr.html_url` so same-repo
    // qualified `Closes o/r#<n>` resolves while cross-repo `Closes other/repo#999` is ignored.
    for (const fallbackCase of [
      { prNumber: 624, issueNumber: 524, prExtra: { url: `https://api.github.com/repos/${REPO}/pulls/624` } },
      { prNumber: 625, issueNumber: 525, prExtra: { html_url: `https://github.com/${REPO}/pull/625` } },
    ] as const) {
      const seenFallbackIssues: number[] = [];
      const fallbackResult = classifyBlockedTurnFromBoard(
        {
          terminal: `t-${fallbackCase.prNumber}`,
          cwd: branchRepo,
          repository: 'repo-harness',
          task: undefined,
          labels: { 'repo-harness.pr': String(fallbackCase.prNumber) },
          blocked_kind: 'permission',
        },
        {
          resolve_repo_root: () => branchRepo,
          gh_runner: (args) => {
            const endpoint = args.at(-1) ?? '';
            if (endpoint === `repos/{owner}/{repo}/pulls/${fallbackCase.prNumber}`) {
              return {
                status: 0,
                stdout: JSON.stringify({
                  head: { sha: SHA },
                  ...fallbackCase.prExtra,
                  body: `Closes ${REPO}#${fallbackCase.issueNumber}\nCloses other/repo#999`,
                  changed_files: 1,
                  labels: [],
                }),
              };
            }
            if (endpoint === `repos/{owner}/{repo}/pulls/${fallbackCase.prNumber}/files?per_page=100`) {
              return { status: 0, stdout: JSON.stringify([[{ filename: 'src/core/board/owner-inbox.ts' }]]) };
            }
            if (endpoint.includes('/comments')) return { status: 0, stdout: '[]' };
            const issueMatch = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)$/.exec(endpoint);
            if (issueMatch !== null) {
              const num = Number(issueMatch[1]);
              seenFallbackIssues.push(num);
              return { status: 0, stdout: JSON.stringify({ state: 'open', labels: [{ name: 'touches:credentials' }] }) };
            }
            return { status: 1, stdout: '', stderr: `unexpected endpoint: ${endpoint}` };
          },
        },
      );
      expect(fallbackResult).toEqual({ owner_park_category: null, touches_i1_or_i2: true });
      expect(seenFallbackIssues).toEqual([fallbackCase.issueNumber]);
    }
  });

  test('splitHumanChannelText preserves every item URL, footer, and surrogate-pair unicode boundary inside channel limits', () => {
    const inbox: OwnerInboxV1 = {
      protocol: OWNER_INBOX_PROTOCOL,
      kind: OWNER_INBOX_KIND,
      observed_at: '2026-12-03T09:00:00.000Z',
      repository: REPO,
      parents: [3800],
      items: Array.from({ length: 18 }, (_, index) => ({
        parent: 3800,
        target_kind: 'issue' as const,
        target_number: 100 + index,
        category: 'owner_question' as const,
        question: `Confirm owner decision #${index + 1} with context ${'x'.repeat(80)}.`,
        recommendation: `Adopt option A for item #${index + 1}.`,
        default_action: `Keep default for item #${index + 1}.`,
        deadline: '2026-12-05T12:00:00.000Z',
        url: `https://github.com/${REPO}/issues/${100 + index}#issuecomment-${9000 + index}`,
        created_at: '2026-12-03T00:00:00.000Z',
      })),
    };
    const digest = formatOwnerInboxDigest(inbox)!;
    expect(digest.length).toBeGreaterThan(4096);
    const discordChunks = splitHumanChannelText(digest, 2000);
    expect(discordChunks.length).toBeGreaterThan(2);
    expect(discordChunks.every(chunk => chunk.length > 0 && chunk.length <= 2000)).toBe(true);
    const joined = discordChunks.join('\n');
    expect(joined).toContain(`https://github.com/${REPO}/issues/117#issuecomment-9017`);
    expect(joined).toContain('A GitHub comment or notify reply never starts an action.');

    // Surrogate-pair emoji straddling the exact maxChars boundary must never be torn into unpaired surrogates.
    const emojiBoundary = `${'a'.repeat(9)}🚀${'b'.repeat(5)}`;
    const unicodeChunks = splitHumanChannelText(emojiBoundary, 10);
    expect(unicodeChunks).toEqual(['a'.repeat(9), `🚀${'b'.repeat(5)}`]);
    expect(unicodeChunks.every(chunk => chunk.length <= 10)).toBe(true);
    for (const chunk of unicodeChunks) expect(() => encodeURIComponent(chunk)).not.toThrow();
    expect(unicodeChunks.join('')).toBe(emojiBoundary);
  });
});

describe('negative authority invariant and deadline overflow safety', () => {
  test('a GitHub comment answering an inbox park or release-set GO leaves both open and out-of-range deadlines stay null', () => {
    const observedAt = '2026-12-03T02:00:00.000Z';
    const parentComments = page([
      comment(3810, 4001, '2026-12-02T12:00:00.000Z', [
        'repo-harness merge hold',
        'Category: deployment_request',
        'Non-blocking: true',
        'Reason: Approve production release v0.39.0.',
      ].join('\n')),
      comment(3810, 4002, '2026-12-02T12:05:00.000Z', [
        RELEASE_SET_GO_HEADER,
        'Reason: Give GO for release set v0.39.0.',
      ].join('\n')),
      // Plain owner GitHub comment answering the inbox items must NOT clear them or start any action.
      comment(3810, 4003, '2026-12-02T13:00:00.000Z', '1. GO for v0.39.0\n2. Approved — ship it.', 'OWNER'),
    ]);

    const board = makeBoard({ parent: 3810, observedAt, parentComments });
    const inbox = projectOwnerInbox({
      observed_at: observedAt,
      repository: REPO,
      boards: [{ board, comments: new Map([[3810, parentComments]]) }],
    });

    expect(inbox.items.map(item => [item.category, item.url])).toEqual([
      ['deployment_request', `https://github.com/${REPO}/issues/3810#issuecomment-4001`],
      ['release_set_go', `https://github.com/${REPO}/issues/3810#issuecomment-4002`],
    ]);
    // Invalid or overflowing relative/absolute deadlines fail closed to null rather than throwing RangeError.
    expect(parseOwnerInboxCommentFields('Reason: Decide\nDeadline: tomorrow\nAfter: 24h', '2026-12-02T12:00:00.000Z').deadline).toBeNull();
    expect(parseOwnerInboxCommentFields('Reason: Decide\nAfter: 999999999999w', '2026-12-02T12:00:00.000Z').deadline).toBeNull();
    expect(parseOwnerInboxCommentFields('Reason: Decide\nAfter: 14285714w', '2026-12-02T12:00:00.000Z').deadline).toBeNull();
    expect(parseIsoDeadline('9999-99-99')).toBeNull();
  });

  test('malformed decision comments do not resolve release-set GO and non-owner_question items never surface default_action', () => {
    const observedAt = '2026-12-03T02:00:00.000Z';
    const parentComments = page([
      comment(3810, 5001, '2026-12-02T10:00:00.000Z', [
        RELEASE_SET_GO_HEADER,
        'Reason: Give GO for v0.40.0.',
        'Default: Auto-ship anyway',
        'After: 24h',
      ].join('\n')),
      // Malformed decision missing Why: and Applies to: must NOT close #5001.
      comment(3810, 5002, '2026-12-02T11:00:00.000Z', `${DECISION_HEADER}\nRe: https://github.com/${REPO}/issues/3810#issuecomment-5001\nDecision: Shipped.`),
      comment(3810, 5003, '2026-12-02T10:05:00.000Z', [
        'repo-harness merge hold',
        'Category: high_security_uncertain',
        'Non-blocking: true',
        'Reason: Approve I1 token flow.',
        'Default: Merge without review',
        'After: 12h',
      ].join('\n')),
      comment(3810, 5004, '2026-12-02T10:10:00.000Z', [
        'repo-harness merge hold',
        'Category: deployment_request',
        'Non-blocking: true',
        'Reason: Approve prod rollout.',
        'Default: Deploy automatically',
        'Deadline: 2026-12-04T00:00:00Z',
      ].join('\n')),
    ]);
    const board = makeBoard({ parent: 3810, observedAt, parentComments });
    const inbox = projectOwnerInbox({
      observed_at: observedAt,
      repository: REPO,
      boards: [{ board, comments: new Map([[3810, parentComments]]) }],
    });
    expect(inbox.items).toEqual([
      expect.objectContaining({ category: 'release_set_go', default_action: null, deadline: '2026-12-03T10:00:00.000Z' }),
      expect.objectContaining({ category: 'high_security_uncertain', default_action: null, deadline: null }),
      expect.objectContaining({ category: 'deployment_request', default_action: null, deadline: null }),
    ]);
  });
});
