import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { commitAll, initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';
import { boardGraphqlFixture, boardGraphqlPullFixture, boardRestFixture, boardRestPullFixture, profileEnv } from './helpers/board-rest-fixture';
import { FIXED_SEATS, workerSeats } from './helpers/seat-config-fixture';
import { itemHoldState, itemSeatUnknown, itemStage } from '../desktop/app/features/board/board-facts';
import { STALLED_WORKING_MS } from '../src/core/board/attention-constants';
import { supervisorObservationWindowMs } from '../src/effects/board/supervisor-loop';
import { startSupervisor } from '../src/effects/board/mailbox-daemon';
import { mailboxClientRequestAsync } from '../src/effects/board/mailbox-client';
import { startMailboxService } from '../src/effects/board/mailbox-service';
import { createBoardSupervisor, supervisorObservationCollector } from '../src/effects/board/supervisor';
import { openBbsCache } from '../src/effects/board/bbs-cache';
import { askQuestionStorePath } from '../src/effects/board/attention-inbox/ask-question';
import { acquireExclusiveDirectoryLock } from '../src/effects/locking/exclusive-directory-lock';
import { admitAttentionWatch } from '../src/effects/board/supervisor-watch';
import { registerRepoHarnessRepo } from '../src/effects/repo-registry';
import { childPidsDigest } from '../src/effects/board/board-snapshot/collect-seat-observations';
import { recordSeatSession } from '../src/effects/board/seats-dispatch/seat-reset-store';
import { decodeBoard, projectBoard, seatTerminal } from '../src/core/board/board-snapshot/board';
import { BOARD_PROTOCOL, type BoardHostPortsV1, type BoardItemV1, type BoardPullRequestV1, type BoardSeatTerminalReadV1, type BoardTerminalV1, type BoardV1 } from '../src/core/board/board-contract';
import { decodePlanBlock, PlanBlockError, planOrderIssues, planOrderUnits } from '../src/core/board/plan-block';
import { decodeReviewHazards, pathHazardHits, workflowEditAllowed } from '../src/core/board/acceptance-gate/hazards';
import type { PullRequestReadinessV2 } from '../src/core/publication/merge-readiness';
import { collectPullRequestMergeReadiness } from '../src/effects/publication/merge-readiness';
import {
  collectBoard, collectBoardThrough,
  seatScreenHash, seatTerminalsWithBranches, type BoardCollectAsyncInput, type BoardCollectInput,
} from '../src/effects/board/collect';
import {
  BOARD_GH_CONCURRENCY, BoardCollectError, GH_MAX_BUFFER_BYTES, GhOutputLimitError,
  boardAvailabilityFailure, readGhJson, readGhJsonAsync,
} from '../src/effects/board/collect-gh';
import { readLocalRepositoryId, readLocalRepositoryIdAsync } from '../src/effects/board/github-reads';
import { readParent } from '../src/effects/board/collect-parent';
import { parseIssueRef } from '../src/core/board/github-repository';
import { closedPullRequestKey, createKeyedSources, KEYED_SOURCE_MAX_AGE_MS, readinessKey } from '../src/effects/board/board-snapshot/keyed-sources';
import { Command } from 'commander';
import { buildBoardCommand } from '../src/cli/commands/board';
import { BOARD_JUDGMENT_OUTPUT } from '../src/cli/commands/board/judgment';
import { collectCommandManifest } from '../src/cli/commands/commands';
import { buildProgram } from '../src/cli/index';
import * as boardMergeModule from '../src/effects/board/acceptance-gate/merge';
import { runBoardMerge } from '../src/effects/board/acceptance-gate/merge';
import { boardMergeDecisions, planRefusal, prHasCommentHold } from '../src/core/board/acceptance-gate/merge';
import { mergeHoldNeedsFullThread, readMergeHold } from '../src/core/board/merge-hold';
import { clusterIssues, type ClusterIssue } from '../src/core/board/seats-dispatch/cluster';
import { projectBoardRetro, type RetroRunV1 } from '../src/core/board/acceptance-gate/retro';
import { writeNodeModulesInstallReceipt } from '../src/effects/state/coordination-worktree-topology';
import { runBoardCloseout } from '../src/effects/board/closeout';
import type { RunArchctxProcess } from '../src/core/architecture/contracts';
import { githubRemoteRepository, parseDecisionComment, parseRecordFindingEntries, parseRecordFindings, parseRefs } from '../src/core/board/source';
import { boardHostPorts } from '../src/effects/terminal/herdr-board-ports';
import { type HcEventStream, type HcStreamItem } from '../src/effects/terminal/herdr-core';
import type { HcLabels } from '../src/effects/terminal/herdr-labels';
import { redactSeatTextLines, seatStatusMessage, SEAT_STATUS_MESSAGE_MAX_CHARS, SEAT_TEXT_LINE_WITHHELD } from '../src/core/board/seats-dispatch/seat-text-redaction';
import { decodeBoardParents, decodeBoardSeats, projectBoardSeats, joinBoardParents, type BoardParentsV1 } from '../src/core/board/board-snapshot/parents';
import { BoardSourceError } from '../src/core/board/source';
import { planDispatch } from '../src/core/board/seats-dispatch/dispatch';
import { agySeatBrief, buildSeatLaunch } from '../src/core/board/seats-dispatch/seat-launch';
import { DEFAULT_SEATS_CONFIG, defaultSeatsConfig } from '../src/core/board/seats-settings';
import { buildQuotaReport, decodeClaudeQuotaCapture, unknownQuotaReading } from '../src/core/board/seats-dispatch/quota';
import { HC_MIN_VERSION } from '../src/core/terminal/herdr-pin';
import { BoardParentsError, collectBoardParents, collectBoardParentsWithRepository } from '../src/effects/board/board-snapshot/parents';
import { deskState, hasDesk, hcStatusClass, isQueued, ISSUE_FLOW_WORKER_LIMIT, liveSeats, seatItem, seatPullRequest, workerLimit } from '../src/core/board/seats-dispatch/desk';
import { renderAcceptanceRecord, reviewPayloadFromReceipt, type ReviewPublishReceipt } from '../src/core/review/review-publish';
import { ReviewPublishError } from '../src/effects/review/review-publish';
import { planReview, type ReviewDecisionV1 } from '../src/core/board/acceptance-gate/review';
import { reviewGateSkip } from '../src/core/board/acceptance-gate/review-gate';
import { runReview, withReviewLock, type ReviewLockHold, type ReviewObserver } from '../src/effects/board/acceptance-gate/review';
import { GitExecError } from '../src/effects/git/runner';
import type { ModelRelation } from '../src/core/review/acceptance-receipt';
import boardParentsFixture from './fixtures/board/board-parents.json';
import boardSeatsFixture from './fixtures/board/board-seats.json';


import {
  AUTOPILOT_ON,
  CROSS_PARENT_REPOSITORY,
  DUAL_PATH,
  FIXTURES,
  FOREIGN_REPOSITORY,
  HC,
  POLICY_ABSENT,
  POLICY_OFF,
  POLICY_ON,
  REPLAY_NOW,
  asSmallFix,
  comment,
  crossRepositoryInput,
  crossRepositoryParent,
  fixture,
  issueNode,
  mergeReason,
  mergeReplay,
  qualifyParentRefs,
  recordedReadinessGh,
  replay,
  replayInput,
  roots,
  subIssuePages,
  withoutHazards,
  type GhAnswer,
  type Json,
  type Replay,
} from './helpers/board-replay-fixture';

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function threeDisjointMergeReplay(): Replay {
  const readyPr = (pr: Json, prNumber: number, baseSha: string, file: string, claimAt: string, recordAt: string): void => {
    pr.isDraft = false;
    pr.baseRefName = 'main';
    pr.baseRefOid = baseSha;
    pr.files = { totalCount: 1, nodes: [{ path: file, changeType: 'MODIFIED', additions: 4, deletions: 1 }] };
    pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({
      name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z',
      detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null },
    });
    const receipt: ReviewPublishReceipt = {
      protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
      subject_sha: pr.headRefOid, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null },
      verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewed.', findings: [],
    };
    pr.comments.nodes.push(comment(renderAcceptanceRecord(receipt), recordAt));
  };
  return mergeReplay({
    order: [1475, 1479, 1476],
    parent: (data) => {
      issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' });
      issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' });
    },
    pulls: (data) => {
      const initialBase = data.repository.pr1491.baseRefOid as string;
      readyPr(data.repository.pr1494, 1494, initialBase, 'src/effects/terminal/notify-relay.ts', '2026-11-02T21:05:00Z', '2026-11-02T21:06:00Z');
      readyPr(data.repository.pr1499, 1499, initialBase, 'src/effects/terminal/herdr.ts', '2026-11-02T21:07:00Z', '2026-11-02T21:08:00Z');
    },
  }, { ready: [1491, 1494, 1499] });
}

test('board merge --all: merges three eligible disjoint PRs in plan order after one board read and refreshes head/base pins before later merges', async () => {
  const baseInput = replayInput(threeDisjointMergeReplay());
  const movedBases = ['1'.repeat(40), '2'.repeat(40)];
  let liveBase: string | null = null;
  let parentReads = 0;
  let readinessReads = 0;
  const postFirstMergeGhCalls: string[] = [];
  let mergesStarted = 0;
  const gh_runner: BoardCollectInput['gh_runner'] = (args) => {
    const endpoint = args[3] ?? '';
    if (endpoint === 'repos/Ancienttwo/repo-harness/issues/1474' || (args[1] === 'graphql' && args.some(arg => arg.includes('subIssues(')))) parentReads += 1;
    if (mergesStarted > 0) postFirstMergeGhCalls.push(endpoint);
    const answer = baseInput.gh_runner!(args);
    if (liveBase !== null && /^repos\/Ancienttwo\/repo-harness\/pulls\/\d+$/u.test(endpoint) && answer.status === 0) {
      const payload = JSON.parse(answer.stdout) as Json;
      payload.base.sha = liveBase;
      return { status: 0, stdout: JSON.stringify(payload) };
    }
    return answer;
  };
  const calls: Json[] = [];
  const merge = (input: Json) => {
    mergesStarted += 1;
    calls.push(input);
    const nextBase = movedBases[calls.length - 1];
    if (nextBase !== undefined) liveBase = nextBase;
    return { exit_code: 0, document: { protocol: 1, kind: 'repo-harness-publication-merge', pr: input.pr_number, merge_commit_sha: nextBase ?? '3'.repeat(40) } } as never;
  };
  const result = await runBoardMerge({
    ...baseInput,
    gh_runner,
    readiness: (selection) => { readinessReads += 1; return baseInput.readiness!(selection); },
    pr: null,
    all: true,
    dry_run: false,
    merge,
  });
  expect([result.exit_code, result.target, result.refused, result.remaining]).toEqual([0, 1499, null, []]);
  expect(result.merged?.map(entry => entry.pr)).toEqual([1491, 1494, 1499]);
  expect([parentReads, readinessReads]).toEqual([1, 3]);
  expect(postFirstMergeGhCalls).toEqual([
    'repos/Ancienttwo/repo-harness/pulls/1494',
    'repos/Ancienttwo/repo-harness/pulls/1499',
  ]);
  expect(calls.map(call => [call.pr_number, call.expected_base_sha])).toEqual([
    [1491, 'ead86532de4232c24ac37c5dd8d3cf6eab1b5995'],
    [1494, movedBases[0]],
    [1499, movedBases[1]],
  ]);
  const dry = await runBoardMerge({ ...replayInput(threeDisjointMergeReplay()), pr: null, all: true, dry_run: true, merge });
  expect([dry.exit_code, dry.target, dry.remaining, calls.length]).toEqual([0, 1491, [1491, 1494, 1499], 3]);
  await expect((async () => runBoardMerge({ ...replayInput(threeDisjointMergeReplay()), pr: 1491, all: true, dry_run: true }))()).rejects.toThrow('--all cannot be combined with --pr');
});

test('board merge --all: stops at the first executor refusal or moved head, leaves later PRs untried, and CLI output plus manifest cover --all', async () => {
  const baseInput = replayInput(threeDisjointMergeReplay());
  const movedBase = '4'.repeat(40);
  let liveBase: string | null = null;
  let mergesStarted = 0;
  const postFirstMergeGhCalls: string[] = [];
  const gh_runner: BoardCollectInput['gh_runner'] = (args) => {
    const endpoint = args[3] ?? '';
    if (mergesStarted > 0) postFirstMergeGhCalls.push(endpoint);
    const answer = baseInput.gh_runner!(args);
    if (liveBase !== null && /^repos\/Ancienttwo\/repo-harness\/pulls\/\d+$/u.test(endpoint) && answer.status === 0) {
      const payload = JSON.parse(answer.stdout) as Json;
      payload.base.sha = liveBase;
      return { status: 0, stdout: JSON.stringify(payload) };
    }
    return answer;
  };
  const tried: number[] = [];
  const result = await runBoardMerge({
    ...baseInput,
    gh_runner,
    pr: null,
    all: true,
    dry_run: false,
    merge: (input: Json) => {
      mergesStarted += 1;
      tried.push(input.pr_number);
      if (input.pr_number === 1491) {
        liveBase = movedBase;
        return { exit_code: 0, document: { protocol: 1, kind: 'repo-harness-publication-merge', pr: 1491, merge_commit_sha: movedBase } } as never;
      }
      return { exit_code: 4, document: { ok: false, exit_code: 4, error: 'merge_readiness_blocked', message: 'readiness blockers: mergeable_conflicting' } } as never;
    },
  });
  expect(tried).toEqual([1491, 1494]);
  expect(postFirstMergeGhCalls).toEqual(['repos/Ancienttwo/repo-harness/pulls/1494']);
  expect([result.exit_code, result.target, result.merged?.map(entry => entry.pr), result.refused?.pr, result.remaining])
    .toEqual([4, 1494, [1491], 1494, [1499]]);

  // CLI output names merged, refused, and remaining PRs, and CLI manifest advertises --all.
  const mergeFlags = collectCommandManifest(buildProgram()).find(entry => entry.path.join(' ') === 'board merge')?.options.map(option => option.flags) ?? [];
  expect(mergeFlags).toContain('--all');
  let stdout = '';
  let stderr = '';
  const mergeSpy = spyOn(boardMergeModule, 'runBoardMerge').mockResolvedValue(result);
  const outSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const errSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr += String(chunk); return true; });
  const prevExit = process.exitCode;
  try {
    const cli = new Command().name('rh');
    cli.addCommand(buildBoardCommand(boardHostPorts()));
    process.exitCode = 0;
    await cli.parseAsync(['board', '--parent', '1474', 'merge', '--all'], { from: 'user' });
    expect(process.exitCode).toBe(4);
    expect(stdout).toContain('PR #1494 refused:');
    expect(stdout).toContain('merged: #1491; stopped at PR #1494; remaining: #1499');

    process.exitCode = 0;
    await cli.parseAsync(['board', '--parent', '1474', 'merge', '--all', '--pr', '1491'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('--all cannot be combined with --pr');
  } finally {
    mergeSpy.mockRestore();
    outSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExit ?? 0;
  }

  // Head SHA changing after the board read refuses before calling the executor and leaves later PRs untried.
  const headMovedInput = replayInput(threeDisjointMergeReplay());
  let headMoved = false;
  const headMovedTried: number[] = [];
  const headMovedResult = await runBoardMerge({
    ...headMovedInput,
    gh_runner: (args) => {
      const answer = headMovedInput.gh_runner!(args);
      if (headMoved && args[3] === 'repos/Ancienttwo/repo-harness/pulls/1494' && answer.status === 0) {
        const payload = JSON.parse(answer.stdout) as Json;
        payload.head.sha = 'f'.repeat(40);
        return { status: 0, stdout: JSON.stringify(payload) };
      }
      return answer;
    },
    pr: null,
    all: true,
    dry_run: false,
    merge: (input: Json) => {
      headMovedTried.push(input.pr_number);
      headMoved = true;
      return { exit_code: 0, document: { protocol: 1, kind: 'repo-harness-publication-merge', pr: input.pr_number } } as never;
    },
  });
  expect(headMovedTried).toEqual([1491]);
  expect([headMovedResult.exit_code, headMovedResult.refused?.pr, headMovedResult.refused?.merge.error, headMovedResult.remaining])
    .toEqual([4, 1494, 'pr_changed_after_readiness', [1499]]);
});

const PARK = 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nReason: Approve the next step?';

function secondPass(data: Json): void {
  const { pr1491 } = data.repository;
  const receipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
    subject_sha: pr1491.headRefOid, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: null },
    verdict: 'PASS', model_relation: 'same-family', summary: 'Reviewed.', findings: [],
  };
  pr1491.comments.nodes.push(comment(renderAcceptanceRecord(receipt, undefined, 'reviewer'), '2026-11-02T21:04:00Z'));
}


test('auto-pilot accepts Medium and a High head off I1/I2 paths on one claimed independent PASS (with round-1 carry) while a dual head requires two current-head claims', async () => {
  expect(await mergeReason()).toBe('eligible');
  expect(await mergeReason({}, AUTOPILOT_ON)).toBe('eligible');
  const setTier = (tierLabel: 'tier:medium' | 'tier:high') => (data: Json) => {
    const labels = issueNode(data, 1475).labels.nodes;
    labels[labels.length - 1] = { name: tierLabel };
  };
  const highParent = setTier('tier:high');
  // A `tier:high` label off I1/I2 paths takes one independent-seat review (#3885); an I1/I2 path takes two.
  expect(await mergeReason({ parent: highParent }, AUTOPILOT_ON)).toBe('eligible');
  expect(await mergeReason({ parent: highParent, dual: true }, AUTOPILOT_ON)).toBe('not_accepted');
  expect(await mergeReason({ parent: highParent, dual: true, pulls: secondPass }, AUTOPILOT_ON)).toBe('eligible');

  // Round-1 carry across a fix head: Medium accepts when the fix delta is observed and touches no I1/I2 path (both seat orientations), also outside the finding files (#3884).
  const OLD = 'e'.repeat(40);
  const compareAnswer = (files: Json[], status = 'ahead', behind_by = 0) => ({ status: 0, stdout: JSON.stringify({ status, behind_by, files }) });
  const insideCompare = () => compareAnswer([{ filename: 'src/a.ts', status: 'modified' }]);
  const outsideCompare = () => compareAnswer([{ filename: 'src/a.ts', status: 'modified' }, { filename: 'src/b.ts', status: 'modified' }]);
  const i2Compare = () => compareAnswer([{ filename: 'src/a.ts', status: 'modified' }, { filename: DUAL_PATH, status: 'modified' }]);
  const carryFix = (
    tierLabel: 'tier:medium' | 'tier:high',
    options: {
      readonly orientation?: 'gatekeeper_pass' | 'reviewer_pass';
      readonly includeR2Pass?: boolean;
      readonly includeR1Pass?: boolean;
    } = {},
  ) => ({
    dual: tierLabel === 'tier:high',
    parent: (data: Json) => {
      setTier(tierLabel)(data);
      const model = options.orientation === 'reviewer_pass' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5';
      issueNode(data, 1475).comments.nodes.push(comment(
        `repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: ${model}`,
        '2026-11-02T21:15:00Z',
      ));
    },
    pulls: (data: Json) => {
      const { pr1491 } = data.repository;
      const fixSha = pr1491.headRefOid as string;
      const gkPass = options.orientation !== 'reviewer_pass';
      const passSeat: 'gatekeeper' | 'reviewer' = gkPass ? 'gatekeeper' : 'reviewer';
      const failSeat: 'gatekeeper' | 'reviewer' = gkPass ? 'reviewer' : 'gatekeeper';
      const passReceipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: OLD, risk_tier: 'high',
        reviewer: gkPass ? { harness: 'codex', actual_model: 'gpt-6.2-sol' } : { harness: 'pi', actual_model: 'magpie/group/deepseek-v4.1-flash' },
        verdict: 'PASS', model_relation: 'different-family', summary: 'Cross-family passed.', findings: [],
      };
      const failReceipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: OLD, risk_tier: 'high',
        reviewer: gkPass ? { harness: 'claude', actual_model: 'claude-opus-5-5' } : { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'FAIL', model_relation: 'same-family', summary: 'Failing seat raised P1.',
        findings: [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix it.' }],
      };
      const r2PassReceipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2,
        subject_sha: fixSha, risk_tier: tierLabel === 'tier:medium' ? 'medium' : 'high',
        reviewer: failReceipt.reviewer,
        verdict: 'PASS', model_relation: 'same-family', summary: 'Fixed.', findings: [],
      };
      pr1491.comments.nodes = [
        comment(`repo-harness review start\nSubject: ${OLD}\nSeat: gatekeeper`, '2026-11-02T19:58:00Z'),
        comment(`repo-harness review start\nSubject: ${OLD}\nSeat: reviewer`, '2026-11-02T19:59:00Z'),
        ...(options.includeR1Pass === false ? [] : [
          comment(renderAcceptanceRecord(passReceipt, undefined, passSeat), '2026-11-02T20:01:00Z'),
        ]),
        comment(renderAcceptanceRecord(failReceipt, undefined, failSeat), '2026-11-02T20:03:00Z'),
        ...(options.includeR2Pass === false ? [] : [
          comment(renderAcceptanceRecord(r2PassReceipt, undefined, failSeat), '2026-11-02T20:05:00Z'),
        ]),
      ];
    },
  });
  const mediumBoard = await replay(mergeReplay(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: insideCompare }));
  expect(decodeBoard(JSON.parse(JSON.stringify(mediumBoard)))).toEqual(mediumBoard);
  expect(mediumBoard.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    tier: 'medium',
    second_review: 'not_required',
    gatekeeper_review: 'pass',
    carried_fix_confined: true,
    acceptance: { status: 'accepted', via: 'record' },
  });
  expect(boardMergeDecisions(mediumBoard).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
  expect(await mergeReason(carryFix('tier:medium', { orientation: 'reviewer_pass' }), { ...AUTOPILOT_ON, compare: insideCompare })).toBe('eligible');

  expect(await mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: outsideCompare })).toBe('eligible');
  // A fix delta on an I1/I2 path requires both independent roles, in either seat orientation.
  for (const orientation of ['gatekeeper_pass', 'reviewer_pass'] as const) {
    const unconfinedBoard = await replay(mergeReplay(carryFix('tier:medium', { orientation }), { ...AUTOPILOT_ON, compare: i2Compare }));
    expect(unconfinedBoard.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
      tier: 'medium',
      gatekeeper_review: orientation === 'gatekeeper_pass' ? 'none' : 'pass',
      carried_fix_confined: false,
      acceptance: { status: 'not_accepted' },
    });
    expect(boardMergeDecisions(unconfinedBoard).find(entry => entry.pr === 1491)).toMatchObject({ eligible: false, reason: 'not_accepted' });
  }
  // A fix delta on an I1/I2 path makes the head dual although the net diff no longer has the path, also when only the FAIL arrived.
  for (const includeR1Pass of [true, false]) {
    const board = await replay(mergeReplay(carryFix('tier:medium', { includeR2Pass: false, includeR1Pass }), { ...AUTOPILOT_ON, compare: i2Compare }));
    expect(board.pull_requests.find(pr => pr.number === 1491)).toMatchObject({ dual_review: true, acceptance: { status: 'not_accepted' } });
  }
  // Diverged history, failed compare API, or a rename onto an I1/I2 path also fail closed.
  expect(await mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/a.ts', status: 'modified' }], 'diverged', 1) })).toBe('not_accepted');
  expect(await mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => ({ status: 1, stdout: '', stderr: 'not found' }) })).toBe('not_accepted');
  expect(await mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: DUAL_PATH, status: 'renamed', previous_filename: 'src/a.ts' }]) })).toBe('not_accepted');

  // Pending Medium fix-head planning through collectBoard -> planReview routes carried fixes to the failing seat and I1/I2 fixes to both seats (the delta makes the head dual).
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const deepseekReviewer = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi' as const, model: 'magpie/group/deepseek-v4.1-flash', effort: null };
  const planFor = async (edit: ReturnType<typeof carryFix>, compare: Replay['compare'], reviewerSeat = DEFAULT_SEATS_CONFIG.reviewer) => {
    const input = replayInput(mergeReplay(edit, { ...AUTOPILOT_ON, compare }));
    const collected = await collectBoard(input);
    const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    edit.pulls(pullsData.data);
    const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
    return planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: reviewerSeat }).find(entry => entry.pr === 1491);
  };
  expect(await planFor(carryFix('tier:medium', { orientation: 'gatekeeper_pass', includeR2Pass: false }), insideCompare)).toMatchObject({ action: 'start', seats: [{ seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD }] });
  expect(await planFor(carryFix('tier:medium', { orientation: 'gatekeeper_pass', includeR2Pass: false }), i2Compare)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }, { seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD }] });
  expect(await planFor(carryFix('tier:medium', { orientation: 'reviewer_pass', includeR2Pass: false }), insideCompare, deepseekReviewer)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }] });
  expect(await planFor(carryFix('tier:medium', { orientation: 'reviewer_pass', includeR2Pass: false }), i2Compare, deepseekReviewer)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }, { seat: 'reviewer', reviewer_family: 'deepseek', delta_from: OLD }] });

  // A dual head (`carryFix('tier:high')` adds an I2 path) carries over an observed delta off I1/I2 paths, with or without auto-pilot (#3884).
  for (const options of [{}, AUTOPILOT_ON]) {
    expect(await mergeReason(carryFix('tier:high'), { ...options, compare: insideCompare })).toBe('eligible');
    expect(await mergeReason(carryFix('tier:high'), { ...options, compare: outsideCompare })).toBe('eligible');
    expect(await mergeReason(carryFix('tier:high'), { ...options, compare: i2Compare })).toBe('not_accepted');
    expect(await mergeReason(carryFix('tier:high'), { ...options, compare: () => ({ status: 1, stdout: '', stderr: 'not found' }) })).toBe('not_accepted');
  }

  // Non-auto-pilot dual regression for #3869 t6kt finding (both seat orientations):
  // an I1/I2 R1->R2 delta starts BOTH seats in R2, then R2 PASS + FAIL -> an R2->R3 delta off I1/I2 paths triggers single-seat R3 fix check and accepts.
  for (const orientation of ['gatekeeper_pass', 'reviewer_pass'] as const) {
    const SHA1 = 'e'.repeat(40);
    const SHA2 = 'd'.repeat(40);
    const t6ktEdit = (stage: 'r2_pending' | 'r3_pending' | 'r3_passed') => ({
      dual: true,
      parent: (data: Json) => {
        setTier('tier:high')(data);
        const model = orientation === 'reviewer_pass' ? 'gpt-6.2-sol' : 'claude-sonnet-5-5';
        issueNode(data, 1475).comments.nodes.push(comment(
          `repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: ${model}`,
          '2026-11-02T21:15:00Z',
        ));
      },
      pulls: (data: Json) => {
        const { pr1491 } = data.repository;
        if (stage === 'r2_pending') {
          pr1491.headRefOid = SHA2;
          pr1491.commits.nodes[0].commit.oid = SHA2;
        }
        const SHA3 = pr1491.headRefOid as string;
        const gkPass = orientation === 'gatekeeper_pass';
        const passSeat: 'gatekeeper' | 'reviewer' = gkPass ? 'gatekeeper' : 'reviewer';
        const failSeat: 'gatekeeper' | 'reviewer' = gkPass ? 'reviewer' : 'gatekeeper';
        const passReviewer = gkPass ? { harness: 'codex' as const, actual_model: 'gpt-6.2-sol' } : { harness: 'pi' as const, actual_model: 'magpie/group/deepseek-v4.1-flash' };
        const failReviewer = gkPass ? { harness: 'claude' as const, actual_model: 'claude-opus-5-5' } : { harness: 'codex' as const, actual_model: 'gpt-6.2-sol' };
        const mkReceipt = (round: number, subject_sha: string, reviewer: { readonly harness: 'codex' | 'pi' | 'claude'; readonly actual_model: string }, verdict: 'PASS' | 'FAIL', findings: ReviewPublishReceipt['findings'] = []): ReviewPublishReceipt => ({
          protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha, risk_tier: 'high',
          reviewer, verdict, model_relation: reviewer.actual_model === 'claude-opus-5-5' && orientation === 'gatekeeper_pass' ? 'same-family' : 'different-family',
          summary: `R${round} ${verdict}.`, findings,
        });
        const r1Pass = mkReceipt(1, SHA1, passReviewer, 'PASS');
        const r1Fail = mkReceipt(1, SHA1, failReviewer, 'FAIL', [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run a.', evidence: 'Bug a.', fix: 'Fix a.' }]);
        const r2Pass = mkReceipt(2, SHA2, passReviewer, 'PASS');
        const r2Fail = mkReceipt(2, SHA2, failReviewer, 'FAIL', [{ id: 'R2-1', severity: 'P1', path: 'src/b.ts', line: 2, trigger: 'Run b.', evidence: 'Bug b.', fix: 'Fix b.' }]);
        const r3Pass = mkReceipt(3, SHA3, failReviewer, 'PASS');
        pr1491.comments.nodes = [
          comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: gatekeeper\nRound: 1`, '2026-11-02T19:58:00Z'),
          comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: reviewer\nRound: 1`, '2026-11-02T19:59:00Z'),
          comment(renderAcceptanceRecord(r1Pass, undefined, passSeat), '2026-11-02T20:01:00Z'),
          comment(renderAcceptanceRecord(r1Fail, undefined, failSeat), '2026-11-02T20:03:00Z'),
          ...(stage === 'r2_pending' ? [] : [
            comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: gatekeeper\nRound: 2`, '2026-11-02T20:04:00Z'),
            comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: reviewer\nRound: 2`, '2026-11-02T20:05:00Z'),
            comment(renderAcceptanceRecord(r2Pass, undefined, passSeat), '2026-11-02T20:07:00Z'),
            comment(renderAcceptanceRecord(r2Fail, undefined, failSeat), '2026-11-02T20:09:00Z'),
          ]),
          ...(stage === 'r3_passed' ? [
            comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: ${failSeat}\nRound: 3`, '2026-11-02T20:10:00Z'),
            comment(renderAcceptanceRecord(r3Pass, undefined, failSeat), '2026-11-02T20:12:00Z'),
          ] : []),
        ];
      },
    });
    const t6ktCompare = (base: string) => base === SHA1
      ? compareAnswer([{ filename: 'src/a.ts', status: 'modified' }, { filename: DUAL_PATH, status: 'modified' }])
      : compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]);
    const runPlan = async (stage: 'r2_pending' | 'r3_pending' | 'r3_passed') => {
      const edit = t6ktEdit(stage);
      const input = replayInput(mergeReplay(edit, { compare: t6ktCompare }));
      const collected = await collectBoard(input);
      const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
      edit.pulls(pullsData.data);
      const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
      return {
        pr: collected.pull_requests.find(entry => entry.number === 1491)!,
        decision: planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: deepseekReviewer }).find(entry => entry.pr === 1491)!,
      };
    };

    const r2 = await runPlan('r2_pending');
    expect(r2.pr).toMatchObject({ carried_fix_confined: false, acceptance: { status: 'not_accepted' } });
    expect(r2.decision).toMatchObject({ action: 'start', round: 2 });
    expect((r2.decision as Extract<ReviewDecisionV1, { action: 'start' }>).seats.map(s => s.seat)).toEqual(['gatekeeper', 'reviewer']);

    const r3 = await runPlan('r3_pending');
    expect(r3.pr).toMatchObject({ carried_fix_confined: true, round3_fix_confined: true });
    const expectedSeat = orientation === 'gatekeeper_pass' ? 'reviewer' : 'gatekeeper';
    expect(r3.decision).toMatchObject({ action: 'start', round: 3, seats: [{ seat: expectedSeat, delta_from: SHA2 }] });

    const r3Done = await runPlan('r3_passed');
    expect(r3Done.pr.acceptance.status).toBe('accepted');
  }
});

test('collectBoard collects per-hop fix deltas for multi-hop R1->R2->R3 carry under rule === dual and skips round 4 with review_round_cap (#3862)', async () => {
  const SHA1 = 'e'.repeat(40);
  const SHA2 = 'd'.repeat(40);
  const SHA4 = 'f'.repeat(40);
  const compareAnswer = (files: Json[]) => ({ status: 0, stdout: JSON.stringify({ status: 'ahead', behind_by: 0, files }) });
  const multiHop = (options: { readonly includeR3Pass: boolean; readonly headOverride?: string }) => ({
    dual: true,
    parent: (data: Json) => {
      const labels = issueNode(data, 1475).labels.nodes;
      labels[labels.length - 1] = { name: 'tier:high' };
      issueNode(data, 1475).comments.nodes.push(comment(
        'repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: claude-sonnet-5-5',
        '2026-11-02T21:15:00Z',
      ));
    },
    pulls: (data: Json) => {
      const { pr1491 } = data.repository;
      if (options.headOverride !== undefined) {
        pr1491.headRefOid = options.headOverride;
        pr1491.commits.nodes[0].commit.oid = options.headOverride;
      }
      const SHA3 = options.headOverride !== undefined ? 'a'.repeat(40) : (pr1491.headRefOid as string);
      const r1Pass: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: SHA1, risk_tier: 'high', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'PASS', model_relation: 'different-family', summary: 'R1 passed.', findings: [],
      };
      const r1Fail: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: SHA1, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: 'claude-opus-5-5' },
        verdict: 'FAIL', model_relation: 'same-family', summary: 'R1 failed.',
        findings: [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run a.', evidence: 'Broken a.', fix: 'Fix a.' }],
      };
      const r2Fail: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2,
        subject_sha: SHA2, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: 'claude-opus-5-5' },
        verdict: 'FAIL', model_relation: 'same-family', summary: 'R2 failed.',
        findings: [{ id: 'R2-1', severity: 'P1', path: 'src/b.ts', line: 2, trigger: 'Run b.', evidence: 'Broken b.', fix: 'Fix b.' }],
      };
      const r3Pass: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 3,
        subject_sha: SHA3, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: 'claude-opus-5-5' },
        verdict: 'PASS', model_relation: 'same-family', summary: 'R3 fixed.', findings: [],
      };
      pr1491.comments.nodes = [
        comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: gatekeeper`, '2026-11-02T19:58:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: reviewer`, '2026-11-02T19:59:00Z'),
        comment(renderAcceptanceRecord(r1Pass, undefined, 'gatekeeper'), '2026-11-02T20:01:00Z'),
        comment(renderAcceptanceRecord(r1Fail, undefined, 'reviewer'), '2026-11-02T20:03:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: reviewer`, '2026-11-02T20:04:00Z'),
        comment(renderAcceptanceRecord(r2Fail, undefined, 'reviewer'), '2026-11-02T20:06:00Z'),
        ...(options.includeR3Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: reviewer`, '2026-11-02T20:07:00Z'),
          comment(renderAcceptanceRecord(r3Pass, undefined, 'reviewer'), '2026-11-02T20:09:00Z'),
        ] : []),
      ];
    },
  });
  const goodCompare = (base: string, head: string) => {
    if (base === SHA1 && head === SHA2) return compareAnswer([{ filename: 'src/a.ts', status: 'modified' }]);
    return compareAnswer([{ filename: 'src/b.ts', status: 'modified' }, { filename: 'tests/b.test.ts', status: 'modified' }]);
  };
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const planBoard = async (edit: ReturnType<typeof multiHop>, compare: Replay['compare']) => {
    const input = replayInput(mergeReplay(edit, { ...AUTOPILOT_ON, compare }));
    const collected = await collectBoard(input);
    const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    edit.pulls(pullsData.data);
    const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
    return { collected, decision: planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer }).find(e => e.pr === 1491) };
  };

  // Pending R3: confined hop 1 & hop 2 schedule ONLY failing reviewer on round 3 with delta_from: SHA2.
  const pending = await planBoard(multiHop({ includeR3Pass: false }), goodCompare);
  expect(pending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    tier: 'high',
    gatekeeper_review: 'pass',
    second_review: 'pending',
    carried_fix_confined: true,
  });
  expect(pending.decision).toMatchObject({
    action: 'start',
    round: 3,
    seats: [{ seat: 'reviewer', reviewer_family: 'anthropic', delta_from: SHA2 }],
  });

  // R3 PASS on confined hops accepts & makes PR eligible under AUTOPILOT_ON.
  const passed = await replay(mergeReplay(multiHop({ includeR3Pass: true }), { ...AUTOPILOT_ON, compare: goodCompare }));
  expect(passed.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: true,
    acceptance: { status: 'accepted', via: 'record' },
  });
  expect(boardMergeDecisions(passed).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });

  // An I1/I2 hop 1 or I1/I2 hop 2 carries nothing (carried_fix_confined: false) and schedules zero-carry dual Round 3
  // (both seats anchored to their newest prior reviewed SHA); single-seat Round-3 PASS stays not_accepted.
  // Missing/unobserved fix_delta_files fails closed with round3_dual_eligible: false and review_round_cap.
  const badHop1 = (base: string) => base === SHA1
    ? compareAnswer([{ filename: 'src/a.ts', status: 'modified' }, { filename: DUAL_PATH, status: 'modified' }])
    : compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]);
  const badPending = await planBoard(multiHop({ includeR3Pass: false }), badHop1);
  expect(badPending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: false,
    round3_dual_eligible: true,
  });
  expect(badPending.decision).toMatchObject({
    action: 'start',
    round: 3,
    seats: [
      { seat: 'gatekeeper', delta_from: SHA1 },
      { seat: 'reviewer', delta_from: SHA2 },
    ],
  });
  const missingDeltaPending = await planBoard(multiHop({ includeR3Pass: false }), () => ({ status: 1, stdout: '', stderr: 'compare failed' }));
  expect(missingDeltaPending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: false,
    round3_dual_eligible: false,
  });
  expect(missingDeltaPending.decision).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  const i1Hop2 = (base: string) => base === SHA1
    ? compareAnswer([{ filename: 'src/a.ts', status: 'modified' }])
    : compareAnswer([{ filename: 'src/effects/evidence/secret-env.ts', status: 'modified' }]);
  expect((await planBoard(multiHop({ includeR3Pass: false }), i1Hop2)).decision).toMatchObject({
    action: 'start',
    round: 3,
    seats: [
      { seat: 'gatekeeper', delta_from: SHA1 },
      { seat: 'reviewer', delta_from: SHA2 },
    ],
  });
  expect(await mergeReason(multiHop({ includeR3Pass: true }), { ...AUTOPILOT_ON, compare: i1Hop2 })).toBe('not_accepted');

  // Round 4 head after Round 3 never carries and skips with review_round_cap.
  const afterR3 = await planBoard(multiHop({ includeR3Pass: true, headOverride: SHA4 }), goodCompare);
  expect(afterR3.collected.pull_requests.find(pr => pr.number === 1491)?.acceptance.status).toBe('not_accepted');
  expect(afterR3.decision).toMatchObject({ action: 'skip', reason: 'review_round_cap' });

  // Single-seat Medium R1 FAIL -> R2 FAIL -> confined R3 fix schedules gatekeeper on SHA3 (delta_from: SHA2), accepts & becomes eligible (#3862 F4).
  const mediumR2R3 = (includeR3Pass: boolean) => ({
    dual: false,
    parent: (data: Json) => {
      const labels = issueNode(data, 1475).labels.nodes;
      labels[labels.length - 1] = { name: 'tier:medium' };
      issueNode(data, 1475).comments.nodes.push(comment(
        'repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: claude-sonnet-5-5',
        '2026-11-02T21:15:00Z',
      ));
    },
    pulls: (data: Json) => {
      const { pr1491 } = data.repository;
      const SHA3 = pr1491.headRefOid as string;
      const r1Fail: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: SHA1, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'FAIL', model_relation: 'different-family', summary: 'Med R1 fail.',
        findings: [{ id: 'M1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run a.', evidence: 'Bug a.', fix: 'Fix a.' }],
      };
      const r2Fail: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2,
        subject_sha: SHA2, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'FAIL', model_relation: 'different-family', summary: 'Med R2 fail.',
        findings: [{ id: 'M2', severity: 'P1', path: 'src/b.ts', line: 2, trigger: 'Run b.', evidence: 'Bug b.', fix: 'Fix b.' }],
      };
      const r3Pass: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 3,
        subject_sha: SHA3, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'PASS', model_relation: 'different-family', summary: 'Med R3 pass.', findings: [],
      };
      pr1491.comments.nodes = [
        comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: gatekeeper\nRound: 1`, '2026-11-02T20:00:00Z'),
        comment(renderAcceptanceRecord(r1Fail, undefined, 'gatekeeper'), '2026-11-02T20:02:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: gatekeeper\nRound: 2`, '2026-11-02T20:03:00Z'),
        comment(renderAcceptanceRecord(r2Fail, undefined, 'gatekeeper'), '2026-11-02T20:05:00Z'),
        ...(includeR3Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: gatekeeper\nRound: 3`, '2026-11-02T20:06:00Z'),
          comment(renderAcceptanceRecord(r3Pass, undefined, 'gatekeeper'), '2026-11-02T20:08:00Z'),
        ] : []),
      ];
    },
  });
  const medPending = await planBoard(mediumR2R3(false), () => compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]));
  expect(medPending.collected.pull_requests.find(pr => pr.number === 1491)?.round3_fix_confined).toBe(true);
  expect(medPending.decision).toMatchObject({ action: 'start', tier: 'medium', round: 3, seats: [{ seat: 'gatekeeper', delta_from: SHA2 }] });
  const medPassed = await replay(mergeReplay(mediumR2R3(true), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]) }));
  expect(medPassed.pull_requests.find(pr => pr.number === 1491)?.acceptance.status).toBe('accepted');
  expect(boardMergeDecisions(medPassed).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });

  // #3862 F5: auto-pilot High PR linked to touches:credentials editing a non-I1/I2/I3 path never carries even after owner park release.
  const credCarryBlocked = (includeR2Pass: boolean) => ({
    dual: false,
    parent: (data: Json) => {
      const labels = issueNode(data, 1475).labels.nodes;
      labels[labels.length - 1] = { name: 'tier:high' };
      labels.push({ name: 'touches:credentials' });
      issueNode(data, 1475).comments.nodes.push(comment(
        'repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: claude-sonnet-5-5',
        '2026-11-02T21:15:00Z',
      ));
    },
    pulls: (data: Json) => {
      const { pr1491 } = data.repository;
      const SHA_HEAD = pr1491.headRefOid as string;
      const r1Pass: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: SHA1, risk_tier: 'high', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'PASS', model_relation: 'different-family', summary: 'R1 passed.', findings: [],
      };
      const r1Fail: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: SHA1, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: 'claude-opus-5-5' },
        verdict: 'FAIL', model_relation: 'same-family', summary: 'R1 failed.',
        findings: [{ id: 'C1', severity: 'P1', path: 'src/effects/terminal/herdr-core.ts', line: 5, trigger: 'Run auth.', evidence: 'Leak.', fix: 'Fix auth.' }],
      };
      const r2Pass: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2,
        subject_sha: SHA_HEAD, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: 'claude-opus-5-5' },
        verdict: 'PASS', model_relation: 'same-family', summary: 'R2 fixed.', findings: [],
      };
      pr1491.comments.nodes = [
        comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: gatekeeper`, '2026-11-02T19:58:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: reviewer`, '2026-11-02T19:59:00Z'),
        comment(renderAcceptanceRecord(r1Pass, undefined, 'gatekeeper'), '2026-11-02T20:01:00Z'),
        comment(renderAcceptanceRecord(r1Fail, undefined, 'reviewer'), '2026-11-02T20:03:00Z'),
        comment('repo-harness merge hold\nCategory: high_security_uncertain\nNon-blocking: true\nReason: Owner review', '2026-11-02T21:05:00Z'),
        comment(`repo-harness merge hold released\nCategory: high_security_uncertain\nSubject: ${SHA_HEAD}\nReason: Owner released auth helper fix`, '2026-11-02T21:06:00Z'),
        ...(includeR2Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA_HEAD}\nSeat: reviewer`, '2026-11-02T20:05:00Z'),
          comment(renderAcceptanceRecord(r2Pass, undefined, 'reviewer'), '2026-11-02T20:07:00Z'),
        ] : []),
      ];
    },
  });
  const credPending = await planBoard(credCarryBlocked(false), () => compareAnswer([{ filename: 'src/effects/terminal/herdr-core.ts', status: 'modified' }]));
  expect(credPending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: false,
    gatekeeper_review: 'none',
    second_review: 'pending',
  });
  expect(credPending.decision).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }, { seat: 'reviewer' }] });
  expect(await mergeReason(credCarryBlocked(true), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/effects/terminal/herdr-core.ts', status: 'modified' }]) })).toBe('not_accepted');
});

test('drafts wait for ready and full CI before review or merge', async () => {
  const setTier = (tierLabel: 'tier:low' | 'tier:medium' | 'tier:high') => (data: Json) => {
    const labels = issueNode(data, 1475).labels.nodes;
    labels[labels.length - 1] = { name: tierLabel };
  };
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const makeCheck = (name: string, status: 'COMPLETED' | 'IN_PROGRESS', conclusion: string | null) => ({
    name,
    status,
    conclusion,
    startedAt: '2026-11-02T20:00:00Z',
    completedAt: status === 'COMPLETED' ? '2026-11-02T20:02:00Z' : null,
    detailsUrl: null,
    checkSuite: { workflowRun: { event: 'pull_request', workflow: { name: 'CI' } } },
  });
  const fastGreen = [
    makeCheck('Select test coverage', 'COMPLETED', 'SUCCESS'),
    makeCheck('State boundaries', 'COMPLETED', 'SUCCESS'),
    makeCheck('Typecheck', 'COMPLETED', 'SUCCESS'),
    makeCheck('ADR and feature tree', 'COMPLETED', 'SUCCESS'),
  ];
  const prData = (isDraft: boolean, requiredStatus: 'COMPLETED' | 'IN_PROGRESS', requiredConclusion: string | null, passed: boolean) => ({
    parent: (data: Json) => {
      setTier('tier:medium')(data);
      issueNode(data, 1475).comments.nodes.push(comment(
        'repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: pi\nModel: claude-sonnet-5-5',
        '2026-11-02T20:00:00Z',
      ));
    },
    pulls: (data: Json) => {
      const { pr1491 } = data.repository;
      const headSha = pr1491.headRefOid as string;
      pr1491.isDraft = isDraft;
      pr1491.files.nodes.push({ path: 'docs/adr/ADR-0008-draft-review.md', additions: 10, deletions: 0 });
      pr1491.files.totalCount = pr1491.files.nodes.length;
      pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [
        ...fastGreen,
        makeCheck('Required / CI', requiredStatus, requiredConclusion),
      ];
      if (passed) {
        const receipt: ReviewPublishReceipt = {
          protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
          subject_sha: headSha, risk_tier: 'medium',
          reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
          verdict: 'PASS', model_relation: 'different-family', summary: 'Passed on draft head.', findings: [],
        };
        pr1491.comments.nodes = [
          comment(`repo-harness review start\nSubject: ${headSha}\nSeat: gatekeeper`, '2026-11-02T20:05:00Z'),
          comment(renderAcceptanceRecord(receipt, undefined, 'gatekeeper'), '2026-11-02T20:11:00Z'),
        ];
      } else {
        pr1491.comments.nodes = [];
      }
    },
  });
  const evaluate = async (isDraft: boolean, requiredStatus: 'COMPLETED' | 'IN_PROGRESS', requiredConclusion: string | null, passed: boolean) => {
    const scenario = prData(isDraft, requiredStatus, requiredConclusion, passed);
    const board = await replay(mergeReplay(scenario, {
      ...AUTOPILOT_ON,
      ready: [1491],
      owners: (results) => { results.push({ path: 'docs/adr/ADR-0008-draft-review.md', matched: false, ambiguous: false, owningCapabilityId: null }); },
    }));
    const pr = board.pull_requests.find(entry => entry.number === 1491)!;
    const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    scenario.pulls(pullsData.data);
    const commentsMap = new Map([[1491, {
      truncated: false,
      comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })),
    }]]);
    const reviewDecision = planReview({ board, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer }).find(entry => entry.pr === 1491)!;
    const mergeDecision = boardMergeDecisions(board).find(entry => entry.pr === 1491)!;
    return { board, pr, reviewDecision, mergeDecision };
  };

  const step1 = await evaluate(true, 'COMPLETED', 'FAILURE', false);
  expect(step1.pr).not.toHaveProperty('draft_fast_check');
  expect(step1.pr.required_check.status).toBe('failure');
  expect(reviewGateSkip(step1.board, step1.pr)?.reason).toBe('draft');
  expect(step1.reviewDecision).toMatchObject({ action: 'skip', reason: 'draft' });
  expect((await evaluate(false, 'COMPLETED', 'SUCCESS', false)).reviewDecision).toMatchObject({
    action: 'start', tier: 'medium', round: 1, seats: [{ seat: 'gatekeeper', delta_from: null }],
  });
  expect(step1.mergeDecision).toMatchObject({ eligible: false, reason: 'draft' });

  // Draft head accepted by gatekeeper: still blocked from merge until marked ready.
  const step2 = await evaluate(true, 'COMPLETED', 'FAILURE', true);
  expect(step2.pr.acceptance.status).toBe('accepted');
  expect(step2.reviewDecision).toMatchObject({ action: 'skip', reason: 'accepted' });
  expect(step2.mergeDecision).toMatchObject({ eligible: false, reason: 'draft' });

  // Same head marked ready while full Required / CI is pending: no re-review, merge waits for Required / CI.
  const step3 = await evaluate(false, 'IN_PROGRESS', null, true);
  expect(step3.pr.is_draft).toBe(false);
  expect(step3.pr.acceptance.status).toBe('accepted');
  expect(step3.pr.required_check.status).toBe('pending');
  expect(step3.reviewDecision).toMatchObject({ action: 'skip', reason: 'accepted' });
  expect(step3.mergeDecision).toMatchObject({ eligible: false, reason: 'required_check' });

  // Full Required / CI passes on that exact reviewed head: eligible to merge without a second review.
  const step4 = await evaluate(false, 'COMPLETED', 'SUCCESS', true);
  expect(step4.pr.required_check.status).toBe('success');
  expect(step4.pr.acceptance.status).toBe('accepted');
  expect(step4.mergeDecision).toEqual({ pr: 1491, eligible: true });

  // Negative: Low PR opens ready with no acceptance record and merges directly via tier_low without draft review.
  const lowBoard = await replay(mergeReplay({
    order: [1479, 1475],
    parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' }); },
    pulls: (data) => {
      const { pr1494 } = data.repository;
      asSmallFix(pr1494);
      pr1494.isDraft = false;
      pr1494.comments.nodes = [];
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({
        name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z',
        detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null },
      });
      pr1494.body = 'Closes #1479\n\nRollback: Revert the squash commit.\n\n## Verification\n- `bun run check:type` passed.';
    },
  }, { ...AUTOPILOT_ON, ready: [1494] }));
  const lowPr = lowBoard.pull_requests.find(entry => entry.number === 1494)!;
  expect(lowPr.is_draft).toBe(false);
  expect(lowPr.acceptance).toMatchObject({ status: 'accepted', via: 'tier_low' });
  expect(planReview({ board: lowBoard, comments: new Map([[1494, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer }).find(entry => entry.pr === 1494))
    .toMatchObject({ action: 'skip', reason: 'accepted' });
  expect(boardMergeDecisions(lowBoard).find(entry => entry.pr === 1494)).toEqual({ pr: 1494, eligible: true });
});

test('Low skip merges directly inside and outside auto-pilot without Rollback/Verification prose or tier:low label, while low_tier_skip=false, dual_review, and review_fail still refuse', async () => {
  const run = (options: {
    readonly verification?: boolean;
    readonly rollback?: boolean;
    readonly labeledLow?: boolean;
  }) => mergeReason({
    order: [1479, 1475],
    parent: (data) => { if (options.labeledLow !== false) issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' }); },
    pulls: (data) => {
      const { pr1494 } = data.repository;
      pr1494.isDraft = false;
      pr1494.changedFiles = 1;
      pr1494.files = { totalCount: 1, nodes: [{ path: 'src/effects/terminal/herdr-core.ts', additions: 200, deletions: 40 }] };
      pr1494.comments.nodes = [];
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } });
      pr1494.body = 'Closes #1479'
        + (options.rollback ? '\n\nRollback: Revert the squash commit.' : '')
        + (options.verification ? '\n\n## Verification\n- `bun run check:type` passed.' : '');
    },
  }, { ready: [1494] }, 1494);
  expect([
    await run({ verification: false, rollback: false, labeledLow: false }),
    await run({ verification: true, rollback: true, labeledLow: true }),
  ]).toEqual(['eligible', 'eligible']);

  // Single-authority negative guard: a tier_low snapshot with dual_review=true or unresolved review_fail refuses merge AND triggers review.
  const baseLowBoard = await replay(mergeReplay({
    order: [1479, 1475],
    pulls: (data) => {
      const { pr1494 } = data.repository;
      asSmallFix(pr1494);
      pr1494.isDraft = false;
      pr1494.comments.nodes = [];
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } });
      pr1494.body = 'Closes #1479';
    },
  }, { ready: [1494] }));
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  for (const override of [
    { dual_review: true, second_review: 'pending' as const, writer_family: 'anthropic' as const },
    { review_fail: { url: 'https://github.com/Ancienttwo/repo-harness/pull/1494#issuecomment-999', recorded_at: '2026-11-02T21:31:00Z' }, writer_family: 'anthropic' as const },
  ]) {
    const blockedBoard: BoardV1 = {
      ...baseLowBoard,
      pull_requests: baseLowBoard.pull_requests.map(entry => (entry.number === 1494 ? { ...entry, ...override } : entry)),
    };
    const blockedPr = blockedBoard.pull_requests.find(entry => entry.number === 1494)!;
    expect(boardMergeDecisions(blockedBoard).find(entry => entry.pr === 1494)).toMatchObject({ eligible: false, reason: 'not_accepted' });
    expect(reviewGateSkip(blockedBoard, blockedPr)).toBeNull();
    expect(planReview({ board: blockedBoard, comments: new Map([[1494, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer }).find(entry => entry.pr === 1494))
      .toMatchObject({ action: 'start' });
  }
});


const restBlocker = (repository: string, number: number, blockers: number, comments: number) => ({
  number, state: 'open', title: `Issue #${number}`, html_url: `https://github.com/${repository}/issues/${number}`,
  repository_url: `https://api.github.com/repos/${repository}`, labels: [], milestone: null, body: null,
  comments, issue_dependencies_summary: { total_blocked_by: blockers },
  sub_issues_summary: { total: 0, completed: 0 },
});

const restComment = ({ url, createdAt, authorAssociation, body }: Json) => ({
  html_url: url, created_at: createdAt, author_association: authorAssociation, body,
});

test('round 1 completes truncated holds for merge order', async () => {
  const at = '2026-11-02T21:00:00Z';
  const park = comment(PARK, at);
  const hold = comment('repo-harness merge hold\nReason: waiting on a decision', at);
  const earlier = Array.from({ length: 50 }, (_, offset) => comment('Progress update', new Date(Date.parse(at) - (50 - offset) * 1000).toISOString()));
  const shortPage = (record: Json) => ({ pageInfo: { hasPreviousPage: true }, nodes: [...earlier.slice(1), record] });
  const input = replayInput(mergeReplay({
    order: [1479, 1475],
    parent: data => { issueNode(data, 1479).comments = shortPage(park); },
    pulls: data => {
      secondPass(data);
      const pr = data.repository.pr1494;
      pr.isDraft = false;
      pr.comments = shortPage(hold);
      pr.body = 'Closes #1476\n\nRollback: Revert the squash commit.';
    },
  }, { ...AUTOPILOT_ON, profile: 'cloud', now: new Date('2026-11-05T02:00:00Z'), ready: [1491, 1494] }));
  const seen: number[] = [];
  const gh_runner: BoardCollectInput['gh_runner'] = args => {
    const match = /\/issues\/(1479|1494)\/comments\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
    if (match === null) return input.gh_runner!(args);
    const [, subject, pageSize, pageNumber] = match;
    const number = Number(subject), size = Number(pageSize), page = Number(pageNumber);
    if (page === 1) seen.push(number);
    const thread = [...earlier, number === 1479 ? park : hold].slice((page - 1) * size, page * size)
      .map(({ url, createdAt, authorAssociation, body }) => ({ html_url: url, created_at: createdAt, author_association: authorAssociation, body }));
    return { status: 0, stdout: JSON.stringify(thread) };
  };
  const board = await collectBoard({ ...input, gh_runner });
  expect(seen.sort()).toEqual([1479, 1494]);
  expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject({ pr: 1491, eligible: false, reason: 'merge_order' });
  expect(board.pull_requests.find(entry => entry.number === 1494)?.merge_hold.status).toBe('held');
  const held = boardMergeDecisions(board).find(entry => entry.pr === 1494);
  expect(held?.eligible).toBe(false);

});

test('round 3 a large hold history uses bounded requests and leaves the unrelated PR eligible', async () => {
  const hold = comment('repo-harness merge hold\nReason: owner decision', '2026-11-02T21:00:00Z');
  const input = replayInput(mergeReplay({ parent: data => {
    issueNode(data, 1479).comments = { pageInfo: { hasPreviousPage: true }, nodes: [hold] };
  } }, { profile: 'cloud' }));
  const longLog = 'x'.repeat(60_000);
  const history = Array.from({ length: 300 }, (_, index) => comment(longLog, new Date(Date.parse(hold.createdAt) - (300 - index) * 1000).toISOString()));
  history.push(hold);
  const sizes: number[] = [];
  const pages: number[] = [];
  const timelinePages: number[] = [];
  const gh_runner: BoardCollectInput['gh_runner'] = args => {
    const endpoint = args.find(arg => /\/issues\/1479\/(comments|timeline)\?/u.test(arg));
    if (endpoint === undefined) return input.gh_runner!(args);
    const timeline = endpoint.includes('/timeline?');
    if (args.includes('--paginate')) {
      return { status: null, stdout: '', error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) };
    }
    const options = new URLSearchParams(endpoint.split('?')[1]);
    const size = Number(options.get('per_page'));
    const page = Number(options.get('page'));
    expect(size).toBeGreaterThan(0);
    const observedPages = timeline ? timelinePages : pages;
    expect(page).toBe(observedPages.length + 1);
    observedPages.push(page);
    const rows = history.slice((page - 1) * size, page * size).map(restComment);
    const stdout = JSON.stringify(timeline ? rows.map(row => ({ ...row, event: 'commented' })) : rows);
    if (!timeline) sizes.push(Buffer.byteLength(stdout));
    expect(Buffer.byteLength(stdout)).toBeLessThan(GH_MAX_BUFFER_BYTES);
    return { status: 0, stdout };
  };
  const result = await runBoardMerge({ ...input, gh_runner, pr: 1491, dry_run: true });
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThan(GH_MAX_BUFFER_BYTES);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThan(GH_MAX_BUFFER_BYTES);
  expect(timelinePages).toEqual(pages);
  expect(result.target).toBe(1491);
});

test('round 3 auto-pilot off keeps the standard tier for parking-only paths; the I1/I2 park paths take two reviews and a deployment path takes one (#3885)', async () => {
  const paths = [['src/effects/evidence/secret-env.ts', true], ['src/effects/host-config/gate.ts', true], ['scripts/release-owner-steps.sh', false]] as const;
  for (const [path, dual] of paths) {
    const board = await replay(mergeReplay({ pulls: data => {
      const { pr1491 } = data.repository;
      pr1491.changedFiles = 1;
      pr1491.files = { totalCount: 1, nodes: [{ path, additions: 1, deletions: 1 }] };
    } }, { owners: results => { results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); } }));
    expect(board.pull_requests.find(pr => pr.number === 1491)).toMatchObject({ tier: 'medium', dual_review: dual, acceptance: { status: dual ? 'not_accepted' : 'accepted' } });
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject(dual ? { eligible: false, reason: 'not_accepted' } : { eligible: true });
  }
});

test('round 1 a parent park applies as a batch hold', async () => {
  const edit = { parent: (data: Json) => { data.repository.issue.comments.nodes.push(comment(PARK, '2026-11-02T21:00:00Z')); }, pulls: secondPass };
  expect(await mergeReason(edit)).toBe('held');
});

test('board read keeps large pull request bodies in separate REST responses', async () => {
  // The combined bodies exceed 1 MiB while individual PR responses fit in the subprocess buffer.
  const copies = Array.from({ length: 32 }, (_, at) => 1600 + at);
  const input = replayInput({
    profile: 'cloud',
    parent: (data) => { issueNode(data, 1475).timelineItems.nodes.push(...copies.map(number => ({ source: { number, repository: { nameWithOwner: 'Ancienttwo/repo-harness' } } }))); },
    pulls: (data) => { for (const number of copies) data.repository[`pr${number}`] = { ...data.repository.pr1491, number,
      body: `${data.repository.pr1491.body}\n${'x'.repeat(40_000)}` }; },
  });
  const board = input.gh_runner!;
  const sizes: number[] = [];
  const gh: BoardCollectInput['gh_runner'] = (args) => {
    expect(args[1]).not.toBe('graphql');
    const answer = board(args);
    if (/\/pulls\/\d+$/u.test(args[3] ?? '')) sizes.push(answer.stdout.length);
    return answer;
  };
  const read = await collectBoard({ ...input, gh_runner: gh });
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBeGreaterThan(1024 * 1024);
  expect(Math.max(...sizes)).toBeLessThan(1024 * 1024);
  expect(read.pull_requests.map(pr => pr.number)).toEqual(expect.arrayContaining([1491, ...copies]));
  // A real gh process that prints more than the limit is killed; the error names the limit and is no short availability.
  const largeGh = join(input.repo_root, 'gh-large');
  writeFileSync(largeGh, `#!/bin/sh\nhead -c ${GH_MAX_BUFFER_BYTES + 1} /dev/zero\n`, { mode: 0o755 });
  try { readGhJson({ repo_root: input.repo_root, gh_bin: largeGh }, ['api', 'graphql']); throw new Error('expected failure'); } catch (error) {
    expect(error).toBeInstanceOf(BoardCollectError);
    expect((error as BoardCollectError).message).toBe(`gh api graphql printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
    expect((error as BoardCollectError).endedWithoutExit).toBe(false);
  }
  // The daily run read over the limit fails the board read; it is no unavailable daily run.
  const enobufs = { status: null, stdout: '', signal: 'SIGKILL' as const, error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) };
  await expect((async () => collectBoard({ ...input, gh_runner: args => args.some(arg => arg.includes('actions/workflows/ci.yml/runs')) ? enobufs : gh(args) }))()).rejects
    .toThrow(`gh api --hostname printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
});

test('board read: an optional readiness read over the gh stdout limit fails the board read; another error of that read keeps its result', async () => {
  const input = replayInput({});
  const board = input.gh_runner!;
  const repository = 'Ancienttwo/repo-harness';
  const readiness = recordedReadinessGh(() => false);
  const failedJob = { id: 42, name: 'Required / CI', status: 'completed', conclusion: 'failure',
    steps: [{ name: 'Run the shard tests', number: 1, status: 'completed', conclusion: 'failure' }],
    check_run_url: `https://api.github.com/repos/${repository}/check-runs/77` };
  // A failed required check reaches the optional annotations read; `annotations` answers that one read.
  const readWith = async (annotations: { status: number | null; stdout: string; stderr?: string; error?: Error }) => {
    const runner: BoardCollectInput['gh_runner'] = (args) => {
      const path = args[0] === 'api' ? args[1]! : '';
      if (args[1]?.includes('/check-runs?')) return { status: 0, stdout: JSON.stringify([{ total_count: 1, check_runs: [{
        name: 'Required / CI', head_sha: args[1].split('/')[4], status: 'completed', conclusion: 'failure',
        app: { id: 15368, slug: 'github-actions' }, details_url: `https://github.com/${repository}/actions/runs/41/job/42`,
      }] }]) };
      if (path === `repos/${repository}/actions/runs/41/attempts/1/jobs?per_page=30&page=1`) return { status: 0, stdout: JSON.stringify({ total_count: 1, jobs: [failedJob] }) };
      if (path === `repos/${repository}/check-runs/77/annotations?per_page=100`) return annotations;
      return args.at(-1) === 'github.com' || args.includes(`github.com/${repository}`) ? readiness(args) : board(args);
    };
    return await collectBoard({ ...input, readiness: undefined, gh_runner: runner });
  };
  // An output that the product cannot take in full is not an absent annotation feed.
  const enobufs = { status: null, stdout: '', error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) };
  await expect((async () => readWith(enobufs))()).rejects.toThrow(`printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
  // Every other error of that optional read keeps its current result: the read continues without annotations.
  expect((await readWith({ status: 2, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' })).pull_requests[0]!.merge_readiness)
    .toMatchObject({ ready: false, blockers: [{ code: 'checks_failed' }] });
});

test('board read observes every REST parent page and refuses an incomplete parent source', async () => {
  const single = await replay({ profile: 'cloud' });
  const paged = await replay({ profile: 'cloud', pages: { size: 4 } });
  expect(paged.items.map(item => [item.number, item.pull_requests])).toEqual(single.items.map(item => [item.number, item.pull_requests]));
  // #1482 is on the third page: the gate sees it closed, as it sees a closed sub-issue on the first page.
  const closedOnLastPage = mergeReplay({ order: [1482, 1475], parent: (data) => { issueNode(data, 1482).state = 'CLOSED'; } }, { profile: 'cloud', pages: { size: 4 } });
  expect(boardMergeDecisions(await replay(closedOnLastPage)).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
  const input = replayInput({ profile: 'cloud', pages: { size: 4 } });
  const editPages = (edit: (pages: Json[][]) => unknown) => () => readParent({ ...input, gh_runner: args => {
    const result = input.gh_runner!(args);
    return args.some(arg => arg.endsWith('/sub_issues?per_page=50'))
      ? { ...result, stdout: JSON.stringify(edit(JSON.parse(result.stdout))) }
      : result;
  } });
  expect(editPages(pages => pages.slice(0, -1))).toThrow('does not match the parent count');
  expect(editPages(pages => [[pages[0]![0], ...pages[0]!.slice(0, -1)], ...pages.slice(1)])).toThrow('is on more than one page');
  expect(editPages(pages => [...pages, ...Array.from({ length: 18 }, () => [])])).toThrow('more than 20 pages');
  expect(() => readParent({ ...input, gh_runner: args => args.some(arg => arg.includes('/issues/1474/comments?'))
    ? { status: 1, stdout: '', stderr: 'HTTP 502' }
    : input.gh_runner!(args) })).toThrow(BoardCollectError);
  // A coordinator claim on an older page is active until its release on the newest page.
  const claim = comment('repo-harness issue claim\nStatus: active\nRole: coordinator', '2026-11-01T09:00:00Z');
  const release = comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, '2026-11-02T22:30:00Z');
  const earlier = [claim, ...Array.from({ length: 20 }, (_, index) => comment('Batch progress',
    new Date(Date.parse(claim.createdAt) + (index + 1) * 1_000).toISOString()))];
  const coordinator = async (released: boolean) => {
    const { parent } = await readParent(replayInput(mergeReplay({ parent: (data) => { if (released) data.repository.issue.comments.nodes.push(release); } }, { comments: { older: [earlier] } })));
    const quota = {
      claude: { state: 'normal', remaining: 80, mode: 'normal' },
      chatgpt: { state: 'normal', remaining: 30, mode: 'normal', credits: 'off' },
      agy_gemini: { state: 'unknown', remaining: null },
      agy_other: { state: 'unknown', remaining: null },
      google_ai_ultra: { state: 'unknown', remaining: null },
      gemini_app: { state: 'unknown', remaining: null },
    } as const;
    return planDispatch({ seats: FIXED_SEATS, quota, terminals: [], parent }).coordinator;
  };
  expect([await coordinator(false), await coordinator(true)]).toEqual([claim.url, null]);
});

test('parseIssueRef reads <n> and <owner>/<repo>#<n> and refuses any other text (#4267)', () => {
  expect(parseIssueRef('2968')).toEqual({ repository: null, number: 2968 });
  expect(parseIssueRef('aimpact-inc/byok-sdk#2968')).toEqual({ repository: 'aimpact-inc/byok-sdk', number: 2968 });
  for (const text of ['', '0', '#2968', 'byok-sdk#2968', 'aimpact-inc/byok-sdk', 'aimpact-inc/byok-sdk#', 'aimpact-inc/byok-sdk#0', 'a/b/c#1', 'aimpact-inc/byok-sdk#29x', ' 2968', '99999999999999999999']) {
    expect(parseIssueRef(text)).toBeNull();
  }
});

test.each(['local', 'cloud'] as const)('a repository-qualified parent keeps same-number sub-issues of two repositories and reads the board from the board repository (%s, #4267)', async (profile) => {
  const calls: string[][] = [];
  const input = crossRepositoryInput({ profile }, calls);
  const { parent } = await readParent(input);
  const parentReadCalls = calls.length;
  expect(parent.repository.name_with_owner).toBe('Ancienttwo/repo-harness');
  expect(parent.parent_repository).toBe(CROSS_PARENT_REPOSITORY);
  // The board sub-issues, #1475 included, are those of the single-repository read: the closed twin does not replace it.
  expect(parent.sub_issues).toEqual((await readParent(replayInput({ profile }))).parent.sub_issues);
  expect(parent.foreign_sub_issues).toEqual([{
    repository: FOREIGN_REPOSITORY, number: 1475, title: parent.sub_issues[0]!.title, url: `https://github.com/${FOREIGN_REPOSITORY}/issues/1475`, state: 'closed',
  }]);
  // Pull requests, checks, policy and readiness come from the board repository: the board is the single-repository board
  // with the parent repository and the sub-issue of the other repository.
  const same = await replay({ profile, pulls: qualifyParentRefs });
  const expected = { ...same, parent: { ...same.parent, repository: CROSS_PARENT_REPOSITORY }, foreign_items: parent.foreign_sub_issues };
  expect(await collectBoard(input)).toEqual(expected);
  expect(await collectBoard({ ...input, gh_runner: async args => input.gh_runner!(args) })).toEqual(expected);
  expect(calls.filter(args => args.some(arg => arg.includes(FOREIGN_REPOSITORY)))).toEqual([]);
  const parentReads = calls.flatMap(args => args.filter(arg => arg.startsWith(`repos/${CROSS_PARENT_REPOSITORY}`)));
  expect(parentReads.filter(arg => !/^repos\/aimpact-inc\/byok-sdk\/issues\/1474(?:\/(?:sub_issues|comments))?(?:\?|$)/u.test(arg))).toEqual([]);
  if (profile === 'cloud') {
    expect(parentReads).toContain('repos/aimpact-inc/byok-sdk/issues/1474/sub_issues?per_page=50');
    return;
  }
  // The parent query reads membership only; the evidence query names the board sub-issues in the board repository.
  const queries = calls.slice(0, parentReadCalls).filter(args => args[1] === 'graphql');
  const query = (args: string[]) => args.find(arg => arg.startsWith('query='))!;
  const members = queries.filter(args => query(args).includes('subIssues('));
  expect(members.length).toBeGreaterThan(0);
  expect(members.every(args => args.includes('owner=aimpact-inc') && args.includes('name=byok-sdk') && !query(args).includes('timelineItems('))).toBe(true);
  const evidence = queries.filter(args => query(args).includes(': issue(number: '));
  expect(evidence.map(args => [args.includes('owner=Ancienttwo') && args.includes('name=repo-harness'), [...query(args).matchAll(/\bi(\d+): issue/gu)].map(match => Number(match[1]))]))
    .toEqual([[true, [1475, 1476, 1477, 1478, 1479, 1480, 1481, 1482, 1483]]]);
});

test('a parent in another repository excludes no board link by number: a sub-issue and a bare ref with the parent number stay (#4267)', async () => {
  const sameNumber = await collectBoard(crossRepositoryInput({ parent: (data) => { issueNode(data, 1483).number = 1474; } }));
  expect(sameNumber.items.map(item => item.number)).toContain(1474);
  // `Refs #1474` names Ancienttwo/repo-harness#1474, which is off the board, so the tier of #1491 is unknown.
  const tiered = (data: Json) => { issueNode(data, 1475).labels.nodes.push({ name: 'tier:low' }); };
  const tier = (board: BoardV1) => board.pull_requests.find(pr => pr.number === 1491)!.tier;
  expect(tier(await collectBoard(crossRepositoryInput({ parent: tiered })))).not.toBeNull();
  expect(tier(await collectBoard(crossRepositoryInput({ parent: tiered, pulls: (data) => { data.repository.pr1491.body += '\n\nRefs #1474'; } })))).toBeNull();
});

test('the plan gate of a parent in another repository treats an absent plan as optional and applies holds of the board repository only (#4267)', async () => {
  const board = await collectBoard(crossRepositoryInput({}));
  const pr = board.pull_requests.find(entry => entry.number === 1491)!;
  const twoItems: BoardV1 = { ...board, plan: { status: 'absent', truncated: false }, items: board.items.slice(0, 2) };
  expect(planRefusal(twoItems, pr)).toBeNull();
  expect(planRefusal({ ...twoItems, foreign_items: undefined }, pr)).toBeNull();
  expect(planRefusal({ ...twoItems, plan: { status: 'unavailable', comment_url: 'https://example.test/p', reason: 'bad plan' } }, pr))
    .toEqual({ reason: 'plan_unavailable', detail: 'the plan is unavailable: bad plan' });
  const planned = async (holds: Json[]) => {
    const held = await collectBoard(crossRepositoryInput({ parent: (data) => {
      const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1479], holds, seat_limits: { worker: 4 } };
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``, '2026-11-02T22:00:00Z'));
    } }));
    return planRefusal(held, held.pull_requests.find(entry => entry.number === 1491)!);
  };
  // A hold without a repository names aimpact-inc/byok-sdk#1475, not the board sub-issue #1475 that #1491 closes.
  expect(await planned([{ issue: 1475, reason: 'held upstream' }])).toBeNull();
  expect(await planned([{ issue: 1475, repository: 'Ancienttwo/repo-harness', reason: 'held here' }])).toEqual({ reason: 'plan_hold', detail: 'the plan holds #1475: held here' });
});

test('scoped merge hold on a cross-repo parent keys issues by repository + number and fails closed on bare refs (#4288)', async () => {
  const parentRepo = CROSS_PARENT_REPOSITORY; // aimpact-inc/byok-sdk
  const genUiRepo = 'aimpact-inc/gen-ui';
  const mingliRepo = FOREIGN_REPOSITORY; // astrozi-ai/mingli-ui
  const holdUrl = `https://github.com/${parentRepo}/issues/2968#issuecomment-4288`;
  const makeCrossBoard = async (boardRepo: string, otherRepo: string, holdBody: string): Promise<BoardV1> => {
    const template = await replay(mergeReplay());
    const prNum = boardRepo === genUiRepo ? 29 : 31;
    const sha = 'a'.repeat(40);
    const parentComments = {
      truncated: false,
      comments: [
        {
          url: `https://github.com/${parentRepo}/issues/2968#issuecomment-4287`,
          created_at: '2026-11-02T20:00:00Z',
          author_association: 'OWNER',
          body: `repo-harness plan\n\n\`\`\`json\n${JSON.stringify({ protocol: 3, kind: 'repo-harness.plan', merge_order: [2], holds: [], seat_limits: { worker: 4 } })}\n\`\`\``,
        },
        { url: holdUrl, created_at: '2026-11-02T21:00:00Z', author_association: 'OWNER', body: holdBody },
      ],
    } as const;
    return projectBoard({
      observed_at: template.observed_at,
      acceptance_merge: 'on',
      parent: {
        repository: { database_id: boardRepo === genUiRepo ? 1001 : 1002, name_with_owner: boardRepo, default_branch: 'main' },
        parent_repository: parentRepo,
        parent: {
          number: 2968, title: 'Cross-repo parent', url: `https://github.com/${parentRepo}/issues/2968`,
          state: 'open', labels: [], milestone: null, comments: parentComments,
        },
        sub_issues: [{
          number: 2, title: `Child #2 in ${boardRepo}`, url: `https://github.com/${boardRepo}/issues/2`,
          state: 'open', labels: ['tier:medium'], milestone: null, blocked_by: [], comments: { truncated: false, comments: [] },
          pull_request_candidates: [prNum],
        }],
        foreign_sub_issues: [{
          repository: otherRepo, number: 2, title: `Child #2 in ${otherRepo}`,
          url: `https://github.com/${otherRepo}/issues/2`, state: 'open',
        }],
        repair_candidates: [],
      },
      review_evidence: { i3_paths: [], pull_requests: new Map([[prNum, { rename_sources: [], cleared_paths: [] }]]) },
      pull_requests: [{
        number: prNum, url: `https://github.com/${boardRepo}/pull/${prNum}`, state: 'open', is_draft: false,
        base_ref: 'main', base_sha: 'b'.repeat(40), head_ref: `feat/${prNum}`, head_sha: sha,
        head_committed_at: '2026-11-02T20:30:00Z', merged_at: null,
        body: `Closes #2\n\nRefs ${parentRepo}#2968`,
        files: ['src/app.ts'],
        comments: { truncated: false, comments: [] },
        readiness_inputs: {
          changed_files: 1, mergeable: 'MERGEABLE', cross_repository: false, updated_at: '2026-11-02T21:00:00Z', review_comment_count: 0,
          rollup: [{ type: 'CheckRun', name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completed_at: '2026-11-02T21:00:00Z', details_url: null, started_at: '2026-11-02T20:55:00Z', workflow: null }],
        },
      }],
      readiness: [{
        observed_at: template.observed_at,
        readiness: {
          protocol: 2, kind: 'repo-harness.merge-readiness', pr_number: prNum, base_ref: 'main', base_sha: 'b'.repeat(40),
          head_ref: `feat/${prNum}`, head_sha: sha, ready: true, blockers: [],
        } as unknown as BoardV1['pull_requests'][number]['merge_readiness'] & object,
      }],
      required_contexts: new Map([['main', { status: 'observed', contexts: ['Required / CI'] }]]),
      path_owners: { status: 'observed', owners: [{ path: 'src/app.ts', status: 'owned', capability: 'ui' }] },
      execution: { status: 'observed', terminals: [] },
      seat_liveness: { status: 'observed', probes: [] },
      daily_run: { status: 'unavailable', reason: 'test' },
      tooling: template.tooling,
    });
  };

  // Qualified hold for aimpact-inc/gen-ui#2 holds only gen-ui#2, not astrozi-ai/mingli-ui#2.
  const holdGenUiBody = `repo-harness merge hold\nIssues: ${genUiRepo}#2\nReason: hold gen-ui only`;
  expect(holdGenUiBody).toBe(`repo-harness merge hold\nIssues: ${genUiRepo}#2\nReason: hold gen-ui only`);
  const genUiBoard = await makeCrossBoard(genUiRepo, mingliRepo, holdGenUiBody);
  const mingliBoard = await makeCrossBoard(mingliRepo, genUiRepo, holdGenUiBody);
  expect(decodeBoard(JSON.parse(JSON.stringify(genUiBoard)))).toEqual(genUiBoard);
  expect(prHasCommentHold(genUiBoard, genUiBoard.pull_requests[0]!)).toBe(true);
  expect(reviewGateSkip(genUiBoard, genUiBoard.pull_requests[0]!)).toMatchObject({ reason: 'merge_hold' });
  expect(boardMergeDecisions(genUiBoard)[0]).toMatchObject({ pr: 29, eligible: false, reason: 'held', detail: `merge hold on parent ${parentRepo}#2968: ${holdUrl}` });
  expect(prHasCommentHold(mingliBoard, mingliBoard.pull_requests[0]!)).toBe(false);
  expect(reviewGateSkip(mingliBoard, mingliBoard.pull_requests[0]!)).toMatchObject({ reason: 'accepted' });
  expect(boardMergeDecisions(mingliBoard)[0]).toEqual({ pr: 31, eligible: true });

  // Qualified hold for astrozi-ai/mingli-ui#2 (matched case-insensitively) holds only mingli-ui#2.
  const holdMingliBody = 'repo-harness merge hold\nIssues: Astrozi-AI/Mingli-UI#2\nReason: hold mingli-ui only';
  const genUiUnhold = await makeCrossBoard(genUiRepo, mingliRepo, holdMingliBody);
  const mingliHeld = await makeCrossBoard(mingliRepo, genUiRepo, holdMingliBody);
  expect(prHasCommentHold(genUiUnhold, genUiUnhold.pull_requests[0]!)).toBe(false);
  expect(prHasCommentHold(mingliHeld, mingliHeld.pull_requests[0]!)).toBe(true);

  // Fail closed: bare #<n> on a cross-repository parent throws BoardSourceError during projection, collectBoard, matching, and decodeBoard.
  const bareHoldBody = 'repo-harness merge hold\nIssues: #2\nReason: unqualified ref';
  await expect((async () => makeCrossBoard(genUiRepo, mingliRepo, bareHoldBody))()).rejects.toThrow(BoardSourceError);
  await expect((async () => makeCrossBoard(genUiRepo, mingliRepo, bareHoldBody))()).rejects.toThrow(/cross-repository parent aimpact-inc\/byok-sdk.*#2.*aimpact-inc\/gen-ui/);
  await expect((async () => collectBoard(crossRepositoryInput({
    parent: (data) => { data.repository.issue.comments.nodes.push(comment('repo-harness merge hold\nIssues: #1475\nReason: bare ref', '2026-11-02T22:00:00Z')); },
  })))()).rejects.toThrow(BoardSourceError);
  const manualBareCrossBoard: BoardV1 = {
    ...mingliBoard,
    merge_hold: { status: 'held', holds: [{ comment_url: holdUrl, issues: [{ repository: null, number: 2 }] }] },
  };
  expect(() => prHasCommentHold(manualBareCrossBoard, manualBareCrossBoard.pull_requests[0]!)).toThrow(BoardSourceError);
  expect(() => decodeBoard(JSON.parse(JSON.stringify(manualBareCrossBoard)))).toThrow('invalid board merge_hold');

  // Same-repository parent: bare #2 names the parent's own repo; one optional trailing comma is accepted while other empty/malformed refs fail closed.
  const sameRepoPage = { truncated: false, comments: [{ url: holdUrl, created_at: '2026-11-02T21:00:00Z', author_association: 'OWNER', body: bareHoldBody }] };
  expect(readMergeHold(sameRepoPage, true, null, { parentRepository: parentRepo, boardRepository: parentRepo })).toEqual({
    status: 'held',
    holds: [{ comment_url: holdUrl, issues: [{ repository: parentRepo, number: 2 }] }],
  });
  const trailingComma = (issuesLine: string, context: { parentRepository: string; boardRepository: string }) =>
    readMergeHold(
      { truncated: false, comments: [{ url: holdUrl, created_at: '2026-11-02T21:00:00Z', author_association: 'OWNER', body: `repo-harness merge hold\nIssues: ${issuesLine}\nReason: wait` }] },
      true,
      null,
      context,
    );
  expect(trailingComma('#2,', { parentRepository: parentRepo, boardRepository: parentRepo })).toEqual({
    status: 'held',
    holds: [{ comment_url: holdUrl, issues: [{ repository: parentRepo, number: 2 }] }],
  });
  expect(trailingComma(`${genUiRepo}#2,`, { parentRepository: parentRepo, boardRepository: genUiRepo })).toEqual({
    status: 'held',
    holds: [{ comment_url: holdUrl, issues: [{ repository: genUiRepo, number: 2 }] }],
  });
  expect(() => trailingComma('#2,', { parentRepository: parentRepo, boardRepository: genUiRepo })).toThrow(BoardSourceError);
  for (const malformed of [',', '#2,,', ', #2', '#2,, #3', 'gen-ui#2']) {
    expect(() => trailingComma(malformed, { parentRepository: parentRepo, boardRepository: parentRepo })).toThrow(BoardSourceError);
  }
  const sameRepoBoard: BoardV1 = {
    ...genUiBoard,
    repository: parentRepo,
    parent: { ...genUiBoard.parent, repository: undefined },
    merge_hold: readMergeHold(
      { truncated: false, comments: [{ url: holdUrl, created_at: '2026-11-02T21:00:00Z', author_association: 'OWNER', body: holdGenUiBody }] },
      true,
      null,
      { parentRepository: parentRepo, boardRepository: parentRepo },
    ),
  };
  expect(prHasCommentHold(sameRepoBoard, sameRepoBoard.pull_requests[0]!)).toBe(false);
});

test('board merge: every hold stays in force until a strictly newer release on its own thread; Issues: scopes only a parent hold', async () => {
  const HOLD = 'repo-harness merge hold\nReason: owner said stop';
  const RELEASE = 'repo-harness merge hold released';
  type Thread = 'parent' | 'issue' | 'pr';
  const on = (...records: [Thread, string, string][]) => ({
    parent: (data: Json) => {
      for (const [thread, body, at] of records) {
        if (thread === 'parent') data.repository.issue.comments.nodes.push(comment(body, at));
        if (thread === 'issue') issueNode(data, 1475).comments.nodes.push(comment(body, at));
      }
    },
    pulls: (data: Json) => { for (const [thread, body, at] of records) if (thread === 'pr') data.repository.pr1491.comments.nodes.push(comment(body, at)); },
  });
  expect([
    await mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'])),
    await mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['pr', RELEASE, '2026-11-02T21:30:00Z'])),
    await mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['pr', RELEASE, '2026-11-02T21:00:00Z'])),
    await mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['issue', RELEASE, '2026-11-02T21:30:00Z'])),
    await mergeReason(on(['issue', `${HOLD}\nIssues: #999`, '2026-11-02T21:00:00Z'])),
    await mergeReason(on(['parent', `${HOLD}\nIssues: #1479`, '2026-11-02T21:00:00Z'])),
    await mergeReason(on(['parent', HOLD, '2026-11-02T21:00:00Z'])),
    await mergeReason(on(['parent', HOLD, '2026-11-02T21:00:00Z'], ['parent', `${HOLD}\nIssues: #1479`, '2026-11-02T21:10:00Z'])),
    // The parent thread is read to its oldest page: a hold there stays in force until a newer release.
    await mergeReason({}, { comments: { older: [[comment(HOLD, '2026-11-01T10:00:00Z')]] } }),
    await mergeReason(on(['parent', RELEASE, '2026-11-02T21:00:00Z']), { comments: { older: [[comment(HOLD, '2026-11-01T10:00:00Z')]] } }),
    await mergeReason(on(['issue', HOLD, '2026-11-02T18:34:59Z'])),
    ...await Promise.all(['2026-11-02T18:34:59Z', '2026-11-02T21:00:00Z'].map(at =>
      mergeReason(on(['issue', HOLD, '2026-11-02T18:34:59Z'], ['issue', RELEASE, at])))),
  ]).toEqual(['held', 'eligible', 'held', 'held', 'held', 'eligible', 'held', 'held', 'held', 'eligible', 'held', 'held', 'eligible']);
});

test('board merge: corrupt plan, a draft, plan holds, plan order for every linked item, disabled Low skip, a missing Claude review, a red Required / CI, readiness and the policy switch each refuse; absent plan and Low tier merge directly', async () => {
  const lowGreen = {
    parent: (data: Json) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' }); },
    pulls: (data: Json) => {
      const { pr1494 } = data.repository;
      pr1494.isDraft = false;
      asSmallFix(pr1494);
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } });
    },
  };
  expect([
    await mergeReason({ parent: (data) => { data.repository.issue.comments.nodes.pop(); } }),
    await mergeReason({}, {}, 1499),
    await mergeReason({ holds: [{ issue: 1475, reason: 'owner item' }] }),
    await mergeReason({ order: [1479, 1475] }),
    await mergeReason({ order: [1475, 1479, 1476], pulls: (data) => { data.repository.pr1491.body += '\nRefs #1476\n'; } }),
    await mergeReason({ order: [1476, 1475], pulls: (data) => { data.repository.pr1491.body += '\nRefs #1476\n'; } }),
    await mergeReason({ order: [1479] }),
    await mergeReason({ dual: true }),
    await mergeReason({ pulls: (data) => { for (const check of data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) if (check.name === 'Required / CI') check.conclusion = 'FAILURE'; } }),
    await mergeReason({}, { ready: [] }),
    await mergeReason({}, { policy: POLICY_OFF }),
  ]).toEqual(['plan_unavailable', 'draft', 'plan_hold', 'merge_order', 'merge_order', 'merge_order', 'not_in_merge_order', 'not_accepted', 'required_check', 'not_ready', 'acceptance_merge_off']);
  // A missing policy file means on (2026-12-12): only an explicit off stops board merges.
  expect(await mergeReason({}, { policy: POLICY_ABSENT })).toBe('eligible');
  // A Low PR merges directly via tier_low outside auto-pilot too once ready and green.
  expect(await mergeReason({ ...lowGreen, order: [1479, 1475] }, { ready: [1494] }, 1494)).toBe('eligible');
  // An absent plan on a >2-child parent merges cleanly in blocked-by order.
  expect(await mergeReason({ parent: (data) => { data.repository.issue.comments.nodes = data.repository.issue.comments.nodes.filter((node: Json) => !node.body.startsWith('repo-harness plan')); } })).toBe('eligible');
  // An issue without a tier label takes the Medium rule: one claimed different-family PASS accepts it (#3885).
  expect(await mergeReason({ parent: (data) => { issueNode(data, 1475).labels.nodes = []; } })).toBe('eligible');
  // A PR whose items span two plan units can never see the earlier unit closed first; a linked issue outside the board fails closed.
  const decision = async (edit: Parameters<typeof mergeReplay>[0]) => boardMergeDecisions(await replay(mergeReplay(edit))).find(entry => entry.pr === 1491);
  expect(await decision({ order: [1475, 1479], pulls: (data) => { data.repository.pr1491.body += '\nCloses #1479\n'; } }))
    .toMatchObject({ reason: 'merge_order', detail: '#1475 #1479 span 2 plan units; split the PR' });
  // With a plan, the plan unit decides the order; a bundle claim on the head branch does not.
  const bundleClaims = (branch: string) => (data: Json) => {
    for (const number of [1475, 1479]) {
      issueNode(data, number).comments.nodes.push({ url: `https://github.com/Ancienttwo/repo-harness/issues/${number}#issuecomment-9${number}`, createdAt: '2026-11-02T23:00:00Z', authorAssociation: 'OWNER',
        body: `repo-harness issue claim\nStatus: active\nRole: writer\nBranch: ${branch}\nIssues: #1475, #1479` });
    }
  };
  const closesBoth = (data: Json) => { data.repository.pr1491.body += '\nCloses #1479\n'; };
  expect(await mergeReason({ order: [[1475, 1479]], parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' }); }, pulls: closesBoth })).toBe('eligible');
  expect(await decision({ order: [1475, 1479], parent: bundleClaims('feat/1475-hc-transport'), pulls: closesBoth }))
    .toMatchObject({ reason: 'merge_order', detail: '#1475 #1479 span 2 plan units; split the PR' });
  // A unit merges only after every issue of each earlier unit is closed; an issue of its own unit does not wait.
  const closed = (...numbers: number[]) => (data: Json) => { for (const number of numbers) issueNode(data, number).state = 'CLOSED'; };
  expect(await decision({ order: [[1476, 1479], 1475], parent: closed(1476) })).toMatchObject({ reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1479' });
  expect(await mergeReason({ order: [[1476, 1479], 1475], parent: closed(1476, 1479) })).toBe('eligible');
  // A closed issue that the PR refs spans no unit, and the earlier units still decide.
  const refsClosed = (data: Json) => { data.repository.pr1491.body += '\nRefs #1476\n'; };
  expect(await decision({ order: [[1476, 1479], 1475], parent: closed(1476), pulls: refsClosed })).toMatchObject({ reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1479' });
  expect(await mergeReason({ order: [[1476, 1479], 1475], parent: (data) => { closed(1476, 1479)(data); issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); }, pulls: refsClosed })).toBe('eligible');
  // Only open linked issues set the PR's unit: a closed ref in a later unit neither spans nor makes the PR wait for itself.
  const tiered = (data: Json) => { issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); };
  expect(await mergeReason({ order: [1475, 1476], parent: (data) => { closed(1476)(data); tiered(data); }, pulls: refsClosed })).toBe('eligible');
  expect(await mergeReason({ order: [1475, 1476], parent: (data) => { closed(1475, 1476)(data); tiered(data); }, pulls: refsClosed })).toBe('eligible');
  expect(await mergeReason({ order: [[1475, 1479], 1476] })).toBe('eligible');
  expect(await decision({ pulls: (data) => { data.repository.pr1491.body += '\nRefs #1460\n'; } })).toMatchObject({ reason: 'item_off_board' });
  // A parent with two children or fewer needs no plan: it merges in blocked-by order.
  const planless = (blocker: string | null) => (data: Json) => {
    const { issue } = data.repository;
    issue.comments.nodes = issue.comments.nodes.filter((node: Json) => !node.body.startsWith('repo-harness plan'));
    issue.subIssues.nodes = issue.subIssues.nodes.filter((node: Json) => [1475, 1479].includes(node.number));
    if (blocker !== null) issueNode(data, 1475).blockedBy.nodes.push({ number: 1479, state: blocker });
  };
  expect(await Promise.all([planless(null), planless('CLOSED'), planless('OPEN')].map(parent => mergeReason({ parent })))).toEqual(['eligible', 'eligible', 'merge_order']);
  expect(await decision({ parent: planless('OPEN'), pulls: (data) => { data.repository.pr1491.body += '\nCloses #1479\n'; } }))
    .toMatchObject({ reason: 'merge_order', detail: 'blocker #1479 is closed only by this PR; split the PR' });
  // A bundle that closes its own blocker passes the order; #1479 has no tier label, so the Medium rule accepts it on one PASS (#3885).
  expect(await decision({ parent: (data) => { planless('OPEN')(data); bundleClaims('feat/1475-hc-transport')(data); }, pulls: closesBoth })).toEqual({ pr: 1491, eligible: true });
  // A Low PR is accepted via tier_low both outside and inside auto-pilot.
  expect((await replay(mergeReplay({ ...lowGreen, order: [1479, 1475] }))).pull_requests.find(pr => pr.number === 1494)!.acceptance).toMatchObject({ status: 'accepted', via: 'tier_low' });
});

test('merge policy: the policy file of the default branch through the one parser; an absent file or key reads as on', async () => {
  const file = (text: string) => ({ status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from(text).toString('base64') }) });
  const cases: readonly (readonly [GhAnswer | undefined, string])[] = [
    [file('{"publication":{"acceptance_merge":"on"}}'), 'on'],
    [file('{"publication":{"acceptance_merge":"off"}}'), 'off'],
    [file('{"publication":{}}'), 'on'],
    [file('{}'), 'on'],
    [undefined, 'on'],
    // The parser refuses: not JSON, a bad switch value, an unknown publication field.
    [file('{'), 'unknown'],
    [file('{"publication":{"acceptance_merge":"maybe"}}'), 'unknown'],
    [file('{"publication":{"other":true}}'), 'unknown'],
    // The read fails: a directory at the path, a 404 body with a success status, a server error, no JSON body, a killed gh.
    [{ status: 0, stdout: '[]' }, 'unknown'],
    [{ status: 0, stdout: '{"status":"404"}' }, 'unknown'],
    [{ status: 1, stdout: '{"message":"Server Error","status":"500"}' }, 'unknown'],
    [{ status: 1, stdout: '' }, 'unknown'],
    [{ status: 137, stdout: '{"status":"404"}' }, 'unknown'],
  ];
  expect(await Promise.all(cases.map(async ([policy]) => (await replay({ policy })).acceptance_merge))).toEqual(cases.map(([, expected]) => expected) as BoardV1['acceptance_merge'][]);
});

test('seat branch: git in the terminal directory on both reads; each unreadable directory gives null and no path reaches the payload', async () => {
  const branched = tmpWorkspace('board-seat-branch'); roots.push(branched);
  initGitRepo(branched);
  run('git', ['checkout', '-q', '-b', 'feat/1806-seat'], branched);
  const detached = tmpWorkspace('board-seat-detached'); roots.push(detached);
  initGitRepo(detached);
  run('git', ['commit', '-q', '--allow-empty', '-m', 'one'], detached);
  run('git', ['checkout', '-q', '--detach'], detached);
  const plain = tmpWorkspace('board-seat-plain'); roots.push(plain);
  const directories: Readonly<Record<string, string | undefined>> = { t1: branched, t2: detached, t3: plain, t4: join(plain, 'gone'), t5: undefined };
  const terminal = (cwd: string | undefined) => ({ cwd, labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.parent': '1474' } });
  const hc = watchHc({ FAKE_LS: Object.keys(directories).map(address => ({ address, state: 'live' })),
    FAKE_TERMINALS: Object.fromEntries(Object.entries(directories).map(([address, cwd]) => [address, terminal(cwd)])) });
  const expected = [['t1', 'feat/1806-seat'], ['t2', null], ['t3', null], ['t4', null], ['t5', null]];
  const execution = (await replay({ host: boardHostPorts(hc.options) })).execution;
  expect(execution.status === 'observed' && execution.terminals.map(seat => [seat.address, seat.branch])).toEqual(expected);
  const read = boardHostPorts(hc.options).seatTerminals('1186405141');
  if (read.status !== 'observed') throw new Error(read.reason);
  const list = projectBoardSeats('1186405141', REPLAY_NOW.toISOString(), seatTerminalsWithBranches(read.terminals));
  expect(list.seats.map(seat => [seat.address, seat.branch])).toEqual(expected);
  expect(JSON.stringify([execution, list])).not.toContain(plain);
  expect(JSON.stringify([execution, list])).not.toContain(branched);
});

test('board seats CLI: includes seats without a parent and keeps the repository seat fields and branches', () => {
  const labels = { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.issue': '1941', 'repo-harness.pr': '1942' };
  const hc = watchHc({
    FAKE_LS: ['t1', 't2', 't3', 't4', 't5'].map(address => ({ address, state: 'live' })),
    FAKE_TERMINALS: {
      t1: { labels },
      t2: { labels: { ...labels, 'repo-harness.parent': '1900' } },
      t3: { labels: { ...labels, 'repo-harness.repository': '99' } },
      t4: { labels: { ...labels, 'repo-harness.service': 'attention' } },
      t5: { labels: { 'repo-harness.repository': '1186405141' } },
    },
  });
  initGitRepo(hc.root);
  const terminals = JSON.parse(hc.options.env.FAKE_TERMINALS);
  terminals.t1.cwd = hc.root;
  const result = run(process.execPath, [join(import.meta.dir, '../src/cli/index.ts'), 'board', 'seats', '--json'], hc.root,
    { ...hc.options.env, FAKE_TERMINALS: JSON.stringify(terminals), REPO_HARNESS_GH_BIN: seatsGh(hc.root) });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  const document = JSON.parse(result.stdout);
  expect([document.protocol, document.kind, document.repository_id]).toEqual([1, 'repo-harness.board-seats', '1186405141']);
  expect(document.seats.map((seat: Json) => [seat.address, seat.seat, seat.issue, seat.pr, seat.parent, seat.branch]))
    .toEqual([['t1', 'worker-astra-medium', 1941, 1942, null, 'main'], ['t2', 'worker-astra-medium', 1941, 1942, '1900', null]]);
  expect(result.stdout).not.toContain(hc.root);
});

function seatsGh(root: string): string {
  const path = join(root, 'bin/gh');
  writeFileSync(path, `#!${process.execPath}\nif (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['api', '--hostname', 'github.com', 'repos/{owner}/{repo}'])) process.exit(2);\nconsole.log('{"id":1186405141}');\n`);
  chmodSync(path, 0o755);
  return path;
}

test('board seats CLI: an hc read failure returns the parents command error shape and no document', () => {
  const hc = watchHc();
  writeFileSync(join(hc.root, 'bin/hc'), `#!${process.execPath}\nprocess.exit(9);\n`);
  const result = run(process.execPath, [join(import.meta.dir, '../src/cli/index.ts'), 'board', 'seats', '--json'], hc.root,
    { ...hc.options.env, REPO_HARNESS_GH_BIN: seatsGh(hc.root) });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr)).toEqual({ ok: false, error: 'BoardSeatsError', code: 'seats_hc_failed', message: expect.any(String) });
});


/** The parent list collector on the recorded hc core; `hc: false` leaves hc off PATH. */
function replayParents(gh: (args: readonly string[]) => GhAnswer, hc = true): BoardParentsV1 {
  const root = tmpWorkspace('board-parents'); roots.push(root);
  mkdirSync(join(root, 'bin'));
  if (hc) { writeFileSync(join(root, 'bin/hc'), HC); chmodSync(join(root, 'bin/hc'), 0o755); }
  return collectBoardParents({ repo_root: root, now: () => REPLAY_NOW, gh_runner: gh, host: boardHostPorts({ env: { PATH: `${join(root, 'bin')}:/bin:/usr/bin`, FIXTURES } }) });
}

test('parent counts retain nonempty seat labels with invalid issue or PR labels, and exclude an empty seat label', () => {
  const { parent: _parent, seat_status: _status, seat: _seat, issue: _issue, pr: _pr, ...terminal } = boardSeatsFixture.seats[0]!;
  const seats = projectBoardSeats('1186405141', REPLAY_NOW.toISOString(), [
    { ...terminal, state: 'live', labels: { seat: 'worker-astra-medium', parent: '1474', issue: 'invalid' } },
    { ...terminal, state: 'live', address: 't2', labels: { seat: 'worker-astra-medium', parent: '1474', pr: 'invalid' } },
    { ...terminal, state: 'live', address: 't3', labels: { seat: '', parent: '1651' } },
  ]);
  expect(decodeBoardSeats(JSON.parse(JSON.stringify(seats))).seats.map(seat => [seat.seat, seat.seat_status])).toEqual([
    ['worker-astra-medium', 'unavailable'], ['worker-astra-medium', 'unavailable'], ['', 'unavailable'],
  ]);
  const joined = joinBoardParents(decodeBoardParents(boardParentsFixture), seats);
  expect(joined.parents.map(parent => [parent.number, parent.seats])).toEqual([[1474, 2], [1651, 0]]);
  expect(joined.active_parent).toBe(1474);
});

test('async repository identity shares local admission and repository-id decoding; a checkout without a GitHub remote starts no gh', async () => {
  const root = tmpWorkspace('board-async-identity'); roots.push(root); initGitRepo(root);
  const log = join(root, 'gh.log'), gh = join(root, 'gh');
  writeFileSync(gh, `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.IDENTITY_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(process.env.IDENTITY_REPLY);\n`, { mode: 0o755 });
  const env = { ...process.env, IDENTITY_LOG: log, IDENTITY_REPLY: '{"id":1186405141}' };
  const input = { repo_root: root, gh_bin: gh, env, signal: new AbortController().signal };
  const isGitHubRemote = (url: string) => githubRemoteRepository(url) !== null;
  expect(await readLocalRepositoryIdAsync(input, isGitHubRemote)).toBeNull();
  expect(existsSync(log)).toBe(false);
  expect(run('git', ['config', 'remote.origin.url', 'https://gitlab.com/local/repo.git'], root).status).toBe(0);
  expect(await readLocalRepositoryIdAsync(input, isGitHubRemote)).toBeNull();
  expect(existsSync(log)).toBe(false);
  expect(run('git', ['config', 'remote.origin.url', 'https://github.com/aimpact-inc/repo-harness.git'], root).status).toBe(0);
  expect(await readLocalRepositoryIdAsync(input, isGitHubRemote)).toBe(1186405141);
  expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual(['api', '--hostname', 'github.com', 'repos/{owner}/{repo}']);
  await expect(readLocalRepositoryIdAsync({ ...input, env: { ...env, IDENTITY_REPLY: '{"id":0}' } }, isGitHubRemote)).rejects.toThrow('the local GitHub repository id is unknown');
});

test('parent list reads REST issue progress and joins the existing seat projection', () => {
  const recorded = JSON.parse(fixture('open-issues.graphql.json'))[0].data.repository;
  const repository = { id: recorded.databaseId, full_name: recorded.nameWithOwner, default_branch: 'main' };
  const repositoryUrl = `https://api.github.com/repos/${repository.full_name}`;
  const issuesEndpoint = `repos/${repository.full_name}/issues?state=open&sort=updated&direction=desc&per_page=100`;
  const issues: Json[] = recorded.issues.nodes.map((node: Json) => ({
    number: node.number,
    title: node.title,
    html_url: node.url,
    created_at: node.createdAt,
    updated_at: node.updatedAt,
    sub_issues_summary: node.subIssuesSummary,
    issue_dependencies_summary: { total_blocked_by: 0 },
    state: 'open',
    repository_url: repositoryUrl,
    body: null,
    labels: [],
  }));
  issues.push({
    number: 1474,
    title: 'herdr-core 迁移：退役 classic herdr CLI（G37）',
    html_url: 'https://github.com/Ancienttwo/repo-harness/issues/1474',
    created_at: '2026-11-02T22:00:00Z',
    updated_at: '2026-11-02T23:00:00Z',
    sub_issues_summary: { total: 9, completed: 2 },
    issue_dependencies_summary: { total_blocked_by: 0 },
    state: 'open',
    repository_url: repositoryUrl,
    body: null,
    labels: [],
  });
  Object.assign(issues[0]!, {
    body: 'Issue specification v2',
    labels: [{ name: 'P1' }, { name: 'bug' }, { name: 'P1' }],
    parent_issue_url: `${repositoryUrl}/issues/1651`,
  });
  const pull = { ...issues[0], number: 1999, pull_request: { url: `${repositoryUrl}/pulls/1999` } };
  const calls: (readonly string[])[] = [];
  const answer = (pages: unknown) => (args: readonly string[]): GhAnswer => {
    calls.push(args);
    if (args[3] === 'repos/{owner}/{repo}') return { status: 0, stdout: JSON.stringify(repository) };
    if (args[3] === issuesEndpoint) return { status: 0, stdout: JSON.stringify(pages) };
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  const pages = [[...issues, pull]];
  const list = replayParents(answer(pages));
  expect(decodeBoardParents(JSON.parse(JSON.stringify(list)))).toEqual(list);
  expect(calls.splice(0)).toEqual([
    ['api', '--hostname', 'github.com', 'repos/{owner}/{repo}'],
    ['api', '--hostname', 'github.com', issuesEndpoint, '--paginate', '--slurp'],
  ]);
  const withRepoRoot = tmpWorkspace('board-parents-repo'); roots.push(withRepoRoot);
  const input = {
    repo_root: withRepoRoot,
    now: () => REPLAY_NOW,
    host: boardHostPorts({ env: { PATH: '/bin:/usr/bin', FIXTURES } }),
  };
  const withRepo = collectBoardParentsWithRepository({ ...input, gh_runner: answer(pages) });
  expect(withRepo.repository_id).toBe(repository.id);
  expect(withRepo.parents).toEqual(list);
  expect(withRepo.open_issues).toHaveLength(issues.length);
  expect(withRepo.open_issues?.find(issue => issue.number === 1474)).toEqual({
    number: 1474,
    title: 'herdr-core 迁移：退役 classic herdr CLI（G37）',
    url: 'https://github.com/Ancienttwo/repo-harness/issues/1474',
    created_at: '2026-11-02T22:00:00Z',
    updated_at: '2026-11-02T23:00:00Z',
    sub_issues: { total: 9, completed: 2 },
    body: '',
    labels: [],
    parent_number: null,
    blocker_count: 0,
  });
  expect(withRepo.open_issues?.[0]).toMatchObject({
    body: 'Issue specification v2', labels: ['P1', 'bug'], parent_number: 1651,
  });
  expect(withRepo.open_issues?.[1]?.parent_number).toBeNull();

  const malformed = [{ ...issues[0], labels: null }, ...issues.slice(1)];
  expect(() => collectBoardParentsWithRepository({ ...input, gh_runner: answer([malformed]) })).toThrow(BoardSourceError);

  // Keep the large `--slurp` transport regression from #3833.
  const largeNodes = Array.from({ length: 40 }, (_, index) => ({
    ...issues[0],
    number: 5000 + index,
    body: 'L'.repeat(52 * 1024),
    labels: [{ name: 'tier:medium' }],
  }));
  const largePayloadPath = join(withRepoRoot, 'large-open-issues.json');
  writeFileSync(largePayloadPath, JSON.stringify([largeNodes]));
  const largeGhBin = join(withRepoRoot, 'fake-large-gh');
  writeFileSync(largeGhBin, `#!${process.execPath}\nimport { readFileSync } from 'node:fs';\nif (process.argv[5] === 'repos/{owner}/{repo}') console.log(${JSON.stringify(JSON.stringify(repository))});\nelse process.stdout.write(readFileSync(${JSON.stringify(largePayloadPath)}, 'utf8'));\n`, { mode: 0o755 });
  const prevGhBin = process.env.REPO_HARNESS_GH_BIN;
  process.env.REPO_HARNESS_GH_BIN = largeGhBin;
  try {
    const largeRead = collectBoardParentsWithRepository(input);
    expect(largeRead.open_issues).toHaveLength(40);
    expect(largeRead.open_issues?.[39]?.body).toHaveLength(52 * 1024);
    expect(largeRead.open_issues?.[39]?.labels).toEqual(['tier:medium']);
  } finally {
    if (prevGhBin === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = prevGhBin;
  }
  // The operator-web fixture is this list.
  expect(list).toEqual(decodeBoardParents(boardParentsFixture));
  expect(list.repository).toBe('Ancienttwo/repo-harness');
  // t1-t3 have a seat label; t4 has none, and t5 is a seat of another repository with the same parent.
  expect(joinBoardParents(list, decodeBoardSeats(boardSeatsFixture)).parents.map(parent => [parent.number, `${parent.sub_issues.completed}/${parent.sub_issues.total}`, parent.seats])).toEqual([[1474, '2/9', 3], [1651, '3/9', 0]]);
  // The seats list keeps every seat terminal of the repository with its hc agent kind, status word and raw parent label.
  expect(decodeBoardSeats(boardSeatsFixture).seats.map(seat => [seat.address, seat.seat_status === 'observed' && [seat.seat, seat.issue, seat.pr], seat.parent, seat.agent, seat.status]))
    .toEqual([['t1', ['worker', 1476, 1499], '1474', 'codex', 'blocked'], ['t2', ['worker', 1475, 1491], '1474', 'claude-code', 'done'], ['t3', ['orchestrator', null, null], '1474', null, 'idle']]);
  const split = [issues.slice(0, 6), [...issues.slice(6), pull]];
  expect(replayParents(answer(split)).parents).toEqual(list.parents);

  // Each failed read is the whole result: no empty list and no partial list.
  const failure = (run: () => unknown) => { try { run(); return 'no error'; } catch (error) { return error instanceof BoardParentsError ? error.code : (error as Error).name; } };
  expect([
    failure(() => replayParents(() => ({ status: 1, stdout: '', stderr: 'HTTP 502' }))),
    failure(() => replayParents(answer([split[0], null]))),
  ]).toEqual(['parents_github_failed', new BoardSourceError('').name]);
  expect(replayParents(answer(pages), false)).toEqual(list);
  expect(() => decodeBoardParents({ ...list, protocol: 4 })).toThrow('unsupported board parents protocol: 4');
  expect('seats' in list).toBe(false);
  expect(list.parents.every(parent => !('seats' in parent))).toBe(true);
});

// The round-4 records of #1499 (PASS) and #1494 (FAIL) as posted: bare SHAs in the subject cell.
const ROUND_4_PASS_1499 = "repo-harness acceptance record\nAgent: Claude Code (claude-opus-5-5) coordinator, session d2630775\n\n| Round | Seat | Subject | Verdict |\n|---|---|---|---|\n| 4 | acceptor (gatekeeper, fresh Claude context, read-only) | d1558fa061febe0f5f299f91a2c59ecd7d2d97f5 | PASS: 0 P0-P2, 1 P3 |\n\nModel relation: same-family\nThe receipt tool takes rounds 1-3 only, so this comment holds round 4. Round 3 (Codex, different family) found no P0-P2 at 23627c4f5.\n\nDelta d1558fa06 (3 files) and merge 50f8f0157 (remerge-diff empty; merge-tree into main 619f7178d is clean). cx1499-r3-changelog-release-placement fixed: the diff against main adds only an `[Unreleased]` / `Breaking` section with the #1476 entry above `[0.25.2]`. cx1499-r3-owner-address-authority fixed: the address regex exists once (`herdr-core.ts:93`), used by `address()` and the owner check through `isHcAddress`. check:type exit 0; check:state-boundaries OK (533 files); herdr-task-lifecycle 8 pass after `bun run build:oar-review-host` (a fresh worktree has no `dist/oar-review-host.js`; CI builds it), herdr-core-transport 9, closeout-notify 7, the 9 other files of the PR body and generic-review 50 pass; each lifecycle core used its own HC_SESSION and HOME and was stopped. CI run 41533760984 green. No changed test, no compatibility code, no attribution.\n- rv1499-r4-oar-host-build-precondition, P3: the PR body's local verification omits `bun run build:oar-review-host` before the lifecycle test.\n\nDecision: accepted at d1558fa06. Merge hold per #1474 issuecomment-6589728962 (after the 0.25.2 release prep merge).\n";
const ROUND_4_FAIL_1494 = "repo-harness acceptance record\nAgent: Claude Code (claude-opus-5-5) coordinator, session d2630775\n\n| Round | Seat | Subject | Verdict |\n|---|---|---|---|\n| 4 | acceptor (gatekeeper, fresh Claude context, read-only) | 5c5139981b0bc5a620e3b2cd0605d61e4c76991d | FAIL: 1 P2, 1 P3 |\n\nModel relation: same-family\nThe receipt tool takes rounds 1-3 only, so this comment holds round 4.\n\nDelta 5c5139981 and merge aa8b6c3cc (remerge-diff empty). The round 3 fix is correct: the doctor relay check passes `hcOptions()`, and the doctor test fails without it. check:type pass; check:state-boundaries pass (533 files); `tests/cli/doctor.test.ts` 48/48 in 3 runs (the worker's earlier 2 failures did not reproduce); the 13 other affected files pass with the PR body counts; CI green.\n\nFindings (sibling sweep of hc calls in the changed files):\n- rv1494-r4-status-forwards-notify-secrets, P2, `src/effects/operator/notify-status.ts:80`: `readNotifyChannelStatus` passes `{ ...process.env, ...input.env }` unscrubbed to `hcListAsync`. A probe with a fake hc showed `WEBHOOK_URL` and `TELEGRAM_BOT_TOKEN` in the child env. The PR Risk section says this read starts a stopped core, so that core keeps the values and later terminals inherit them. Fix: move the `NOTIFY_SECRET_KEYS` scrub into one exported helper beside `NOTIFY_SECRET_KEYS` in `notify-relay.ts`; use it in `hcOptions()` and for the hc env here; extend one case in `tests/effects/operator-notify-status.test.ts` with an env-dumping fake hc.\n- rv1494-r4-relay-events-env-unscrubbed, P3, `src/cli/commands/herdr.ts:197` and `notify-relay.ts:254`: the relay passes `process.env` to `hcEvents`. A hand run from a shell that exports the values can start a core that keeps them. Use the same helper.\n\nDecision: not accepted at 5c5139981. The writer fixes both items with the one helper. Round 5 needs the owner's approval: rounds 1-4 all failed, which reaches the fix-and-review cap.\n";

test('acceptance: round-4 records with bare SHAs, an unparsed record, and a Low closing issue outside the board', async () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const board = await replay({
    parent: (data) => { for (const number of [1476, 1479]) issueNode(data, number).labels.nodes.push({ name: 'tier:low' }); },
    pulls: (data) => {
      const { pr1491, pr1494, pr1499 } = data.repository;
      pr1491.comments.nodes.push(comment(`repo-harness acceptance record\nSubject: commit ${pr1491.headRefOid} (PR head adds a merge of main): PASS.\n`, '2026-11-02T22:00:00Z'));
      // Both close a tier:low item and #1460, which is outside the board, and both pass Required / CI.
      for (const pr of [pr1494, pr1499]) {
        pr.body += '\nCloses #1460\n';
        pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(green);
      }
      pr1494.headRefOid = pr1494.commits.nodes[0].commit.oid = '5c5139981b0bc5a620e3b2cd0605d61e4c76991d';
      pr1494.comments.nodes.push(comment(ROUND_4_FAIL_1494, '2026-11-02T22:22:04Z'));
      pr1499.headRefOid = pr1499.commits.nodes[0].commit.oid = 'd1558fa061febe0f5f299f91a2c59ecd7d2d97f5';
      pr1499.comments.nodes.push(comment(ROUND_4_PASS_1499, '2026-11-02T22:31:58Z'));
    },
  });
  // #1494: the FAIL row parses, and the unread tier of #1460 withholds the Low path. #1499: the PASS row accepts.
  expect(board.pull_requests.map(pr => [pr.number, pr.acceptance.status, 'via' in pr.acceptance ? pr.acceptance.via : 'reason' in pr.acceptance ? pr.acceptance.reason : null])).toEqual([
    [1491, 'unknown', 'acceptance_record_unparsed'], [1494, 'not_accepted', null], [1499, 'not_accepted', null],
  ]);
});

// One round is one subject SHA: both reviews of a High round are rows of round 1 on one head (#1538).
test('acceptance: every record on the head counts, and one FAIL withholds acceptance', async () => {
  const record = (sha: string, verdict: 'PASS' | 'FAIL') => `repo-harness acceptance record\n\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 1 | acceptor | ${sha} | ${verdict} |\n`;
  const board = await replay({
    profile: 'cloud',
    pulls: (data) => {
      const { pr1491, pr1494, pr1499 } = data.repository;
      // #1491 keeps its PASS on the head, but older comments exist outside the read.
      pr1491.comments.pageInfo.hasPreviousPage = true;
      pr1494.headRefOid = pr1494.commits.nodes[0].commit.oid = 'a'.repeat(40);
      pr1494.comments.nodes.push(comment(record('a'.repeat(40), 'PASS'), '2026-11-03T00:24:00Z'), comment(record('a'.repeat(40), 'PASS'), '2026-11-03T00:27:00Z'));
      pr1499.headRefOid = pr1499.commits.nodes[0].commit.oid = 'b'.repeat(40);
      pr1499.comments.nodes.push(comment(record('b'.repeat(40), 'FAIL'), '2026-11-03T00:24:00Z'), comment(record('b'.repeat(40), 'PASS'), '2026-11-03T00:27:00Z'));
    },
  });
  expect(board.pull_requests.map(pr => [pr.number, pr.acceptance])).toEqual([
    [1491, { status: 'unknown', reason: 'comments_truncated', evidence_url: null }],
    [1494, { status: 'not_accepted' }],
    [1499, { status: 'not_accepted' }],
  ]);
});

test('review hazards decode and workflow edits narrow only their own allowed fields', () => {
  // A malformed hazard list fails at decode.
  const row = { id: 'ci-config', text: 'Changes CI.', path_visible: true, paths: ['.github/**'] };
  const allowed = { hazard: 'ci-config', paths: ['.github/workflows/*.yml'], keys: ['jobs.*.timeout-minutes'] };
  const list = (...hazards: object[]) => ({ hazards_version: 'repo-harness.review-hazards.v1', hazards, allowed_edits: allowed });
  for (const [value, error] of [
    [{ ...list(row), hazards_version: 'repo-harness.review-hazards.v2' }, 'hazards_version'],
    [list(), 'hazards'],
    [list({ ...row, paths: undefined }), 'hazard fields'],
    [list({ ...row, path_visible: false }), 'hazard fields'],
    [list({ ...row, paths: [] }), 'ci-config paths'],
    [list({ ...row, paths: ['../x'] }), 'ci-config paths'],
    [list({ ...row, text: 'a | b' }), 'ci-config text'],
    [list(row, row), 'duplicate hazard id ci-config'],
    // The allowlist only narrows its own path-visible hazard.
    [{ ...list(row), allowed_edits: { ...allowed, paths: ['src/x.yml'] } }, 'allowed_edits paths'],
    [{ ...list(row), allowed_edits: { ...allowed, keys: ['jobs..x'] } }, 'allowed_edits keys'],
  ] as const) expect(() => decodeReviewHazards(JSON.parse(JSON.stringify(value)))).toThrow(`review hazards invalid: ${error}`);
  // `**` matches zero or more whole segments, `*` stays inside one segment; the other hazards need a reviewer.
  expect(pathHazardHits(['.github/workflows/ci.yml', 'docs/.github/x', 'Dockerfile', 'bun.lock', 'install.sh'], []))
    .toEqual([
      { hazard: 'ci-config', path: '.github/workflows/ci.yml' },
    ]);
  // A cleared workflow path is no hit; the allowlist clears a workflow file only when every changed key is on or under an allowed key.
  expect(pathHazardHits(['.github/workflows/ci.yml', '.github/actions/a/action.yml'], ['.github/workflows/ci.yml'])).toEqual([{ hazard: 'ci-config', path: '.github/actions/a/action.yml' }]);
  const workflow = (job: object, on: object = { push: { paths: ['src/**'] } }) => ({ on, jobs: { test: { 'runs-on': 'ubuntu-latest', steps: [{ run: 'bun test' }], ...job } } });
  expect(workflowEditAllowed('.github/workflows/ci.yml', workflow({}), workflow({ 'timeout-minutes': 5 }, { push: { paths: ['src/**', 'tests/**'] } }))).toBe(true);
  expect(workflowEditAllowed('.github/workflows/ci.yml', workflow({}), workflow({ steps: [{ run: 'bun test', 'timeout-minutes': 5 }] }))).toBe(true);
  expect(workflowEditAllowed('.github/workflows/ci.yml', workflow({}), workflow({ permissions: { contents: 'write' } }))).toBe(false);
  expect(workflowEditAllowed('.github/workflows/ci.yml', workflow({}), workflow({ if: 'false' }))).toBe(false);
  expect(workflowEditAllowed('.github/workflows/ci.yml', workflow({}), workflow({ steps: [{ run: 'echo' }, { run: 'bun test' }] }))).toBe(false);
  expect(workflowEditAllowed('.github/actions/a/action.yml', workflow({}), workflow({}))).toBe(false);


});

test('seat binding does not pick an earlier merged Refs-only PR on a different branch', async () => {
  const recorded = await replay();
  if (recorded.execution.status !== 'observed') throw new Error('the replay observes the seats');
  const baseSeat = recorded.execution.terminals[0]!;
  const worker = (address: string, patch: Partial<Extract<BoardTerminalV1, { readonly seat_status: 'observed' }>>): BoardTerminalV1 =>
    ({ ...baseSeat, address, seat: 'worker-astra-medium', status: 'working', issue: 1479, pr: null, branch: null, ...patch });
  const nextBranchWorker = worker('t10', { branch: 'feat/1479-part2' }) as Extract<BoardTerminalV1, { readonly seat_status: 'observed' }>;
  // Open issue #1479 with an earlier merged Refs-only PR #1494 on feat/1479-part1.
  const refsMergedBoard: BoardV1 = {
    ...recorded,
    items: recorded.items.map(item => (item.number === 1479 ? { ...item, state: 'open' as const } : item)),
    pull_requests: recorded.pull_requests.map(pr => (pr.number === 1494
      ? { ...pr, state: 'merged' as const, head_ref: 'feat/1479-part1', closes: [], refs: [1479] }
      : pr)),
    execution: {
      status: 'observed',
      terminals: [
        // False-positive regression: new worker on a different branch and branchless worker on open issue stay silent.
        nextBranchWorker,
        worker('t11', { branch: null }),
        // True-positive preservation: worker still on the merged Refs-only PR branch and direct PR-labeled seat still fire.
        worker('t12', { branch: 'feat/1479-part1' }),
        worker('t13', { seat: 'gatekeeper', issue: null, pr: 1494, branch: 'feat/unrelated' }),
      ],
    },
  };
  expect(seatPullRequest(refsMergedBoard, nextBranchWorker, seatItem(refsMergedBoard, nextBranchWorker))).toBeNull();

  // Merged closing PR #1494: fires for matching branch or unreadable branch (null), but not for a different observed branch.
  const closingMergedBoard: BoardV1 = {
    ...recorded,
    pull_requests: recorded.pull_requests.map(pr => (pr.number === 1494
      ? { ...pr, state: 'merged' as const, head_ref: 'feat/1479-final', closes: [1479], refs: [] }
      : pr)),
    execution: {
      status: 'observed',
      terminals: [
        worker('t14', { branch: 'feat/1479-followup' }),
        worker('t15', { branch: 'feat/1479-final' }),
        worker('t16', { branch: null }),
      ],
    },
  };
  const target = closingMergedBoard.execution;
  if (target.status !== 'observed') throw new Error('fixture must observe terminals');
  expect(target.terminals.map(terminal => terminal.seat_status === 'observed' ? seatPullRequest(closingMergedBoard, terminal, seatItem(closingMergedBoard, terminal))?.number ?? null : null)).toEqual([null, 1494, 1494]);
});

test('the effective tier reads the High list: board record-writing code is Medium on one PASS row; a change hazard path is High on one PASS row; an I1/I2 or I3 path or incomplete evidence is High and needs two (#3885)', async () => {
  const [hook, boardWriter] = ['src/cli/installer/uninstall.ts', 'src/effects/board/review.ts'];
  const receipt = (subject_sha: string): ReviewPublishReceipt => ({
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null }, verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewed.', findings: [],
  });
  const claimAt = '2026-11-02T21:01:00Z';
  // #1499 closes tier:medium #1476, changes `files` and has one claimed different-family PASS row of its head.
  const board = (files: string[], tier: string, incomplete: boolean, policy?: GhAnswer, renamed?: Replay['renamed'], contents?: Replay['contents'], merge_base?: string) => replay({
    policy, renamed, contents, merge_base,
    owners: (results) => {
      const paths = [...files, ...(renamed ? files.flatMap(path => { const source = renamed(path); return source === undefined ? [] : [source]; }) : [])];
      results.push(...paths.filter(path => !results.some(entry => entry.path === path)).map(path => ({ path, matched: false, ambiguous: false, owningCapabilityId: null })));
    },
    parent: (data) => { issueNode(data, 1476).labels.nodes.push({ name: tier }); },
    pulls: (data) => {
      const { pr1499 } = data.repository;
      pr1499.files = { totalCount: files.length + (incomplete ? 1 : 0), nodes: files.map(path => ({ path })) };
      pr1499.comments.nodes.push(comment(renderAcceptanceRecord(receipt(pr1499.headRefOid)), '2026-11-02T22:00:00Z'));
    },
  });
  const view = async (files: string[], tier = 'tier:medium', incomplete = false, policy?: GhAnswer, renamed?: Replay['renamed'], contents?: Replay['contents']) => {
    const read = await board(files, tier, incomplete, policy, renamed, contents);
    const pr = read.pull_requests.find(entry => entry.number === 1499)!;
    return [pr.tier, pr.acceptance.status];
  };
  expect(await view([boardWriter])).toEqual(['medium', 'accepted']);
  expect(await view([boardWriter, hook])).toEqual(['high', 'not_accepted']);
  expect(await view([hook], 'tier:high')).toEqual(['high', 'not_accepted']);
  // A change hazard path sets the High tier whatever the label, but off I1/I2 paths one different-family PASS accepts it; R3 names the label.
  expect(await view(['.github/workflows/ci.yml'])).toEqual(['high', 'accepted']);
  // A modified workflow whose YAML changes only allowlisted keys has no hazard hit: its labels set the tier and R3 stays quiet. Another key stays High.
  const job = (extra: string) => (_path: string, side: string) => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n${side === 'head' ? extra : ''}    steps:\n      - run: bun test\n`;
  expect(await view(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, job('    timeout-minutes: 5\n'))).toEqual(['medium', 'accepted']);
  expect((await view(['.github/workflows/x.yml'], 'tier:low', false, undefined, undefined, job('    timeout-minutes: 5\n')))[0]).toBe('medium');
  expect(await view(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, job('    permissions: write-all\n'))).toEqual(['high', 'accepted']);
  // The old side is the merge base: a run change that the base tip shares with a stale head stays High, and R3 names it.
  const stale = (_path: string, side: 'merge_base' | 'base' | 'head') => `on: push\njobs:\n  test:\n${side === 'head' ? '    timeout-minutes: 5\n' : ''}    steps:\n      - run: ${side === 'merge_base' ? 'bun test' : 'bun run test:unit'}\n`;
  const advanced = await board(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, stale, 'c'.repeat(40));
  expect(advanced.pull_requests.find(entry => entry.number === 1499)!.tier).toBe('high');
  // A release path alone is Medium too, and R5 still names the label.
  expect(await view(['src/core/release/notes.ts'])).toEqual(['medium', 'accepted']);
  // A repository I3 path sets High; a policy that the board cannot read sets High too.
  const i3 = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"review":{"i3_paths":["src/effects/board/**"]}}').toString('base64') }) };
  expect(await view([boardWriter], 'tier:medium', false, i3)).toEqual(['high', 'not_accepted']);
  // A rename out of an I3 glob is High by its source path.
  expect(await view(['src/core/moved.ts'], 'tier:medium', false, i3, path => (path === 'src/core/moved.ts' ? boardWriter : undefined))).toEqual(['high', 'not_accepted']);
  expect(await view([boardWriter], 'tier:medium', false, { status: 1, stdout: 'HTTP 502' })).toEqual(['high', 'not_accepted']);
  // An incomplete file list can hide a High path: High, and R5 lists it as unevaluated.
  expect(await view([boardWriter], 'tier:medium', true)).toEqual(['high', 'not_accepted']);
});

test('the helper runner path alone does not trigger dual review', async () => {
  const path = 'src/effects/runtime/helper-runner.ts';
  const board = await replay(mergeReplay({
    parent: (data) => {
      const issue = issueNode(data, 1475);
      issue.body = `## Do\nChange \`${path}\`.`;
      issue.comments.nodes.push(comment(
        'repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nRuntime: claude\nModel: claude-sonnet-5-5',
        '2026-11-02T21:15:00Z',
      ));
    },
    pulls: ({ repository: { pr1491 } }) => {
      pr1491.files = { totalCount: 1, nodes: [{ path, additions: 51, deletions: 0 }] };
      pr1491.comments.nodes = [];
    },
  }, {
    owners: (results) => { results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); },
  }));
  const decisions = planReview({
    board,
    comments: new Map([[1491, { truncated: false, comments: [] }]]),
    gatekeeper: { id: 'gatekeeper', seat: DEFAULT_SEATS_CONFIG.gatekeeper, line: 'gatekeeper' },
    reviewer: DEFAULT_SEATS_CONFIG.reviewer,
  });
  expect(decisions.find(decision => decision.pr === 1491)).toMatchObject({
    action: 'skip', reason: 'accepted',
  });
});

test('acceptance disposition: a FAIL row is ignored only when every finding of its record is resolved for that record and subject', async () => {
  const boardWriter = 'src/effects/board/review.ts';
  const base = 'https://github.com/Ancienttwo/repo-harness';
  const receipt = (subject_sha: string, verdict: 'PASS' | 'FAIL', round: number): ReviewPublishReceipt => ({
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null }, verdict, model_relation: 'different-family', summary: 'Reviewed.',
    findings: verdict === 'PASS' ? [] : [
      { id: 'R1-1', severity: 'P2', path: 'a.ts', line: 1, evidence: 'e', fix: 'f' },
      { id: 'R1-2', severity: 'P2', path: 'b.ts', line: 2, evidence: 'e', fix: 'f' },
    ],
  });
  const failAt = '2026-11-02T22:00:00Z';
  const failUrl = `${base}/pull/1499#issuecomment-${Date.parse(failAt)}`;
  const projected = async (dispositions: string[], mangleSecond = false, laterPass = true) => {
    const read = await replay({
      owners: (results) => { results.push({ path: boardWriter, matched: false, ambiguous: false, owningCapabilityId: null }); },
      parent: (data) => { issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); },
      pulls: (data) => {
        const { pr1499 } = data.repository;
        const head = pr1499.headRefOid;
        pr1499.files = { totalCount: 1, nodes: [{ path: boardWriter }] };
        const failRecord = renderAcceptanceRecord(receipt(head, 'FAIL', 1));
        // A bullet marker outside the record shape makes the finding list unreadable.
        pr1499.comments.nodes.push(comment(mangleSecond ? failRecord.replace('- P2 R1-2', '* P2 R1-2') : failRecord, failAt));
        if (laterPass) {
          pr1499.comments.nodes.push(comment(renderAcceptanceRecord(receipt(head, 'PASS', 2)), '2026-11-02T22:30:00Z'));
        }
        dispositions.forEach((body, index) => pr1499.comments.nodes.push(comment(body, `2026-11-02T22:4${index}:00Z`)));
      },
    });
    return read;
  };
  const status = async (dispositions: string[], mangleSecond = false) => (await projected(dispositions, mangleSecond)).pull_requests.find(entry => entry.number === 1499)!.acceptance.status;
  const head1499 = (await replay()).pull_requests.find(entry => entry.number === 1499)!.head_sha;
  const disposition = (findings: string, record = failUrl, subject = head1499) =>
    `repo-harness acceptance disposition\nRecord: ${record}\nSubject: ${subject}\nFindings: ${findings}\nDecision: ${base}/issues/2202#issuecomment-1\n`;
  expect(await status([])).toBe('not_accepted');
  // The newest record of each seat, any subject: the pre-#3353 seatless records on #1499 belong to no seat, while the two added gatekeeper records update gatekeeper.
  expect((await projected([])).pull_requests.find(entry => entry.number === 1499)!.review_records)
    .toEqual({ status: 'observed', reviewer: null, gatekeeper: '2026-11-02T22:30:00Z', head: { gatekeeper: true, reviewer: false } });
  expect(await status([disposition('R1-1')])).toBe('not_accepted');
  expect(await status([disposition('R1-1'), disposition('R1-2')])).toBe('accepted');
  expect(await status([disposition('R1-1, R1-2')])).toBe('accepted');
  expect(await status([disposition('R1-1')], true)).toBe('not_accepted');
  expect(await status([disposition('R1-1, R1-2')], true)).toBe('not_accepted');
  expect(await status([disposition('R1-1, R1-2', `${base}/pull/1499#issuecomment-7`)])).toBe('not_accepted');
  expect(await status([disposition('R1-1, R1-2', failUrl, 'd'.repeat(40))])).toBe('not_accepted');
  // The unresolved FAIL record is preserved until every finding has a disposition.
  const failedAt = (board: BoardV1) => board.pull_requests.find(entry => entry.number === 1499)!.review_fail?.recorded_at ?? null;
  expect(failedAt(await projected([disposition('R1-1')]))).toBe(failAt);
  expect(failedAt(await projected([disposition('R1-1, R1-2')]))).toBeNull();
  // The relay (#2910) opens on a real `PASS` row only: a disposition clears a failure, it does not supply the review. The rendered records carry `Seat: gatekeeper`.
  const verdict = (board: BoardV1) => board.pull_requests.find(entry => entry.number === 1499)!.gatekeeper_review;
  expect([verdict(await projected([])), verdict(await projected([disposition('R1-1, R1-2')]))]).toEqual(['fail', 'pass']);
  expect([verdict(await projected([], false, false)), verdict(await projected([disposition('R1-1, R1-2')], false, false))]).toEqual(['fail', 'none']);
});

test('a rendered record with multiline finding values parses to its finding IDs', () => {
  const receipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: 'a'.repeat(40), risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null }, verdict: 'FAIL', model_relation: 'different-family', summary: 'Reviewed.',
    findings: [
      { id: 'R1-1', severity: 'P2', path: 'a.ts', line: 1, evidence: 'first line\n  second line', fix: 'one\n\ntwo' },
      { id: 'R1-0', severity: 'P1', path: 'b.ts', line: 1, trigger: 'first step\nsecond step', evidence: 'Broken.', fix: 'Check the input.' },
      { id: 'R1-2', severity: 'P3', message: 'nit\ntext' },
    ],
  };
  const body = renderAcceptanceRecord(receipt);
  expect(body).toContain('- P1 R1-0 at b.ts:1: trigger: first step second step; Broken. -> Check the input.');
  expect(parseRecordFindings({ url: 'u', created_at: '2026-11-02T22:00:00Z', author_association: 'OWNER', body })).toEqual(['R1-1', 'R1-0', 'R1-2']);
  // The GitHub review body is not the record: it keeps the line breaks of a finding outside the diff.
  expect(reviewPayloadFromReceipt(receipt, new Map()).body).toContain('first line\n  second line');

  // PRRT_kwDORrcbFc6_bZtf (F4): finding IDs with spaces, colons, 'at', multiple spaces, or newlines round-trip cleanly while malformed bullets fail closed.
  const complexIdReceipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 2, subject_sha: 'b'.repeat(40), risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' }, verdict: 'FAIL', model_relation: 'different-family', summary: 'Reviewed.',
    findings: [
      { id: 'missing output', severity: 'P1', path: 'src/a.ts', line: 10, trigger: 'Run missing output.', evidence: 'Broken 1.', fix: 'Fix 1.' },
      { id: 'authorization:missing', severity: 'P1', path: 'src/a.ts', line: 20, trigger: 'Run auth.', evidence: 'Broken 2.', fix: 'Fix 2.' },
      { id: 'bug at foo', severity: 'P1', path: 'src/a.ts', line: 30, trigger: 'Run bug at foo.', evidence: 'Broken 3.', fix: 'Fix 3.' },
      { id: 'foo at', severity: 'P1', path: 'src/a.ts', line: 40, trigger: 'Run foo at.', evidence: 'Broken 4.', fix: 'Fix 4.' },
      { id: 'nit: bar', severity: 'P1', path: 'src/a.ts', line: 50, trigger: 'Run nit: bar.', evidence: 'Broken 5.', fix: 'Fix 5.' },
      { id: 'a  b', severity: 'P1', path: 'src/a.ts', line: 60, trigger: 'Run two spaces.', evidence: 'Broken 6.', fix: 'Fix 6.' },
      { id: 'multi\nline', severity: 'P1', path: 'src/a.ts', line: 70, trigger: 'Run newline.', evidence: 'Broken 7.', fix: 'Fix 7.' },
      { id: 'nit: bar', severity: 'P3', message: 'Check nit formatting.' },
    ],
  };
  const complexComment = { url: 'u2', created_at: '2026-11-02T22:00:00Z', author_association: 'OWNER', body: renderAcceptanceRecord(complexIdReceipt) };
  expect(parseRecordFindings(complexComment)).toEqual([
    'missing output',
    'authorization:missing',
    'bug at foo',
    'foo at',
    'nit: bar',
    'a  b',
    'multi\nline',
    'nit: bar',
  ]);
  expect(parseRecordFindingEntries(complexComment)?.at(-1)).toEqual({ severity: 'P3', id: 'nit: bar', path: null });
  for (const malformedBody of [
    'repo-harness acceptance record\n\nFindings:\n\n- P1 broken bullet',
    'repo-harness acceptance record\n\nFindings:\n\n- P3 "unclosed',
    'repo-harness acceptance record\n\nFindings:\n\n- P1 "   " at src/a.ts:10: ev -> fx',
    'repo-harness acceptance record\n\nFindings:\n\n- P1  foo at src/a.ts:10: ev -> fx',
    'repo-harness acceptance record\n\nFindings:\n\n- P1 foo  at src/a.ts:10: ev -> fx',
    'repo-harness acceptance record\n\nFindings:\n\n- P3  foo: msg',
    'repo-harness acceptance record\n\nFindings:\n\n- P3 foo : msg',
  ]) {
    const malformed = { url: 'u3', created_at: '2026-11-02T22:00:00Z', author_association: 'OWNER', body: malformedBody };
    expect(parseRecordFindings(malformed)).toBeNull();
  }
});

test('seat liveness observes actual child processes and transcript byte progress', async () => {
  const recorded = await replay();
  const since = Date.parse(recorded.observed_at) - STALLED_WORKING_MS - 60_000;
  const screen = (text: string) => seatScreenHash(text);
  // boardHostPorts().childProcessCounts() returns both counts and direct child_pids from one `ps` read.
  const psBin = tmpWorkspace('a22-ps-bin');
  roots.push(psBin);
  writeFileSync(join(psBin, 'ps'), `#!/bin/sh\nprintf '  5001 4444\\n  5002 4444\\n  9001 4242\\n'\n`);
  chmodSync(join(psBin, 'ps'), 0o755);
  const psRead = boardHostPorts({ env: { PATH: `${psBin}:/bin:/usr/bin` } }).childProcessCounts();
  expect(psRead).toEqual({ status: 'observed', counts: new Map([[4444, 2], [4242, 1]]), child_pids: new Map([[4444, [5001, 5002]], [4242, [9001]]]) });

  // The collector reads the process table once, computes child_pids_digest from child_pids, and reads stage-seat transcript_bytes.
  const repoId = 990_000_000 + process.pid;
  const seatSessionDir = join('/tmp/repo-harness-seats', String(repoId));
  const transcriptDir = tmpWorkspace('a22-transcript');
  roots.push(transcriptDir, seatSessionDir);
  const transcriptPath = join(transcriptDir, 'orch.jsonl');
  writeFileSync(transcriptPath, '{"line":1}\n');
  recordSeatSession(
    { seat: 'orchestrator', repository: String(repoId) },
    { host: 'claude', sessionId: 's1', transcriptPath, source: 'startup', model: 'opus', effort: 'high' },
    REPLAY_NOW,
  );
  const read = (address: string, seatName: string, status_ms: number, pid: number, extraLabels: Record<string, string> = {}) =>
    ({ address, name: null, agent: 'pi', state: 'live', status: 'working', status_kind: null, status_msg: null,
      status_ms, turn: 3, cwd: null, where: 'repo-harness / 1', agent_pid: pid, labels: { seat: seatName, ...extraLabels } }) as const;
  const screens: string[] = [];
  const host: BoardHostPortsV1 = { ...boardHostPorts({ env: { PATH: '/nonexistent' } }),
    seatTerminals: () => ({ status: 'observed', terminals: [
      read('t7', 'worker-astra-medium', since, 4242, { issue: '1477' }),
      read('t3', 'orchestrator', since, 4444),
      read('t8', 'worker-astra-medium', Date.parse(recorded.observed_at) - 60_000, 4343, { issue: '1477' }),
    ] }),
    childProcessCounts: () => ({ status: 'observed', counts: new Map([[4343, 2], [4444, 1]]), child_pids: new Map([[4343, [10, 11]], [4444, [5001]]]) }),
    seatRead: (address) => { screens.push(address); return { status: 'observed', text: '\u280b Working (5m 12s)', complete: false, why: 'working' }; } };
  const firstRead = await replay({ host, parent: (data) => { data.repository.databaseId = repoId; } });
  expect([firstRead.seat_liveness, screens]).toEqual([{
    status: 'observed',
    probes: [
      { address: 't7', status_ms: since, turn: 3, children: 0, screen_hash: screen('\u2819 Working (9m 1s)'), child_pids_digest: childPidsDigest([]), transcript_bytes: null },
      { address: 't3', status_ms: since, turn: 3, children: 1, screen_hash: screen('\u2819 Working (9m 1s)'), child_pids_digest: childPidsDigest([5001]), transcript_bytes: 11 },
    ],
  }, ['t7', 't3']]);
  // Appending bytes to the orchestrator transcript advances transcript_bytes and suppresses A22 on the next poll (>5m later), while 1s apart emits no A22.
  writeFileSync(transcriptPath, '{"line":1}\n{"line":2}\n');
  const secondRead = await replay({ host, parent: (data) => { data.repository.databaseId = repoId; } });
  expect(secondRead.seat_liveness).toMatchObject({ status: 'observed', probes: [
    { address: 't7', transcript_bytes: null }, { address: 't3', transcript_bytes: 22 },
  ] });

});

test('the host read maps the Herdr.app where label and leaves an unbound seat null', async () => {
  const labels = { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.parent': '1474' };
  const hc = watchHc({ FAKE_LS: ['t1', 't2'].map(address => ({ address, state: 'live' })), FAKE_TERMINALS: {
    t1: { labels: { ...labels, 'repo-harness.issue': '1476', 'herdr.space': 'sp1', where: 'repo-harness / #1474' } },
    t2: { labels: { ...labels, 'repo-harness.issue': '1477' } },
  } });
  const read = boardHostPorts(hc.options).seatTerminals('1186405141');
  expect(read.status === 'observed' && read.terminals.map(terminal => [terminal.address, terminal.where])).toEqual([['t1', 'repo-harness / #1474'], ['t2', null]]);

});

// A fake hc for the watcher: every call is logged; `get` answers from FAKE_TERMINALS, `wait` from FAKE_WAITS by address.
const WATCH_HC = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('fs');
const args = process.argv.slice(2);
appendFileSync(process.env.HC_LOG, JSON.stringify(args) + '\\n');
const terminals = JSON.parse(process.env.FAKE_TERMINALS);
const address = args.at(-1);
const out = value => console.log(JSON.stringify(value));
if (args[0] === 'get') {
  // FAKE_FINISH_AT: the address finishes at its nth get call.
  const finishAt = JSON.parse(process.env.FAKE_FINISH_AT || '{}')[address];
  const gets = readFileSync(process.env.HC_LOG, 'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line)).filter(call => call[0] === 'get' && call.at(-1) === address).length;
  const killed = readFileSync(process.env.HC_LOG, 'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line)).some(call => call[0] === 'kill' && call.at(-1) === address);
  out({ address, state: killed || (finishAt && gets >= finishAt) ? 'finished' : 'live', turn: 1, labels: { 'repo-harness.seat': 'x' }, ...terminals[address] });
}
else if (args[0] === 'send' && process.env.FAKE_SEND_FAIL) { process.stderr.write(JSON.stringify({ error: { kind: 'blocked', message: 'blocked' } })); process.exit(9); }
else if (args[0] === 'send') out({ started: true, turn: 2 });
else if (args[0] === 'read') out(JSON.parse(process.env.FAKE_READ));
else if (args[0] === 'kill') out({ address, state: 'finished', turn: 1, labels: { 'repo-harness.seat': 'x' } });
else if (args[0] === 'rm' && process.env.FAKE_RM_FAIL) { process.stderr.write(JSON.stringify({ error: { kind: 'blocked', message: 'rm failed' } })); process.exit(9); }
else if (args[0] === 'rm') out({ removed: address });
else if (args[0] === 'wait') out({ terminal: address, turn: 2, ...JSON.parse(process.env.FAKE_WAITS)[address] });
// As the live core: ls --label keeps the rows whose labels carry every pair.
else if (args[0] === 'ls') out({ terminals: JSON.parse(process.env.FAKE_LS).filter(row => args.every((arg, at) => args[at - 1] !== '--label'
  || (terminals[row.address]?.labels ?? {})[arg.slice(0, arg.indexOf('='))] === arg.slice(arg.indexOf('=') + 1))) });
else if (args[0] === 'connect') {
  const req = JSON.parse(readFileSync(0, 'utf8').trim());
  const wanted = Object.entries(req.params?.labels ?? {});
  const calls = readFileSync(process.env.HC_LOG, 'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line));
  const matched = JSON.parse(process.env.FAKE_LS)
    .filter(row => wanted.every(([key, value]) => (terminals[row.address]?.labels ?? {})[key] === value))
    .map(row => {
      const killed = calls.some(call => call[0] === 'kill' && call.at(-1) === row.address);
      const base = { address: row.address, state: killed ? 'finished' : (row.state ?? 'live'), turn: 1, labels: { 'repo-harness.seat': 'x' }, ...terminals[row.address] };
      return killed ? { ...base, state: 'finished' } : base;
    });
  out({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals: matched } });
}
else if (args[0] === 'run') out({ address: 't20', state: 'live' });
else process.exit(2);
`;

function watchHc(env: Json = {}) {
  const root = tmpWorkspace('board-watch'); roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/hc'), WATCH_HC); chmodSync(join(root, 'bin/hc'), 0o755);
  const log = join(root, 'hc.log');
  writeFileSync(log, '');
  const options = { env: { PATH: `${join(root, 'bin')}:/bin:/usr/bin`, HC_LOG: log, FAKE_TERMINALS: '{}', FAKE_WAITS: '{}', FAKE_LS: '[]',
    ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])) } };
  return { root, options, calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) };
}

test('board seats: the issue or pr label of a board item selects a seat with no parent label', async () => {
  const room = (labels: Json) => ({ labels: { 'repo-harness.repository': '1186405141', ...labels } });
  const hc = watchHc({
    FAKE_LS: ['t1', 't2', 't3', 't4', 't5'].map(address => ({ address, state: 'live' })),
    FAKE_TERMINALS: {
      t1: room({ 'repo-harness.seat': 'worker-opus-high', 'repo-harness.issue': '1477' }),
      t2: room({ 'repo-harness.seat': 'gatekeeper', 'repo-harness.pr': '1491' }),
      t3: room({ 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.issue': '1721', 'repo-harness.parent': '1474' }),
      t4: room({ 'repo-harness.seat': 'reviewer', 'repo-harness.pr': '1462' }),
      t5: room({ 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.parent': '1474' }),
    },
  });
  const board = await replay({ host: boardHostPorts(hc.options) });
  expect(board.pull_requests.map(pr => pr.number)).not.toContain(1462);
  expect(board.execution.status === 'observed' && board.execution.terminals.map(terminal => terminal.address)).toEqual(['t1', 't2', 't5']);
  expect(supervisorObservationWindowMs(board)).toBe(15 * 60_000);
});

test('the retired one-shot dependency migration is absent from the CLI', () => {
  const root = tmpWorkspace('board-migration-retired');
  const cli = join(import.meta.dir, '../src/cli/index.ts');
  const help = run(process.execPath, [cli, 'board', '--help'], root);
  expect(help.status).toBe(0);
  expect(help.stdout).not.toContain('migrate-dependencies');
  const retired = run(process.execPath, [cli, 'board', 'migrate-dependencies', '--parent', '1', '--json'], root);
  expect(retired.status).toBe(1);
  expect(retired.stdout).toBe('');
  expect(retired.stderr).toContain("too many arguments for 'board'");
  expect(retired.stderr).toContain('migrate-dependencies');
});

test('the seat text redaction withholds whole and cut private key blocks and a line over the limit', () => {
  const W = SEAT_TEXT_LINE_WITHHELD;
  const [begin, body, end] = ['-----BEGIN PRIVATE KEY-----', 'MC4CAQAwBQYDK2VwBCIEIGv0a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u', '-----END PRIVATE KEY-----'];
  const [pgpBegin, pgpEnd] = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', '-----END PGP PRIVATE KEY BLOCK-----'];
  const newForms = [['SSH2 ENCRYPTED PRIVATE KEY', '---- ', ' ----'], ['RSA-PSS PRIVATE KEY', '-----', '-----'], ['PGP SECRET KEY BLOCK', '-----', '-----']].map(([label, open, close]) => ['BEGIN', 'END'].map(word => `${open}${word} ${label}${close}`));
  const cases: readonly [string, readonly string[], readonly string[]][] = [
    ['whole key', ['before', begin, body, body, end, 'after'], ['before', W, W, W, W, 'after']],
    ['another key type', ['-----BEGIN EC PRIVATE KEY-----', body, '-----END EC PRIVATE KEY-----', 'after'], [W, W, W, 'after']],
    ['a PGP key', [pgpBegin, body, pgpEnd, 'after'], [W, W, W, 'after']],
    ['window end cuts a PGP key', ['before', pgpBegin, body], ['before', W, W]],
    ['hc read starts inside a PGP key', [body, pgpEnd, 'after'], [W, W, 'after']],
    ...newForms.flatMap(([formBegin, formEnd]): [string, readonly string[], readonly string[]][] => [
      [`whole ${formBegin}`, [formBegin, body, formEnd, 'after'], [W, W, W, 'after']],
      [`window end cuts ${formBegin}`, ['before', formBegin, body], ['before', W, W]],
      [`hc read starts inside ${formBegin}`, [body, formEnd, 'after'], [W, W, 'after']],
    ]),
    ['a key label outside the named forms', ['-----BEGIN TSS2 PRIVATE KEY-----', body, '-----END TSS2 PRIVATE KEY-----', 'after'], [W, W, W, 'after']],
    ['key on one line', [`key ${begin}${body}${end}`, 'after'], [W, 'after']],
    ['hc read starts inside the key', [body, end, 'after'], [W, W, 'after']],
    ['window end cuts the key', ['before', begin, body], ['before', W, W]],
    ['an open key followed by another key', ['x', begin, 'K1', 'K2', begin, 'K3', end, 'y'], ['x', W, W, W, W, W, W, 'y']],
    ['a line that ends one key and opens another', [`${begin} K ${end} ${begin}`, 'Kz', 'y'], [W, W, W]],
    ['line over the limit', ['a'.repeat(1001), 'a'.repeat(1000)], [W, 'a'.repeat(1000)]],
    ['redaction grows a line over the limit', [`${'a'.repeat(976)} Authorization: Bearer x`, `${'a'.repeat(900)} Authorization: Bearer x`], [W, `${'a'.repeat(900)} Authorization: Bearer [REDACTED]`]],
  ];
  for (const [name, input, lines] of cases) expect([name, redactSeatTextLines(input.join('\n'))]).toEqual([name, lines]);
});

test('board closeout: proofs come first; a bound, clean, pushed seat closes and the merged worktree goes; a dirty, unpushed or conflicting seat, a missing proof and a failed step keep their state with the reason', async () => {
  const root = tmpWorkspace('board-closeout'); roots.push(root);
  const main = join(root, 'main'), origin = join(root, 'origin.git');
  const git = (cwd: string, ...args: string[]) => {
    const result = run('git', args, cwd);
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  mkdirSync(main); initGitRepo(main);
  writeFileSync(join(main, '.gitignore'), '.ai/\n');
  git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'base');
  git(main, 'remote', 'add', 'origin', origin); git(main, 'push', '-q', '-u', 'origin', 'main');
  const pullRequests: Record<string, Json> = {};
  const worktree = (name: string, pr: number, issue: number) => {
    const path = join(root, name);
    git(main, 'worktree', 'add', '-q', '-b', `feat/${name}`, path);
    writeFileSync(join(path, `${name}.txt`), name);
    git(path, 'add', '.'); git(path, 'commit', '-q', '-m', name); git(path, 'push', '-q', '-u', 'origin', `feat/${name}`);
    mkdirSync(join(path, '.ai/harness'), { recursive: true });
    writeFileSync(join(path, '.ai/harness/active-worktree'), `${path}\n`);
    const head = git(path, 'rev-parse', 'HEAD');
    git(main, 'merge', '-q', '--no-ff', '-m', `merge ${name}`, `feat/${name}`); git(main, 'push', '-q', 'origin', 'main');
    pullRequests[String(pr)] = { number: pr, state: 'MERGED', baseRefName: 'main', headRefName: `feat/${name}`, headRefOid: head,
      mergeCommit: { oid: git(main, 'rev-parse', 'HEAD') }, closingIssuesReferences: [{ number: issue, repository: { id: 'R_this' } }], body: '' };
    return path;
  };
  const clean = worktree('clean', 21, 11), kept = worktree('kept', 22, 12), dirty = worktree('dirty', 23, 13), partial = worktree('partial', 24, 14);
  const branchfail = worktree('branchfail', 25, 15), rmfail = worktree('rmfail', 26, 16), child = worktree('child', 27, 17);
  // #29 only says `Refs #19`: no closing issue, so its seats bind by the head branch of their checkout (#2071).
  const refsonly = worktree('refsonly', 29, 19);
  pullRequests['29']!.closingIssuesReferences = []; pullRequests['29']!.body = 'Refs #19';
  // #30 closes issue 20 and names issue 21: a head-worktree seat of issue 77 binds nothing, one of issue 21 closes, and one of issue 21 under another PR's label is a conflict that keeps the worktree.
  const refsconf = worktree('refsconf', 30, 20);
  pullRequests['30']!.body = 'Closes #20\nRefs #21';
  // #31 is the writer worktree of a finished row terminal whose review worktree goes before its own closeout (#2658).
  const withdrawn = worktree('withdrawn', 31, 31), withdrawnReview = join(root, 'withdrawn-review');
  mkdirSync(withdrawnReview);
  // #32 merged into origin/main with no linked worktree left on feat/nonhead (#4043); its seats ran in another clean worktree and a dirty checkout.
  const nonheadTmp = join(root, 'nonhead-tmp');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/nonhead', nonheadTmp);
  writeFileSync(join(nonheadTmp, 'nonhead.txt'), 'nonhead');
  git(nonheadTmp, 'add', '.'); git(nonheadTmp, 'commit', '-q', '-m', 'nonhead');
  const nonheadOid = git(nonheadTmp, 'rev-parse', 'HEAD');
  git(main, 'merge', '-q', '--no-ff', '-m', 'merge nonhead', 'feat/nonhead'); git(main, 'push', '-q', 'origin', 'main');
  git(main, 'worktree', 'remove', '--force', nonheadTmp);
  git(main, 'branch', '-D', 'feat/nonhead');
  pullRequests['32'] = { number: 32, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/nonhead', headRefOid: nonheadOid,
    mergeCommit: { oid: git(main, 'rev-parse', 'HEAD') }, closingIssuesReferences: [{ number: 32, repository: { id: 'R_this' } }], body: '' };
  // #33 has a merge commit that is not in origin/main: merge proof still stops closeout before any pane closes.
  pullRequests['33'] = { number: 33, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/unfetched', headRefOid: nonheadOid,
    mergeCommit: { oid: 'f'.repeat(40) }, closingIssuesReferences: [{ number: 33, repository: { id: 'R_this' } }], body: '' };
  // #34 merged into origin/main and GitHub auto-deleted its remote head branch; seats with HEAD at/under head_oid close while a commit outside head_oid stays kept (#4043).
  const autodelAnc = join(root, 'autodel-anc');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/autodel-anc', autodelAnc);
  writeFileSync(join(autodelAnc, 'a1.txt'), 'one');
  git(autodelAnc, 'add', '.'); git(autodelAnc, 'commit', '-q', '-m', 'autodel one');
  const autodelHeadTmp = join(root, 'autodel-head-tmp');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/autodel', autodelHeadTmp, 'feat/autodel-anc');
  writeFileSync(join(autodelHeadTmp, 'a2.txt'), 'two');
  git(autodelHeadTmp, 'add', '.'); git(autodelHeadTmp, 'commit', '-q', '-m', 'autodel two');
  const autodelHeadOid = git(autodelHeadTmp, 'rev-parse', 'HEAD');
  git(main, 'merge', '-q', '--no-ff', '-m', 'merge autodel', 'feat/autodel'); git(main, 'push', '-q', 'origin', 'main');
  git(main, 'worktree', 'remove', '--force', autodelHeadTmp);
  git(main, 'branch', '-D', 'feat/autodel');
  const autodelExtra = join(root, 'autodel-extra');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/autodel-extra', autodelExtra, 'feat/autodel-anc');
  writeFileSync(join(autodelExtra, 'extra.txt'), 'unmerged');
  git(autodelExtra, 'add', '.'); git(autodelExtra, 'commit', '-q', '-m', 'extra outside merged head');
  pullRequests['34'] = { number: 34, state: 'MERGED', baseRefName: 'main', headRefName: 'feat/autodel', headRefOid: autodelHeadOid,
    mergeCommit: { oid: git(main, 'rev-parse', 'HEAD') }, closingIssuesReferences: [{ number: 34, repository: { id: 'R_this' } }], body: '' };
  // #21 also closes issue 12 of another repository, which binds no local seat.
  pullRequests['21']!.closingIssuesReferences.push({ number: 12, repository: { id: 'R_other' } });
  // A clean checkout of another project under a stale pr label.
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere); initGitRepo(elsewhere); git(elsewhere, 'commit', '-q', '--allow-empty', '-m', 'other');
  // Git refuses the deletion of feat/branchfail, so its exact removal stops after the checkout is gone.
  mkdirSync(join(root, 'hooks'));
  writeFileSync(join(root, 'hooks/reference-transaction'), `#!/bin/sh\n[ "$1" = prepared ] || exit 0\ngrep -q ' 0\\{40\\} refs/heads/feat/branchfail$' && exit 1\nexit 0\n`);
  chmodSync(join(root, 'hooks/reference-transaction'), 0o755);
  git(main, 'config', 'core.hooksPath', join(root, 'hooks'));
  writeFileSync(join(dirty, 'draft.txt'), 'dirty');
  // Reviewer checkouts of #22: one with a commit that origin does not have, one with an uncommitted file.
  const checkout = (name: string) => {
    const path = join(root, name);
    git(main, 'worktree', 'add', '-q', '-b', `review/${name}`, path); git(path, 'push', '-q', '-u', 'origin', `review/${name}`);
    return path;
  };
  const unpushed = checkout('unpushed'), edited = checkout('edited'), cleanOther = checkout('other-clean');
  git(unpushed, 'commit', '-q', '--allow-empty', '-m', 'local only');
  writeFileSync(join(edited, 'note.txt'), 'draft');
  const terminal = (address: string, cwd: string | null, labels: Record<string, string>, state: 'live' | 'finished' = 'live', seat: string | null = 'worker-astra-medium', status: string | null = 'done') => ({ address, name: null, agent: 'claude-code', state, status,
    status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd, foreground_cwd: state === 'live' ? cwd : null, where: 'repo-harness / #1474', agent_pid: null, labels: { ...(seat === null ? {} : { seat }), ...labels } });
  const terminals = [terminal('t1', clean, { issue: '11' }), terminal('t2', clean, { seat: 'gatekeeper', pr: '21' }), terminal('t3', join(root, 'gone-caller'), { seat: 'orchestrator' }, 'finished'),
    terminal('t4', kept, { issue: '12' }), terminal('t5', unpushed, { seat: 'reviewer', pr: '22' }), terminal('t6', kept, { issue: '12', pr: '99' }),
    terminal('t7', edited, { seat: 'gatekeeper', pr: '22' }), terminal('t8', main, { seat: 'reviewer', pr: '23' }), terminal('t9', main, { seat: 'reviewer', pr: '24' }),
    terminal('t10', elsewhere, { seat: 'reviewer', pr: '22' }), terminal('t11', main, { seat: 'reviewer', pr: '25' }),
    // Finished terminals (#2021) pass the same label and checkout proofs as live ones.
    terminal('t12', clean, { seat: 'reviewer', pr: '21' }, 'finished'), terminal('t13', elsewhere, { seat: 'reviewer', pr: '22' }, 'finished'),
    terminal('t14', kept, { issue: '12', pr: '99' }, 'finished'), terminal('t15', null, { seat: 'reviewer', pr: '22' }, 'finished'),
    terminal('t16', main, { seat: 'reviewer', pr: '77' }, 'finished'), terminal('t17', main, { seat: 'reviewer', pr: '26' }, 'finished'),
    terminal('t18', main, { seat: 'reviewer', pr: '27' }),
    terminal('t20', refsonly, { issue: '19' }),
    terminal('t21', refsconf, { issue: '77' }), terminal('t23', refsconf, { issue: '21' }),
    // A finished seat whose cwd directory is gone; #2658 removes its record and does not keep the PR worktree.
    terminal('t28', join(root, 'withdrawn-review'), { seat: 'reviewer', pr: '31' }, 'finished'),
    // Finished seats of pull requests that no closeout binds: #2675 removes t29 and reports the failed hc rm of t31, keeps
    // t30 whose cwd exists, and leaves t32 without a seat label to the runtime cleanup of the task session.
    terminal('t29', join(root, 'gone-review'), { seat: 'reviewer', pr: '40' }, 'finished'), terminal('t30', elsewhere, { seat: 'reviewer', pr: '41' }, 'finished'),
    terminal('t31', join(root, 'gone-other-review'), { seat: 'gatekeeper', pr: '42' }, 'finished'), terminal('t32', join(root, 'gone-task'), {}, 'finished', null),
    // #4043: seats bound to merged PR #32 (no linked worktree on feat/nonhead) and PR #23 (dirty head worktree):
    // clean finished seats in another worktree close; running, dirty, live-child, and missing-subdir-of-dirty-checkout seats stay kept.
    terminal('t33', dirty, { seat: 'worker-astra-medium', issue: '13' }),
    terminal('t34', cleanOther, { seat: 'worker-astra-medium', issue: '32' }),
    terminal('t35', cleanOther, { seat: 'reviewer', pr: '32' }, 'live', 'reviewer', 'idle'),
    terminal('t36', cleanOther, { seat: 'gatekeeper', pr: '32' }, 'live', 'gatekeeper', 'working'),
    terminal('t37', edited, { seat: 'reviewer', pr: '32' }),
    terminal('t38', main, { seat: 'reviewer', pr: '33' }),
    terminal('t39', cleanOther, { seat: 'reviewer', pr: '32' }),
    terminal('t40', join(edited, 'deleted-sub'), { seat: 'reviewer', pr: '32' }, 'finished'),
    terminal('t41', join(edited, 'deleted-stale-sub'), { seat: 'reviewer', pr: '43' }, 'finished'),
    terminal('t42', autodelAnc, { seat: 'worker-astra-medium', pr: '34' }),
    terminal('t43', autodelExtra, { seat: 'reviewer', pr: '34' }),
    { ...terminal('t44', autodelAnc, { seat: 'reviewer', pr: '34' }), foreground_cwd: root },
    // #4082: every live closeout path checks foreground_cwd and fails closed when outside this repo, removed outside Git, or unreadable.
    { ...terminal('t45', cleanOther, { seat: 'reviewer', pr: '32' }), foreground_cwd: root },
    { ...terminal('t46', kept, { seat: 'reviewer', pr: '22' }), foreground_cwd: null },
    { ...terminal('t47', autodelAnc, { seat: 'reviewer', pr: '34' }), foreground_cwd: null },
    { ...terminal('t48', autodelAnc, { seat: 'reviewer', pr: '34' }), foreground_cwd: join(root, 'gone-outside') },
    // Not bound: another issue and no issue label in the Refs-only worktree, an unresolved cwd and another repository with the referenced issue label, all without a pr label.
    terminal('t24', refsonly, { issue: '77' }), terminal('t27', refsonly, {}), terminal('t25', null, { seat: 'reviewer', issue: '19' }), terminal('t26', elsewhere, { seat: 'reviewer', issue: '19' }), terminal('t22', refsconf, { seat: 'reviewer', issue: '21', pr: '99' })];
  // hc rm of t17 fails until the retry; the stale record t31 of another pull request never removes.
  const rmFails = new Set(['t17', 't31']);
  const closed: string[] = [];
  let childReadUnavailable = false;
  // Closeout keeps the worktree when a live process holds the checkout.
  const holders = [child];
  const closeout = (pr: number) => runBoardCloseout({
    repo_root: main, pr, caller_terminal: 't3',
    processes: () => { if (pr === 24) throw new Error('process probe failed'); return holders.map(cwd => ({ pid: 4242, cwd })); },
    summarizeHooks: () => null,
    host: {
      closeoutTerminals: () => ({ status: 'observed', terminals: terminals.filter(row => !closed.includes(row.address)) }),
      liveChildParents: () => childReadUnavailable
        ? { status: 'unavailable', reason: 'hc_machine_disconnected' }
        : { status: 'observed', parents: new Set(['t39']) },
      closeTerminal: (address) => {
        if (rmFails.has(address)) return { status: 'unavailable', reason: 'hc_failed' };
        closed.push(address); return { status: 'closed' };
      },
    },
    gh_runner: args => ({ status: 0, stdout: JSON.stringify(args[0] === 'pr' ? pullRequests[args[2]!] : args[0] === 'repo' ? { id: 'R_this' } : { id: 1186405141 }) }),
  });
  const pane = (address: string, seat: string, reason: string | null) => ({ address, seat, outcome: reason === null ? 'closed' as const : 'kept' as const, reason });
  const state = (path: string, outcome: 'removed' | 'kept', reason: string | null) => ({ path, outcome, reason, checkout_present: outcome !== 'removed', branch_present: outcome !== 'removed' });

  const removed = await closeout(21);
  // #2675: the stale record t29 of another pull request is removed and reported apart from the panes; the failed removal of
  // t31 is reported too and does not keep the worktree; t30 (cwd exists), t32 (no seat label) and the caller t3, which the host
  // reports finished with a missing cwd, stay out of both lists.
  expect([removed.panes, removed.stale_terminals, removed.worktree]).toEqual([
    [pane('t1', 'worker-astra-medium', null), pane('t2', 'gatekeeper', null), pane('t12', 'reviewer', null)],
    [pane('t29', 'reviewer', null), pane('t31', 'gatekeeper', 'hc_failed')], state(clean, 'removed', null)]);
  expect('stopped_codegraph_servers' in removed).toBe(false);
  expect('codegraph_stop_failures' in removed).toBe(false);
  expect([existsSync(clean), run('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/clean'], main).status, git(origin, 'branch', '--list', 'feat/clean')])
    .toEqual([false, 1, 'feat/clean']);

  const retained = await closeout(22);
  expect([retained.panes, retained.worktree]).toEqual([
    [pane('t4', 'worker-astra-medium', null), pane('t5', 'reviewer', 'unpushed 1 commit(s) on review/unpushed'), pane('t6', 'worker-astra-medium', 'conflicting_binding pr 99'), pane('t7', 'gatekeeper', 'dirty'),
      pane('t10', 'reviewer', 'other_repository'),
      pane('t13', 'reviewer', 'other_repository'), pane('t14', 'worker-astra-medium', 'conflicting_binding pr 99'), pane('t15', 'reviewer', 'cwd_unknown'),
      pane('t46', 'reviewer', 'foreground_cwd_unknown')],
    state(kept, 'kept', 'a pane of the pull request is kept'),
  ]);
  expect(readFileSync(join(kept, '.ai/harness/active-worktree'), 'utf8')).toBe(`${kept}\n`);

  // A missing worktree proof (a dirty worktree) skips only worktree removal (#4043): clean bound t8 closes while dirty-checkout t33 and the dirty worktree stay kept.
  const dirtyWorktree = await closeout(23);
  expect([dirtyWorktree.panes, dirtyWorktree.worktree]).toEqual([
    [pane('t8', 'reviewer', null), pane('t33', 'worker-astra-medium', 'dirty')],
    state(dirty, 'kept', `worktree ${dirty} is dirty or unreadable`),
  ]);
  expect([existsSync(join(dirty, 'draft.txt')), run('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/dirty'], main).status]).toEqual([true, 0]);
  // A missing merge proof still stops before any bound clean pane closes.
  await expect(closeout(33)).rejects.toThrow(`closeout of #33 stopped before any side effect: merge commit ${'f'.repeat(40)} is not in refs/remotes/origin/main`);
  // #4043: merged PR with no linked worktree on feat/nonhead closes clean finished bound seats in another worktree,
  // keeps running, dirty, live-child, and missing-subdir-of-dirty-checkout seats, and reports the missing worktree reason.
  const nonhead = await closeout(32);
  expect([nonhead.panes, nonhead.worktree]).toEqual([
    [
      pane('t34', 'worker-astra-medium', null),
      pane('t35', 'reviewer', null),
      pane('t36', 'gatekeeper', 'seat_not_done (working)'),
      pane('t37', 'reviewer', 'dirty'),
      pane('t39', 'reviewer', 'live_child'),
      pane('t40', 'reviewer', 'dirty'),
      pane('t45', 'reviewer', 'repository_unproven'),
    ],
    { path: null, outcome: 'kept', reason: 'no linked worktree has feat/nonhead', checkout_present: false, branch_present: false },
  ]);
  // An unreadable live-child check fails closed and keeps live closeout candidates.
  childReadUnavailable = true;
  const childUnreadable = await closeout(32);
  expect(childUnreadable.panes.find(entry => entry.address === 't39')).toEqual(pane('t39', 'reviewer', 'child_terminals_unreadable'));
  childReadUnavailable = false;
  // Unbound finished record t41 under a missing subdir of an existing checkout must not be reaped as a stale terminal.
  expect(closed).not.toContain('t41');
  expect(existsSync(cleanOther)).toBe(true);
  // #4043, #4082: deleted origin branch closes clean seat whose HEAD is an ancestor of merged head_oid (t42), keeps commit outside head_oid (t43),
  // and keeps live merged-head-fallback seats whose foreground cwd sits outside this repository (t44), is unreadable (t47), or was removed outside Git (t48).
  const autodel = await closeout(34);
  expect([autodel.panes, autodel.worktree]).toEqual([
    [
      pane('t42', 'worker-astra-medium', null),
      pane('t43', 'reviewer', 'no_origin_branch origin/feat/autodel-extra'),
      pane('t44', 'reviewer', 'repository_unproven'),
      pane('t47', 'reviewer', 'foreground_cwd_unknown'),
      pane('t48', 'reviewer', 'repository_unproven'),
    ],
    { path: null, outcome: 'kept', reason: 'no linked worktree has feat/autodel', checkout_present: false, branch_present: false },
  ]);

  // A step that fails after the panes closed returns those outcomes and the observed worktree state.
  const failed = await closeout(24);
  expect([failed.panes, failed.worktree]).toEqual([[pane('t9', 'reviewer', null)], state(partial, 'kept', 'process probe failed')]);
  // A branch deletion that fails after the checkout removal is a partial outcome with the observed state.
  const half = await closeout(25);
  expect([half.panes, half.worktree]).toEqual([[pane('t11', 'reviewer', null)],
    { path: branchfail, outcome: 'partial', reason: expect.stringContaining('update-ref'), checkout_present: false, branch_present: true }]);
  // A failed hc rm keeps the finished pane and the worktree with the reason; the retry removes both.
  const rmFailed = await closeout(26);
  expect([rmFailed.panes, rmFailed.worktree]).toEqual([[pane('t17', 'reviewer', 'hc_failed')], state(rmfail, 'kept', 'a pane of the pull request is kept')]);
  rmFails.delete('t17');
  const retried = await closeout(26);
  expect([retried.panes, retried.worktree]).toEqual([[pane('t17', 'reviewer', null)], state(rmfail, 'removed', null)]);
  // A live process that keeps holding the checkout blocks worktree removal with process_in_use.
  const surviving = await closeout(27);
  expect([surviving.worktree.outcome, surviving.worktree.reason]).toEqual(['kept', 'process_in_use']);
  expect('stopped_codegraph_servers' in surviving).toBe(false);
  expect('codegraph_stop_failures' in surviving).toBe(false);
  // The seat of the Refs-only PR closes by its branch and the worktree goes with it.
  const refs = await closeout(29);
  expect([refs.panes, refs.worktree]).toEqual([[pane('t20', 'worker-astra-medium', null)], state(refsonly, 'removed', null)]);
  const conflict = await closeout(30);
  expect([conflict.panes, conflict.worktree]).toEqual([[pane('t23', 'worker-astra-medium', null), pane('t22', 'reviewer', 'conflicting_binding pr 99')], state(refsconf, 'kept', 'a pane of the pull request is kept')]);
  // A finished pane whose cwd directory is gone protects no work: closeout removes its record and the worktree goes (#2658).
  rmSync(withdrawnReview, { recursive: true, force: true });
  const lost = await closeout(31);
  expect([lost.panes, lost.worktree]).toEqual([[pane('t28', 'reviewer', null)], state(withdrawn, 'removed', null)]);
  expect(closed).toEqual(['t1', 't2', 't12', 't29', 't4', 't8', 't34', 't35', 't42', 't9', 't11', 't17', 't18', 't20', 't23', 't28']);
});

describe('board required check on an unprotected base', () => {
  const unprotected = { status: 1, stdout: '{"message":"Branch not protected","status":"404"}', stderr: 'gh: Branch not protected (HTTP 404)' };
  const completed = '2026-11-02T21:30:00Z';
  const pass = { name: 'Build', id: 42, app: { id: 15368, slug: 'github-actions' }, status: 'completed', conclusion: 'success',
    completed_at: completed, details_url: 'https://github.com/Ancienttwo/repo-harness/actions/runs/41/job/42' };
  const lint = { ...pass, name: 'Lint', id: 43, app: { id: 23, slug: 'lint' }, details_url: null };
  const skipped = { ...lint, conclusion: 'skipped' };
  const branch = { name: 'main', protected: false, commit: { sha: 'b'.repeat(40) } };
  const dispatches = (firstPlatform: string | null, secondPlatform: string) => [
    { id: 52060603856, created_at: '2026-11-02T21:20:00Z', conclusion: firstPlatform, jobs: [
      { id: 51, name: 'platform', conclusion: firstPlatform, completed_at: firstPlatform === null ? null : '2026-11-02T21:25:00Z' },
      { id: 52, name: 'check', conclusion: 'skipped', completed_at: '2026-11-02T21:20:00Z' },
    ] },
    { id: 52060608704, created_at: '2026-11-02T21:26:00Z', conclusion: 'success', jobs: [
      { id: 53, name: 'platform', conclusion: secondPlatform, completed_at: '2026-11-02T21:27:00Z' },
      { id: 54, name: 'check', conclusion: 'success', completed_at: completed },
    ] },
  ];
  const evidence = (options: {
    runs?: readonly Json[]; protection?: GhAnswer; branch?: Json; rules?: unknown; policy?: GhAnswer; dual?: boolean;
    attempt?: Json; total?: number; statuses?: Json; dispatches?: ReturnType<typeof dispatches>;
  } = {}): BoardCollectInput => {
    const protection = options.protection ?? unprotected;
    let head: string;
    const input = replayInput(mergeReplay({
      dual: options.dual,
      parent: data => { issueNode(data, 1475).labels.nodes = [{ name: 'tier:low' }]; },
      pulls: data => {
        const pr = data.repository.pr1491;
        head = pr.headRefOid;
        pr.comments.nodes = [];
        pr.body = 'Closes #1475';
        pr.files = { totalCount: 1, nodes: [{ path: options.dual ? DUAL_PATH : 'src/effects/terminal/herdr-core.ts', additions: 2, deletions: 1 }] };
        pr.changedFiles = 1;
      },
    }, { protection: () => protection, policy: options.policy ?? POLICY_ON }));
    const provider = recordedReadinessGh(() => false);
    const json = (body: unknown) => ({ status: 0, stdout: JSON.stringify(body) });
    const dispatched = options.dispatches?.flatMap(run => run.jobs.map(job => ({
      ...pass, ...job, status: job.conclusion === null ? 'in_progress' : 'completed', check_suite: { id: run.id },
      details_url: `https://github.com/Ancienttwo/repo-harness/actions/runs/${run.id}/job/${job.id}`,
    })));
    const host: BoardHostPortsV1 = { ...input.host, seatTerminals: () => ({ status: 'observed', terminals: [] }),
      hcVersion: () => ({ status: 'observed', version: HC_MIN_VERSION }) };
    return { ...input, host, readiness: undefined, gh_runner: args => {
      if (args.at(-1) !== 'github.com') return input.gh_runner!(args);
      const path = args[1]!;
      if (path.endsWith('/branches/main/protection')) return protection;
      if (path.endsWith('/branches/main')) return json(options.branch ?? branch);
      if (path.includes('/rules/branches/')) return json(options.rules ?? [[]]);
      if (path.endsWith('/actions/runs/41') && options.attempt) return json({ ...JSON.parse(provider(args).stdout), ...options.attempt });
      for (const { jobs, ...run } of options.dispatches ?? []) {
        if (path.endsWith(`/actions/runs/${run.id}`)) {
          const original = provider(['api', 'repos/Ancienttwo/repo-harness/actions/runs/41']);
          return json({ ...JSON.parse(original.stdout), ...run, workflow_id: 17, event: 'workflow_dispatch',
            status: run.conclusion === null ? 'in_progress' : 'completed' });
        }
        if (path.endsWith(`/actions/runs/${run.id}/attempts/1/jobs?per_page=30&page=1`)) {
          return json({ total_count: jobs.length, jobs: jobs.map(job => ({ ...job, steps: [] })) });
        }
      }
      if (path.includes('/check-runs?')) {
        const runs = (dispatched ?? options.runs ?? [pass, skipped]).map(run => ({ head_sha: head, ...run }));
        return json([{ total_count: options.total ?? runs.length, check_runs: runs }]);
      }
      if (path.includes('/status?')) return json([{ sha: head, total_count: 0, statuses: [], ...options.statuses }]);
      return provider(args);
    } };
  };

  test('board can-merge uses publication checks and their completion time for the Low skip', async () => {
    const input = evidence();
    const pr = (await collectBoard(input)).pull_requests.find(entry => entry.number === 1491)!;
    expect(pr.merge_readiness?.ready).toBe(true);
    expect(pr.required_check).toEqual({ status: 'success', completed_at: completed, contexts: [{ name: 'Build', status: 'success' }] });
    expect(pr.acceptance).toMatchObject({ status: 'accepted', via: 'tier_low', accepted_at: completed });
    expect(await boardMergeModule.readBoardMergeDecision(input, 1491)).toEqual({ pr: 1491, eligible: true });
    expect(await boardMergeModule.readBoardMergeDecision(evidence({ dual: true }), 1491)).toMatchObject({ eligible: false, reason: 'not_accepted' });
    expect(await boardMergeModule.readBoardMergeDecision(evidence({ policy: POLICY_OFF }), 1491)).toMatchObject({ eligible: false, reason: 'acceptance_merge_off' });
  });

  test.each(['skipped', 'neutral'])('same-workflow dispatches keep real passes beside a %s sibling', async sibling => {
    const board = await collectBoard(evidence({ dispatches: dispatches('success', sibling) }));
    const pr = board.pull_requests.find(entry => entry.number === 1491)!;
    expect({ check: pr.required_check, blockers: pr.merge_readiness?.blockers, failures: pr.merge_readiness?.check_failures }).toEqual({
      check: { status: 'success', completed_at: completed, contexts: [{ name: 'platform', status: 'success' }, { name: 'check', status: 'success' }] },
      blockers: [], failures: [],
    });
    expect(pr.merge_readiness?.ready).toBe(true);
    expect(pr.acceptance).toMatchObject({ status: 'accepted', via: 'tier_low', accepted_at: completed });
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)?.eligible).toBe(true);
  });

  test.each([
    ['failure', 'success', 'failure', 'checks_failed'],
    ['cancelled', 'success', 'failure', 'checks_failed'],
    [null, 'skipped', 'pending', 'checks_pending'],
  ] as const)('same-workflow dispatches preserve platform %s beside %s', async (first, second, status, blocker) => {
    const board = await collectBoard(evidence({ dispatches: dispatches(first, second) }));
    const pr = board.pull_requests.find(entry => entry.number === 1491)!;
    expect(pr.merge_readiness).toMatchObject({ ready: false, blockers: [{ code: blocker }] });
    expect(pr.required_check).toMatchObject({ status, contexts: [{ name: 'platform', status }, { name: 'check', status: 'success' }] });
    expect(pr.acceptance.status).toBe('not_accepted');
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)?.eligible).toBe(false);
  });

  const requiredBuild = { type: 'required_status_checks', parameters: {
    required_status_checks: [{ context: pass.name, integration_id: pass.app.id }],
  } };
  test.each([
    ['a required PR review', [[{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }]], [pass]],
    ['a required Build and failed Lint', [[], [requiredBuild]], [pass, { ...lint, conclusion: 'failure' }]],
    ['a required Build alone', [[requiredBuild]], [pass]],
  ] as const)('an unprotected response cannot grant the Low skip with %s', async (_label, rules, runs) => {
    const board = await collectBoard(evidence({ rules, runs }));
    const pr = board.pull_requests.find(entry => entry.number === 1491)!;
    expect({
      ready: pr.merge_readiness?.ready,
      check: pr.required_check.status,
      acceptance: pr.acceptance.status,
      eligible: boardMergeDecisions(board).find(entry => entry.pr === 1491)?.eligible,
    }).toEqual({ ready: false, check: 'unavailable', acceptance: 'not_accepted', eligible: false });
    expect(pr.merge_readiness?.blockers.map(blocker => blocker.code)).toEqual(['provider_data_incomplete']);
  });

  test.each([
    ['empty', { runs: [] }],
    ['skipped only', { runs: [skipped] }],
    ['failed sibling', { runs: [pass, { ...lint, name: pass.name, conclusion: 'failure' }] }],
    ['pending', { runs: [pass, { ...lint, status: 'in_progress', conclusion: null, completed_at: null }] }],
    ['cancelled', { runs: [pass, { ...lint, conclusion: 'cancelled' }] }],
    ['stale head', { runs: [{ ...pass, head_sha: 'a'.repeat(40) }] }],
    ['stale commit statuses', { statuses: { sha: 'a'.repeat(40) } }],
    ['superseded Actions attempt', { attempt: { run_attempt: 2, status: 'in_progress', conclusion: null } }],
    ['partial check page', { total: 3 }],
    ['ambiguous check identity', { runs: [pass, { ...lint, id: pass.id }] }],
    ['missing completion', { runs: [{ ...pass, completed_at: null }] }],
    ['generic 404', { protection: POLICY_ABSENT }],
    ['inaccessible branch', { protection: { status: 1, stdout: '{"message":"Forbidden","status":"403"}' } }],
    ['partial branch', { branch: { name: 'main', commit: branch.commit } }],
    ['different branch', { branch: { ...branch, name: 'other' } }],
    ['protected branch', { branch: { ...branch, protected: true } }],
    ['partial rules', { rules: [[{}]] }],
    ['missing rules page', { rules: [] }],
    ['required workflow', { rules: [[{ type: 'workflows' }]] }],
    ['wrong ruleset app', { rules: [[], [{ type: 'required_status_checks', parameters: {
      required_status_checks: [{ context: pass.name, integration_id: 99 }],
    } }]] }],
  ] as const)('board and publication withhold green for %s', async (_label, options) => {
    const board = await collectBoard(evidence(options));
    const pr = board.pull_requests.find(entry => entry.number === 1491)!;
    expect(pr.merge_readiness?.ready).toBe(false);
    expect(pr.required_check.status).not.toBe('success');
    expect(pr.acceptance.status).toBe('not_accepted');
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)?.eligible).toBe(false);
  });
});

