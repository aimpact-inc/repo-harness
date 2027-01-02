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
  FIXTURES,
  FOREIGN_REPOSITORY,
  HC,
  POLICY_ABSENT,
  POLICY_OFF,
  REPLAY_NOW,
  comment,
  crossRepositoryInput,
  crossRepositoryParent,
  fixture,
  issueNode,
  qualifyParentRefs,
  replay,
  replayInput,
  roots,
  subIssuePages,
  type GhAnswer,
  type Json,
  type Replay,
} from './helpers/board-replay-fixture';

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test.each([
  ['inline code', '`Refs #19`', []],
  ['multiple backticks', '``Refs #19 `example` ``', []],
  ['multiline code span', '`Refs\n#19`', []],
  ['inline code cannot join a ref', 'Refs `example` #19', []],
  ['inline code before a colon', 'Refs`example`: #19', []],
  ['inline code after a colon', 'Refs:`example`#19', []],
  ['multiple-backtick span cannot join a ref', 'Refs ``example `code` `` #19', []],
  ['issue example inside an inline code gap', 'Refs `#5` #19', []],
  ['inline comment cannot join a ref', 'Refs <!-- example --> #19', []],
  ['short inline comment cannot join a ref', 'Refs <!-- x --> #19', []],
  ['image cannot join a ref', 'Refs ![a](x.png) #19', []],
  ['reference image cannot join a ref', 'Refs ![a][pic] #19\n\n[pic]: x.png', []],
  ['image alt text is excluded', '![Refs #5](x.png) Refs #19', [19]],
  ['backtick fence', '```text\nRefs #19\n```', []],
  ['tilde fence', '~~~\nRefs #19\n~~~', []],
  ['longer fence', '````\n```\nRefs #19\n````', []],
  ['mismatched fence marker', '```\n~~~\nRefs #19\n```', []],
  ['unclosed CRLF backtick fence', '```\r\nRefs #19', []],
  ['unclosed tilde fence', '~~~\nRefs #19', []],
  ['indented fence', '   ```\n   Refs #19\n   ```\n\nRefs #7', [7]],
  ['quote', '> Refs #19', []],
  ['indented quote', '  > Refs #19', []],
  ['nested quote', '>> Refs #19', []],
  ['quoted fence', '> ```\n> Refs #19\n> ```\n\nRefs #7', [7]],
  ['nested quoted fence', '> > ~~~\n> > Refs #19\n> > ~~~\n\nRefs #7', [7]],
  ['plain ref', 'Refs #19', [19]],
  ['colon ref', 'Refs: #19', [19]],
  ['escaped backticks', '\\`Refs #19\\`', [19]],
  ['unmatched backtick', '`Refs #19', [19]],
  ['sorted unique refs', 'Refs #19\nRefs #7\nref: #19', [7, 19]],
  ['heading boundary', '`intro\n# Refs #21\n`', [21]],
  ['list boundary', '`intro\n- Refs #22\n`', [22]],
  ['thematic break', '`intro\n\n---\nRefs #23\n\n`', [23]],
  ['indented code boundary', '`intro\n\n    code\n\nRefs #24\n\n`', [24]],
  ['multiple-backtick paragraph boundary', '``intro\n\nRefs #25\n\n``', [25]],
  ['closed list backtick fence', '- ```\n  Refs #19\n  ```\n\nRefs #7', [7]],
  ['closed list tilde fence', '- ~~~\n  Refs #19\n  ~~~\n\nRefs #7', [7]],
  ['outdented backtick starts a root fence', '- ```\n  Refs #19\n ```\n\nRefs #7', []],
  ['outdented tilde starts a root fence', '- ~~~\n  Refs #19\n ~~~\n\nRefs #7', []],
  ['unclosed list backtick fence', '- ```\n  Refs #19\n\nRefs #7', [7]],
  ['unclosed list tilde fence', '- ~~~\n  Refs #19\n\nRefs #7', [7]],
  ['paragraph boundary before later inline code', 'The ` key breaks X.\n\nRefs #19\n\nRun `bun test`.', [19]],
  ['list item boundary before later code', '- the ` key\n- Refs #19\n- run `x`', [19]],
  ['heading boundary before later code', 'Use ` here\n## Links\nRefs #19\nsee `y`', [19]],
  ['text after a closed list example', '- ```text\n  example\n  ```\n\nRefs #19', [19]],
  ['indented code', '    Refs #19', []],
  ['indented code with fence', '    ```\n    Refs #19', []],
  ['HTML comment', '<!-- Refs #19 -->', []],
  ['list quote', '- > Refs #19', []],
  ['lazy quote continuation', '> example\nRefs #19', []],
  ['block HTML', '<div>\nRefs #19\n</div>\n\nRefs #7', [7, 19]],
  ['inline HTML attributes', '<span title="Refs #19"></span> Refs #7', [7, 19]],
  ['image followed by a visible ref', 'Screenshot:\n\n<img width="300" alt="ui" src="https://x/y.png">\nRefs #19', [19]],
  ['details containing a visible ref', '<details><summary>Why</summary>\nRefs #19\n</details>', [19]],
  ['HTML break followed by a visible ref', 'Intro\n\n<br>\nRefs #19', [19]],
  ['HTML comment followed by visible text', '<!-- Refs #5 --> Refs #19', [19]],
  ['HTML comment followed by a different ref', '<!-- Refs #19 --> Refs #7', [7]],
  ['adjacent comments followed by visible text', '<!-- Refs #19 --><!-- Refs #21 -->\n\nRefs #7', [7]],
  ['adjacent comments hide their refs', '<!-- a --><!-- Refs #5 -->', []],
  ['comment inside an HTML block', '<div>\n<!-- Refs #5 -->\n</div>', []],
  ['comment and visible text inside an HTML block', '<div>\n<!-- Refs #19 -->\nRefs #7\n</div>', [7]],
  ['comment after an image tag', '<img src="x.png">\n<!-- Refs #19 -->\nRefs #7', [7]],
  ['unclosed HTML comment', '<!-- Refs #19', []],
  ['unclosed multiline HTML comment', '<!--\nRefs #19', []],
  ['multiline comment inside an HTML block', '<div>\n<!--\nRefs #5\n-->\nRefs #19\n</div>', [19]],
  ['comment cannot join a ref inside HTML', '<div>\nRefs <!-- x --> #19\n</div>', []],
  ['hard break', 'Refs  \n#19', [19]],
  ['hard break after a colon', 'Refs:  \n#19', [19]],
  ['CRLF hard break', 'Refs  \r\n#19', [19]],
  ['CRLF hard break after a colon', 'Refs:  \r\n#19', [19]],
  ['emphasis and link children', '**Refs:** [#19](https://example.com)', [19]],
  ['link text', '[Refs #19](https://example.test)', [19]],
  ['link destination is excluded', '[link](https://example.test/Refs#19)', []],
  ['autolink text', '<https://example.test/Refs#19>', [19]],
  ['HTML entities in text', 'Ref&#115;&nbsp;&#35;19', [19]],
  ['entity-escaped comment is visible text', '&lt;!-- Refs #19 --&gt;', [19]],
  ['HTML entity after an inline tag', '<span title="ui"></span>Refs &#35;19', [19]],
  ['separate text nodes cannot join a ref', 'Refs\n\n#19', []],
] as const)('parseRefs: %s', (_kind, body, expected) => {
  expect(parseRefs(body)).toEqual([...expected]);
});

test('board selection and projection use the same refs outside code and quotes', async () => {
  for (const example of ['`Refs #1476`', '```\nRefs #1476\n```', '> Refs #1476']) {
    const board = (body: string) => replay({ pulls: (data) => { data.repository.pr1491.body = body; } });
    expect((await board(example)).pull_requests.some(pr => pr.number === 1491)).toBe(false);
    expect((await board(`${example}\n\nRefs: #1475`)).pull_requests.find(pr => pr.number === 1491)!.refs).toEqual([1475]);
  }
});
/** Drops the `.github/` paths of a recorded pull request, so its tier comes from its labels, not from the change hazard list. */
function withoutHazards(pr: Json): void {
  pr.files.nodes = pr.files.nodes.filter((node: Json) => !node.path.startsWith('.github/'));
  pr.files.totalCount = pr.files.nodes.length;
}

/**
 * Keeps the first three recorded files of #1494 (20 changed lines, no hazard path) and drops its recorded FAIL records of an older
 * head, so its Low label holds for a fix within the Low bound: a blocking review keeps the review rule.
 */
function asSmallFix(pr: Json): void {
  pr.files.nodes = pr.files.nodes.slice(0, 3);
  pr.files.totalCount = 3;
  pr.comments.nodes = [];
}

test('Low acceptance uses the effective tier of every linked issue: a Low closing issue with a High or unobserved ref is not accepted by tier', async () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const via = async (refs: string) => (await replay({
    parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' }); issueNode(data, 1476).labels.nodes.push({ name: 'tier:high' }); },
    pulls: (data) => {
      const { pr1494 } = data.repository;
      asSmallFix(pr1494);
      pr1494.body += refs;
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(green);
    },
  })).pull_requests.find(pr => pr.number === 1494)!.acceptance.status;
  expect([await via(''), await via('\nRefs #1476\n'), await via('\nRefs #1460\n')]).toEqual(['accepted', 'not_accepted', 'not_accepted']);
});

test('Low tier covers ordinary changes of any size even without tier: labels; High, ADR, High-list, owner-park, blockingReview, and off-board refs hold higher tiers', async () => {
  // #1494 closes only #1479.
  const tier = async (files: Json[], head = 'feat/1479-notify-relay', label: string | null = 'tier:low', extra: { renamed?: Record<string, string>; comments?: Json[] } = {}) => (await replay({
    owners: (results) => { results.push(...[...files.map(file => file.path), ...Object.values(extra.renamed ?? {})].map(path => ({ path, matched: false, ambiguous: false, owningCapabilityId: null }))); },
    parent: (data) => { if (label !== null) issueNode(data, 1479).labels.nodes.push({ name: label }); },
    pulls: (data) => {
      Object.assign(data.repository.pr1494, { headRefName: head, files: { totalCount: files.length, nodes: files } });
      // The fixture has unresolved FAIL records of an older head; a review history keeps the review rule, so the cases start without one.
      data.repository.pr1494.comments.nodes = extra.comments ?? [];
    },
    renamed: path => extra.renamed?.[path],
  })).pull_requests.find(pr => pr.number === 1494)!.tier;
  const file = (path: string, additions: number, deletions: number) => ({ path, additions, deletions });
  const fix = [file('src/a.ts', 30, 10), file('tests/a.test.ts', 300, 0)];
  expect([
    await tier(fix, undefined, 'tier:medium'),
    await tier(fix, undefined, null),
    await tier(fix, undefined, 'tier:high'),
    await tier([file('src/a.ts', 100, 20)], undefined, 'tier:medium'),
    await tier([file('src/a.ts', 600, 250)], undefined, null),
  ]).toEqual(['low', 'low', 'high', 'low', 'low']);
  expect([
    await tier([file('src/a.ts', 30, 20)]),
    await tier([file('src/a.ts', 30, 21)]),
    await tier([{ path: 'src/a.ts', additions: 1 }]),
    await tier([file('docs/a.md', 300, 0)]),
    await tier([file('README.md', 300, 0)]),
    await tier([file('docs/architecture/archimap.html', 300, 0)]),
    await tier([file('tests/a.test.ts', 300, 0)]),
    await tier([file('src/a.ts', 300, 0)], 'archctx/projection'),
  ]).toEqual(['low', 'low', 'low', 'low', 'low', 'low', 'low', 'low']);
  // Ordinary renames stay Low, while a rename from an owner-park / High-list path holds Medium (or High for I1/I2).
  expect([
    await tier([file('tests/moved.ts', 0, 0)], undefined, 'tier:medium', { renamed: { 'tests/moved.ts': 'src/moved.ts' } }),
    await tier([file('src/helper.ts', 0, 0)], undefined, 'tier:medium', { renamed: { 'src/helper.ts': 'tests/helper.ts' } }),
    await tier([file('scripts/owner-steps.sh', 1, 0)], undefined, 'tier:medium', { renamed: { 'scripts/owner-steps.sh': 'scripts/release-owner-steps.sh' } }),
    await tier([file('src/renamed.ts', 1, 0)], undefined, null, { renamed: { 'src/renamed.ts': 'src/cli/installer/uninstall.ts' } }),
  ]).toEqual(['low', 'low', 'medium', 'high']);
  // Product spec (docs/spec.md) and architecture decisions (docs/adr/) hold a Medium floor even when small or unlabeled; tier:high still raises it, and a rename source holds the floor.
  expect([
    await tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, 'tier:low'),
    await tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, null),
    await tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, 'tier:high'),
    await tier([file('docs/notes.md', 5, 0)], undefined, 'tier:low', { renamed: { 'docs/notes.md': 'docs/adr/ADR-0008-contract.md' } }),
    await tier([file('docs/spec.md', 12, 4)], undefined, 'tier:low'),
    await tier([file('docs/spec.md', 12, 4)], undefined, null),
    await tier([file('docs/spec.md', 12, 4)], undefined, 'tier:high'),
    await tier([file('docs/notes.md', 5, 0)], undefined, 'tier:low', { renamed: { 'docs/notes.md': 'docs/spec.md' } }),
  ]).toEqual(['medium', 'medium', 'high', 'medium', 'medium', 'medium', 'high', 'medium']);
  // A blocking review keeps the review rule: an unresolved FAIL holds Medium even when labeled tier:low or unlabeled.
  const failReceipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: 'e'.repeat(40), risk_tier: 'medium',
    reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' }, verdict: 'FAIL', model_relation: 'different-family', summary: 'Failed.',
    findings: [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix it.' }],
  };
  const failed = [
    comment(renderAcceptanceRecord(failReceipt), '2026-11-02T20:01:00Z'),
  ];
  expect([
    await tier(fix, undefined, 'tier:medium', { comments: failed }),
    await tier(fix, undefined, 'tier:low', { comments: failed }),
    await tier(fix, undefined, null, { comments: failed }),
  ]).toEqual(['medium', 'medium', 'medium']);
});

test('High acceptance: PASS rows of the head from two distinct claims and seats', async () => {
  const claim = (model: string, branch: string) => comment(`repo-harness issue claim\nStatus: active\nRole: writer\nBranch: ${branch}\nRuntime: pi${model === '' ? '' : `\nModel: ${model}`}`, '2026-11-02T10:00:00Z');
  // The claim and the record are the `review publish` wire format. Claim n is an `acceptance claim` comment whose id comes from its time.
  const defaultFailFindings: ReviewPublishReceipt['findings'] = [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run a.', evidence: 'Broken a.', fix: 'Fix a.' }];
  const receipt = (harness: 'claude' | 'codex' | 'pi', subject_sha: string, model_relation: ModelRelation = 'different-family', verdict: 'PASS' | 'FAIL' = 'PASS', round = 1, model: string = MODELS[harness]): ReviewPublishReceipt => ({
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round, subject_sha, risk_tier: 'high', reviewer: { harness, actual_model: model }, verdict, model_relation, summary: 'Reviewed.', findings: verdict === 'FAIL' ? defaultFailFindings : [],
  });
  const MODELS = { claude: 'claude-opus-5-5', codex: 'gpt-6.1-terra', pi: 'magpie/codex/gpt-6.1-sol' } as const;
  const claimAt = (n: number) => `2026-11-02T21:0${n}:00Z`;
  const claimUrl = (n: number, path = 'pull/1491') => `https://github.com/Ancienttwo/repo-harness/${path}#issuecomment-${Date.parse(claimAt(n))}`;
  const parent = (data: Json) => {
    for (const [number, runtime, branch] of [[1475, 'claude-sonnet-5-5', 'feat/1475-hc-transport'], [1479, 'claude-sonnet-5-5', 'feat/1479-notify-relay'], [1476, 'gpt-5.5', 'feat/1476-sessions-herdr-core']] as const) {
      const node = issueNode(data, number);
      node.labels.nodes.push({ name: 'tier:high' });
      node.comments.nodes.push(claim(runtime, branch));
    }
  };
  // An I1 path makes #1491 a dual head: two reviews of its head, one different-family (#3885).
  const dualPath = (pr: Json) => { pr.files.nodes.push({ path: 'src/effects/evidence/secret-env.ts', additions: 1, deletions: 0 }); pr.files.totalCount += 1; };
  const owners = (results: Json[]) => { results.push({ path: 'src/effects/evidence/secret-env.ts', matched: false, ambiguous: false, owningCapabilityId: null }); };
  const board = await replay({
    owners,
    parent,
    pulls: (data) => {
      const { pr1491, pr1494, pr1499 } = data.repository;
      dualPath(pr1491);
      withoutHazards(pr1494);
      pr1494.body += '\nCloses #1460\n';
      for (const [pr, harness] of [[pr1494, 'pi'], [pr1499, 'claude']] as const) {
        const seat = harness === 'claude' ? 'reviewer' : 'gatekeeper';
        pr.comments.nodes.push(comment(renderAcceptanceRecord(receipt(harness, pr.headRefOid), undefined, seat), '2026-11-02T22:00:00Z'));
      }
    },
  });
  // One different-family PASS accepts a head off I1/I2 paths: #1494 (unknown tier) and #1499 (a `.github/**` change, High tier) take the Medium rule.
  expect(board.pull_requests.map(pr => [pr.number, pr.tier, pr.dual_review, pr.second_review, pr.acceptance.status])).toEqual([
    [1491, 'high', true, 'pending', 'not_accepted'], [1494, null, false, 'not_required', 'accepted'], [1499, 'high', false, 'not_required', 'accepted'],
  ]);
  // The gatekeeper verdict reads the rows of the head that are not the reviewer's: #1491 and #1494 each hold a Pi Codex PASS row, and #1499 holds only its Claude reviewer row.
  expect(board.pull_requests.map(pr => [pr.number, pr.gatekeeper_review])).toEqual([[1491, 'pass'], [1494, 'pass'], [1499, 'none']]);
  // A row: reviewer, optional URL override, relation (null drops the line), verdict, subject (default head), round, model, seat, and optional mutator.
  type Row = readonly [harness: 'claude' | 'codex' | 'pi', urlOverride?: string, relation?: ModelRelation | null, verdict?: 'PASS' | 'FAIL', sha?: string, round?: number, model?: string, seat?: 'gatekeeper' | 'reviewer', mutate?: (body: string) => string];
  const OLD = 'e'.repeat(40);
  const noTier = (body: string) => body.replace(/^Tier: .*\n/mu, '');
  const noFindings = (body: string) => body.replace(/\nFindings:\n[\s\S]*$/u, '\n');
  const twoRows = (body: string) => body.replace(/(\| 1 \|[^\n]+\|)/u, '$1\n$1');
  const head = (rows: readonly Row[], tier = 'tier:high', compareFiles: readonly Json[] = [{ filename: 'src/a.ts', status: 'modified' }]) => replay({
    owners,
    parent: (data) => { parent(data); const labels = issueNode(data, 1475).labels.nodes; labels[labels.length - 1] = { name: tier }; },
    compare: () => ({ status: 0, stdout: JSON.stringify({ status: 'ahead', behind_by: 0, files: compareFiles }) }),
    pulls: (data) => {
      const { pr1491 } = data.repository;
      if (tier === 'tier:high') dualPath(pr1491);
      pr1491.comments.nodes.push(...rows.map(([harness, urlOverride, relation = 'different-family', verdict = 'PASS', sha = pr1491.headRefOid, round = 1, model, seat = harness === 'claude' ? 'reviewer' : 'gatekeeper', mutate], at) => {
        const raw = renderAcceptanceRecord(receipt(harness, sha, relation ?? 'unknown', verdict, round, model), undefined, seat);
        const body = mutate ? mutate(raw) : relation === null ? raw.replace(/^Model relation: .*\n/mu, '') : raw;
        return { ...comment(body, `2026-11-02T22:0${at}:00Z`), ...(urlOverride === undefined ? {} : { url: urlOverride }) };
      }));
    },
  });
  const gatekeeper: Row = ['pi', claimUrl(1)];
  const cases: readonly (readonly [readonly Row[], string, string])[] = [
    [[gatekeeper, ['claude', claimUrl(2), 'same-family']], 'accepted', 'recorded'],
    [[gatekeeper, ['codex', claimUrl(2)]], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', claimUrl(2), 'same-family', 'PASS', undefined, 1, undefined, 'reviewer']], 'accepted', 'recorded'],
    // A High head at round 4 accepts under the round-5 cap; past round 5 never accepts.
    [[['pi', claimUrl(7), 'different-family', 'PASS', undefined, 4], ['claude', claimUrl(8), 'same-family', 'PASS', undefined, 4]], 'accepted', 'recorded'],
    [[['pi', claimUrl(9), 'different-family', 'PASS', undefined, 6], ['claude', claimUrl(10), 'same-family', 'PASS', undefined, 6]], 'not_accepted', 'recorded'],
    // The Claude writer's gatekeeper alone waits for the Claude reviewer.
    [[gatekeeper], 'not_accepted', 'pending'],
    // One record comment ID reached via its pull and its issues URL is one review, even across roles.
    [[gatekeeper, ['codex', claimUrl(1, 'issues/1491')]], 'not_accepted', 'pending'],
    [[gatekeeper, ['claude', claimUrl(1, 'issues/1491')]], 'not_accepted', 'recorded'],
    // Missing Tier:, missing Findings:, non-comment URL, or multi-row table yields an unclaimed row.
    [[gatekeeper, ['codex', undefined, 'different-family', 'PASS', undefined, 1, undefined, undefined, noTier]], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', undefined, 'different-family', 'PASS', undefined, 1, undefined, undefined, noFindings]], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', 'see above']], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', undefined, 'different-family', 'PASS', undefined, 1, undefined, undefined, twoRows]], 'not_accepted', 'pending'],
    // No row recorded different-family: `unknown` (an unknown writer family) or no relation line.
    [[['pi', claimUrl(1), 'unknown'], ['claude', claimUrl(2), 'same-family']], 'accepted', 'recorded'],
    [[['pi', claimUrl(1), null], ['codex', claimUrl(2), null]], 'not_accepted', 'pending'],
    // A FAIL row of the head withholds the rule from both projections.
    [[gatekeeper, ['codex', claimUrl(2)], ['codex', claimUrl(3), 'same-family', 'FAIL']], 'not_accepted', 'pending'],
    // Rows of an earlier head do not count for the head.
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['codex', claimUrl(6), 'different-family', 'PASS', OLD]], 'not_accepted', 'pending'],
    // A fix round (#3187): the gatekeeper PASS of the earlier head carries past the newer reviewer FAIL, so only the reviewer reviews the fix head.
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD]], 'not_accepted', 'pending'],
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]], 'accepted', 'recorded'],
  ];
  const projected = await Promise.all(cases.map(([rows]) => head(rows)));
  const pr1491 = (projection: BoardV1) => projection.pull_requests.find(pr => pr.number === 1491)!;
  expect(projected.map(pr1491).map(pr => [pr.acceptance.status, pr.second_review] as string[])).toEqual(cases.map(([, status, claude]) => [status, claude]));
  expect(pr1491(projected[projected.length - 1]!).carried_fix_confined).toBe(true);
  // A fix delta outside the finding files carries (#3884); a fix delta on an I1/I2 path does not.
  expect(pr1491(await head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]],
    'tier:high',
    [{ filename: 'src/a.ts', status: 'modified' }, { filename: 'src/other.ts', status: 'modified' }],
  ))).toMatchObject({ acceptance: { status: 'accepted' }, carried_fix_confined: true });
  const unconfinedCompare = [{ filename: 'src/a.ts', status: 'modified' }, { filename: 'src/effects/evidence/secret-env.ts', status: 'modified' }];
  const unconfinedPending = pr1491(await head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD]],
    'tier:high',
    unconfinedCompare,
  ));
  expect([unconfinedPending.acceptance.status, unconfinedPending.second_review, unconfinedPending.carried_fix_confined]).toEqual(['not_accepted', 'pending', false]);
  const unconfinedWithR2Pass = pr1491(await head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]],
    'tier:high',
    unconfinedCompare,
  ));
  expect([unconfinedWithR2Pass.acceptance.status, unconfinedWithR2Pass.carried_fix_confined]).toEqual(['not_accepted', false]);
  // Explicit Seat: header attributes a non-Anthropic reviewer without reading local seats config.
  const reviewed = await head([gatekeeper, ['pi', claimUrl(2), 'different-family', 'PASS', undefined, 1, 'magpie/cursor/deepseek-v41-flash-1017', 'reviewer']]);
  expect([pr1491(reviewed).acceptance.status, pr1491(reviewed).second_review]).toEqual(['accepted', 'recorded']);
  const waiting = await head([gatekeeper]);
  expect(pr1491(waiting).second_review).toBe('pending');
  // Medium needs one claimed PASS row; the model relation is provenance, but an unclaimed one still does not accept.
  expect(await Promise.all(([[gatekeeper], [['claude', claimUrl(1), 'same-family']], [['pi', undefined, 'different-family', 'PASS', undefined, 1, undefined, undefined, noTier]]] as const).map(async rows => pr1491(await head(rows, 'tier:medium')).acceptance.status))).toEqual(['accepted', 'accepted', 'not_accepted']);
  // The writer claim bound to the head branch gives the family that the Medium review seat differs from; #1494 links an issue outside the board.
  expect(board.pull_requests.map(pr => pr.writer_family)).toEqual(['anthropic', null, 'openai']);
  // A claim without a Model line names no family (Runtime is not read), a Pi writer takes the family of its model, and linked issues whose claims of the branch disagree give none; agreeing issues keep it.
  const projectWriter = async (edit: (data: Json) => void, pulls?: (data: Json) => void) => pr1491(await replay({ parent: (data) => { parent(data); edit(data); }, pulls }));
  const family = async (edit: (data: Json) => void, pulls?: (data: Json) => void) => (await projectWriter(edit, pulls)).writer_family;
  const refs1479 = (data: Json) => { data.repository.pr1491.body += '\nRefs #1479\n'; };
  const second = (model: string) => (data: Json) => { issueNode(data, 1479).comments.nodes.push(claim(model, 'feat/1475-hc-transport')); };
  expect(await projectWriter(second('claude-opus-5-5'), refs1479)).toMatchObject({
    writer_models: ['claude-sonnet-5-5', 'claude-opus-5-5'], writer_family: 'anthropic',
  });
  expect(await Promise.all(['gpt-6.1-terra', 'magpie/codex/gpt-6.1-terra'].map(model => family(second(model), data => {
    data.repository.pr1491.body = 'Closes #1479';
  })))).toEqual(['openai', 'openai']);
  expect([
    await family((data) => { const node = issueNode(data, 1475).comments.nodes.find((entry: Json) => entry.body.includes('Model: claude')); node.body = node.body.replace(/\nModel: .*/u, ''); }),
    await family((data) => { const node = issueNode(data, 1475).comments.nodes.find((entry: Json) => entry.body.includes('Model: claude')); node.body = node.body.replace(/Model: .*/u, 'Model: magpie/deepseek-v4'); }),
    await family(second('gpt-5.5'), refs1479),
    await family(second('claude-opus-5-5'), refs1479),
    // A bundled issue without its own claim of the branch is ignored; with no claim of the branch at all there is no family.
    await family(() => {}, refs1479),
    await family((data) => { const nodes = issueNode(data, 1475).comments.nodes; nodes.splice(0, nodes.length, ...nodes.filter((entry: Json) => !entry.body.startsWith('repo-harness issue claim'))); }),
  ]).toEqual([null, 'deepseek', null, 'anthropic', 'anthropic', null]);
});

test('replay: the recorded #1474 reads project to a board', async () => {
  const board = await replay();
  expect(decodeBoard(JSON.parse(JSON.stringify(board)))).toEqual(board);
  expect(board.items.map(item => [item.number, item.pull_requests])).toEqual([
    [1475, [1491]], [1476, [1499]], [1477, []], [1478, []], [1479, [1494]], [1480, []], [1481, []], [1482, []], [1483, []],
  ]);
  // #1462 and #1492 cross-reference sub-issues but close #1460 and #1490: a mention is not a link.
  expect(board.pull_requests.map(pr => [pr.number, pr.base_ref, pr.required_check.status])).toEqual([
    [1491, 'main', 'success'], [1494, 'feat/1475-hc-transport', 'missing'], [1499, 'feat/1475-hc-transport', 'missing'],
  ]);
  // The round-6 row names a gatekeeper, not a Claude reviewer, and #1491 has no Claude writer claim, so the head waits for the Claude review.
  expect(board.pull_requests[0]!.acceptance).toMatchObject({ status: 'not_accepted' });
  // A hand-written subject line is not the table row that `review publish` writes: the record is unparsed, and no verdict is guessed.
  const subjectLine = await replay({ pulls: data => data.repository.pr1491.comments.nodes.push(comment(`repo-harness acceptance record\nSubject: ${data.repository.pr1491.headRefOid}. Round 7 (gatekeeper, fresh Claude context, read-only): PASS.\n`, '2026-11-02T22:00:00Z')) });
  expect(subjectLine.pull_requests[0]!.acceptance).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
  expect(board.plan).toMatchObject({ status: 'unavailable', reason: 'plan block invalid: the plan comment has 0 fenced json blocks, expected 1' });
  expect(board.daily_run).toMatchObject({ status: 'observed', conclusion: 'failure', open_repair_issues: [] });
  expect(board.tooling).toEqual({ hc: { status: 'observed', version: HC_MIN_VERSION, min_version: HC_MIN_VERSION }, herdr_app: { status: 'not_pinned' } });
  expect(board.execution.status === 'observed' && board.execution.terminals.map(terminal => terminal.seat_status === 'observed'
    ? [terminal.address, terminal.seat, terminal.issue, terminal.status, terminal.agent] : [terminal.address, terminal.reason, terminal.agent])).toEqual([
    ['t1', 'worker-astra-medium', 1476, 'blocked', 'codex'], ['t2', 'worker-astra-medium', 1475, 'done', 'claude-code'],
    ['t3', 'orchestrator', null, 'idle', null], ['t4', 'seat_label_missing', 'sleep'],
  ]);
  // One hc core holds seats of two repositories with parent #1474; each board reads only its own repository id.
  const foreign = await replay({ parent: (data) => { data.repository.databaseId = 987654321; } });
  expect(foreign.execution.status === 'observed' && foreign.execution.terminals.map(terminal => terminal.address)).toEqual(['t5']);
  // No terminal carries both labels: the seats are not labelled, which is not "no stuck seats".
  expect((await replay({ parent: (data) => { data.repository.databaseId = 1; } })).execution).toEqual({ status: 'unavailable', reason: 'no_seat_terminals' });


});

test('Desktop board facts show actual merge holds, incomplete observations, and current PR readiness', async () => {
  const recorded = await replay();
  const item = recorded.items.find(entry => entry.number === 1475)!;
  const ready: BoardV1 = {
    ...recorded, plan: { status: 'absent', truncated: false }, merge_hold: { status: 'none' },
    items: recorded.items.map(entry => ({ ...entry, merge_hold: { status: 'none' } })),
    pull_requests: recorded.pull_requests.map(pr => pr.number === 1491 ? {
      ...pr, is_draft: false, merge_hold: { status: 'none' }, merge_readiness: { ...pr.merge_readiness!, ready: true },
    } : pr),
  };
  const selected = ready.items.find(entry => entry.number === item.number)!;
  expect(itemHoldState(ready, selected)).toBe('none');
  expect(itemStage(ready, selected)).toBe('ready');
  const hold = { status: 'held', holds: [{ comment_url: 'https://github.com/hold', issues: null }] } as const;
  expect(itemHoldState({ ...ready, merge_hold: hold }, selected)).toBe('held');
  expect(itemStage({ ...ready, merge_hold: hold }, selected)).toBe('verifying');
  const scoped = { status: 'held', holds: [{ comment_url: 'https://github.com/hold', issues: [{ repository: ready.repository, number: 1476 }] }] } as const;
  expect(itemHoldState({ ...ready, merge_hold: scoped }, selected)).toBe('none');
  expect(itemHoldState({ ...ready, merge_hold: { status: 'unknown', reason: 'comments_truncated' } }, selected)).toBe('unknown');
  expect(itemHoldState(ready, { ...selected, merge_hold: hold })).toBe('held');
  expect(itemHoldState({ ...ready, plan: { status: 'absent', truncated: true } }, selected)).toBe('unknown');
  expect(itemHoldState({ ...ready, pull_requests: ready.pull_requests.map(pr => pr.number === 1491 ? { ...pr, merge_hold: hold } : pr) }, selected)).toBe('held');
  expect(itemSeatUnknown(recorded)).toBe(true); // t4 has no seat label.
  expect(itemSeatUnknown({ ...ready, execution: { status: 'unavailable', reason: 'no_seat_terminals' } })).toBe(true);
  expect(itemSeatUnknown({ ...ready, execution: { status: 'observed', terminals: [] } })).toBe(false);
});

/**
 * The provider answers to the readiness reads of the three open recorded pull requests: #1491 on main and the
 * stacked #1494 and #1499. The base of #1491 has the rollback reporter, so its read follows the rollback boundary.
 */
function recordedReadinessGh(failRepository: () => boolean): (args: readonly string[]) => { status: number; stdout: string; stderr?: string } {
  const repository = 'Ancienttwo/repo-harness';
  const node = 'R_kgDORepoHarness';
  const pulls: Json[] = Object.values(JSON.parse(fixture('pull-requests-1474.graphql.json')).data.repository);
  const pr = (number: number) => pulls.find(read => read.number === number)!;
  const base = pr(1491).baseRefOid as string;
  const before = 'e'.repeat(40);
  const json = (value: unknown, status = 0) => ({ status, stdout: JSON.stringify(value) });
  return (args) => {
    const path = args[0] === 'api' ? args[1]! : '';
    const repo = { id: 1186405141, node_id: node, full_name: repository, default_branch: 'main' };
    const detail = (read: Json) => ({
      number: read.number, html_url: read.url, state: read.state === 'OPEN' ? 'open' : 'closed', merged: read.state === 'MERGED', draft: read.isDraft,
      head: { sha: read.headRefOid, ref: read.headRefName, repo }, base: { sha: read.baseRefOid, ref: read.baseRefName, repo },
      body: read.body, changed_files: 0, mergeable: true,
    });
    const match = /\/pulls\/(1491|1494|1499)$/u.exec(path);
    if (match !== null) return json(detail(pr(Number(match[1]))));
    if (path.includes('/pulls?head=')) {
      const head = new URLSearchParams(path.split('?')[1]).get('head')?.slice('Ancienttwo:'.length);
      return json(pulls.filter(read => read.headRefName === head).map(detail));
    }
    if (path.includes('/check-runs?')) return json([{ total_count: 1, check_runs: [{ name: 'Required / CI', head_sha: pr(1491).headRefOid,
      status: 'completed', conclusion: 'success', app: { id: 15368, slug: 'github-actions' }, details_url: `https://github.com/${repository}/actions/runs/41/job/42`,
    }] }]);
    if (path.includes('/status?')) return json([{ total_count: 0, statuses: [] }]);
    if (path.includes('/rules/branches/')) return json([[]]);
    if (path.includes('/reviews?')) return json([[]]);
    if (path.includes('/comments?')) return json([[]]);
    if (path === 'graphql') {
      const number = Number(args.find(arg => arg.startsWith('number='))?.slice('number='.length) ?? '1491');
      const target = pr(number);
      return json({
        data: {
          node: {
            id: node,
            pullRequest: {
              number: target.number,
              headRefOid: target.headRefOid,
              baseRefOid: target.baseRefOid,
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      });
    }
    if (path === `repos/${repository}`) {
      return failRepository() ? { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' }
        : json({ id: 1186405141, node_id: node, full_name: repository, default_branch: 'main' });
    }
    if (path === `repos/${repository}/branches/main/protection`) return json({ required_status_checks: { contexts: ['Required / CI'] } });
    if (path === `repos/${repository}/actions/runs/41`) {
      return json({ id: 41, run_attempt: 1, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: pr(1491).headRefOid, status: 'completed', conclusion: 'success',
        pull_requests: [{ number: 1491, head: { sha: pr(1491).headRefOid }, base: { sha: base } }] });
    }
    if (path === `repos/${repository}/contents/.ai/harness/policy.json?ref=${base}`) return POLICY_ABSENT;
    if (path === `repos/${repository}/contents/.github/workflows/ci-report.yml?ref=${base}`) return json({ type: 'file', path: '.github/workflows/ci-report.yml', sha: 'c'.repeat(40) });
    if (path === `repos/${repository}/commits/${base}/pulls?per_page=100`) return json([{ number: 1488, merged_at: '2026-11-02T10:00:00Z', merge_commit_sha: base, base: { ref: 'main' } }]);
    if (path === `repos/${repository}/git/commits/${base}`) return json({ sha: base, parents: [{ sha: before }] });
    if (path === `repos/${repository}/pulls/1488`) return json({ number: 1488, merged: true, merge_commit_sha: base, base: { ref: 'main' }, head: { ref: 'feat/1488', sha: 'd'.repeat(40) } });
    if (path === `repos/${repository}/commits/${before}/pulls?per_page=100`) return json([{ number: 1487 }]);
    throw new Error(`unexpected readiness call: ${args.join(' ')}`);
  };
}

test('board read: the readiness reads of one board share one answer for the repository identity and each base-commit fact; the identity and stack fences and a failed read run again', async () => {
  const run = async (failRepository: () => boolean) => {
    const input = replayInput({});
    const board = input.gh_runner!;
    const readiness = recordedReadinessGh(failRepository);
    const calls: string[] = [];
    // A readiness read names the repository or ends with the host; the board reads do neither.
    const gh: BoardCollectInput['gh_runner'] = (args) => {
      calls.push(args.join(' '));
      return args.at(-1) === 'github.com' || args.includes('github.com/Ancienttwo/repo-harness') ? readiness(args) : board(args);
    };
    return { board: await collectBoard({ ...input, readiness: undefined, gh_runner: gh }), calls, readiness };
  };
  const count = (calls: readonly string[], prefix: string) => calls.filter(call => call.startsWith(prefix)).length;
  const { board, calls, readiness } = await run(() => false);
  const linkedIssueReads = calls.filter(call => /\/issues\/(1475|1476|1479)$/u.test(call));
  expect(linkedIssueReads).toHaveLength(3);
  expect(count(calls, 'api repos/Ancienttwo/repo-harness/branches/main/protection ')).toBe(0);
  expect(count(calls, 'api --hostname github.com repos/Ancienttwo/repo-harness/branches/main/protection')).toBe(1);
  expect(count(calls, 'api repos/Ancienttwo/repo-harness --hostname')).toBe(1);
  for (const number of [1491, 1494, 1499]) expect(count(calls, `api repos/Ancienttwo/repo-harness/pulls/${number} --hostname`)).toBe(2);
  expect(count(calls, 'api repos/Ancienttwo/repo-harness/pulls?head=Ancienttwo%3Afeat%2F1475-hc-transport')).toBe(4);
  for (const pr of board.pull_requests.filter(read => read.state === 'open')) {
    const own = collectPullRequestMergeReadiness({ provider_repository_id: '1186405141', repository: 'Ancienttwo/repo-harness', pr_number: pr.number,
      expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha, repo_root: '/nonexistent', gh_runner: readiness });
    expect(pr.merge_readiness).toEqual(own);
  }
  expect(board.pull_requests.map(pr => [pr.number, pr.merge_readiness?.ready])).toEqual([[1491, true], [1494, false], [1499, false]]);

  // The first REST repository read fails: it is not stored, and the next pull request reads it again.
  let repositoryReads = 0;
  const failed = await run(() => repositoryReads++ === 0);
  expect(failed.board.pull_requests[0]!.merge_readiness).toMatchObject({ ready: false, blockers: [{ code: 'provider_unavailable' }] });
  expect(count(failed.calls, 'api repos/Ancienttwo/repo-harness --hostname')).toBe(2);
});

test('keyed sources: an unchanged REST board runs readiness once; a new review, thread reply, check conclusion or max age reads that pull request again', async () => {
  const input = replayInput({ profile: 'cloud' });
  const boardGh = input.gh_runner!;
  const readiness = recordedReadinessGh(() => false);
  let calls: string[] = [];
  let editPull1499: ((pr: Json) => void) | null = null;
  let editChecks1491: ((pages: Json[]) => void) | null = null;
  let now = REPLAY_NOW;
  const gh: BoardCollectInput['gh_runner'] = (args) => {
    if (args.at(-1) === 'github.com' || args.includes('github.com/Ancienttwo/repo-harness')) {
      calls.push(args.join(' '));
      return readiness(args);
    }
    const answer = boardGh(args);
    const endpoint = args[3] ?? '';
    if (editPull1499 !== null && endpoint === 'repos/Ancienttwo/repo-harness/pulls/1499') {
      const pull = JSON.parse(answer.stdout); editPull1499(pull);
      return { ...answer, stdout: JSON.stringify(pull) };
    }
    if (editChecks1491 !== null && endpoint.includes('/commits/20e2cbd211ea41450e47dd3fb470c388b0238b62/check-runs?')) {
      const pages = JSON.parse(answer.stdout); editChecks1491(pages);
      return { ...answer, stdout: JSON.stringify(pages) };
    }
    return answer;
  };
  const sources = createKeyedSources();
  const read = () => collectBoardThrough({ ...input, readiness: undefined, gh_runner: gh, now: () => now }, sources);
  const first = await read();
  const observed = (board: BoardV1) => board.pull_requests.filter(pr => pr.state === 'open').map(pr => [pr.number, pr.merge_readiness_observed_at]);
  expect(observed(first)).toEqual([1491, 1494, 1499].map(number => [number, REPLAY_NOW.toISOString()]));
  for (const pr of first.pull_requests.filter(entry => entry.state === 'open')) {
    expect(pr.merge_readiness).toEqual(collectPullRequestMergeReadiness({ provider_repository_id: '1186405141', repository: 'Ancienttwo/repo-harness', pr_number: pr.number,
      expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha, repo_root: '/nonexistent', gh_runner: readiness }));
  }

  // Second read with no PR change reuses every open PR readiness answer.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 60_000);
  const second = await read();
  expect(calls).toEqual([]);
  expect(second.pull_requests).toEqual(first.pull_requests);

  // A new review updates PR updated_at on #1499 and re-reads only #1499.
  const tReview = now;
  editPull1499 = pr => { pr.updated_at = '2026-11-02T21:30:00Z'; };
  const third = await read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1499 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1491|1494) --hostname/u.test(call))).toEqual([]);
  expect(observed(third)).toEqual([[1491, REPLAY_NOW.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tReview.toISOString()]]);

  // A review thread reply or resolved-with-reply increments review_comments even at the same updated_at.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 120_000);
  const tThread = now;
  editPull1499 = pr => { pr.updated_at = '2026-11-02T21:30:00Z'; pr.review_comments = 1; };
  const fourth = await read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1499 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1491|1494) --hostname/u.test(call))).toEqual([]);
  expect(observed(fourth)).toEqual([[1491, REPLAY_NOW.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tThread.toISOString()]]);

  // A new check conclusion on #1491 changes its key even when updated_at and review_comments do not move.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 180_000);
  const tCheck = now;
  editChecks1491 = pages => { pages[0].check_runs.find((run: Json) => run.name === 'Required / CI').conclusion = 'failure'; };
  const fifth = await read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1491 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1494|1499) --hostname/u.test(call))).toEqual([]);
  expect(observed(fifth)).toEqual([[1491, tCheck.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tThread.toISOString()]]);

  // Stored entries expire at KEYED_SOURCE_MAX_AGE_MS.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + KEYED_SOURCE_MAX_AGE_MS);
  await read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1494 --hostname'))).toHaveLength(2);
});

test('keyed sources reuse an observed key until it changes or ages out, skip thread-resolution blockers, and fail closed on missing inputs', async () => {
  const input = replayInput({});
  const sources = createKeyedSources();
  let reads = 0;
  let blockers: PullRequestReadinessV2['blockers'] = [];
  const observe = () => {
    reads++;
    return { readiness: {
      ...input.readiness!({ provider_repository_id: '1186405141', repository: 'Ancienttwo/repo-harness', pr_number: 1491,
        expected_head_sha: 'a'.repeat(40), expected_base_sha: 'b'.repeat(40) }),
      ready: blockers.length === 0,
      blockers,
    } };
  };
  const first = sources.readiness('observed-key', REPLAY_NOW, observe);
  const next = new Date(REPLAY_NOW.getTime() + 60_000);
  expect(sources.readiness('observed-key', next, observe)).toEqual(first);
  expect(sources.readiness('changed-key', next, observe).observed_at).toBe(next.toISOString());
  const expired = new Date(REPLAY_NOW.getTime() + KEYED_SOURCE_MAX_AGE_MS);
  expect(sources.readiness('observed-key', expired, observe).observed_at).toBe(expired.toISOString());
  expect(reads).toBe(3);

  // Bare UI thread resolution cannot be read from REST, so thread-resolution blockers are not stored until cleared.
  for (const code of ['unresolved_threads', 'unanswered_bot_threads'] as const) {
    blockers = [{ code, attention_owner: 'agent' }];
    sources.readiness(`thread-${code}`, REPLAY_NOW, observe);
    blockers = [];
    const cleared = sources.readiness(`thread-${code}`, next, observe);
    expect(cleared.readiness.ready).toBe(true);
    expect(sources.readiness(`thread-${code}`, next, observe)).toEqual(cleared);
  }
  expect(reads).toBe(7);

  // Missing updated_at or review_comments yields a null key and bypasses the cache for that PR only.
  for (const field of ['updated_at', 'review_comments'] as const) {
    const missingInput = replayInput({ pulls: data => { data.repository.pr1499[field] = undefined; } });
    const store = createKeyedSources();
    const counted: number[] = [];
    const runMissing = (now: Date) => collectBoardThrough({
      ...missingInput, now: () => now,
      readiness: selection => { counted.push(selection.pr_number); return missingInput.readiness!(selection); },
    }, store);
    await runMissing(REPLAY_NOW);
    await runMissing(next);
    expect(counted).toEqual([1491, 1494, 1499, 1499]);
  }
  const baseRead = {
    number: 1, url: 'https://github.com/o/r/pull/1', state: 'open' as const, is_draft: false, body: '',
    base_ref: 'main', base_sha: 'a'.repeat(40), head_ref: 'feat/1', head_sha: 'b'.repeat(40),
    head_committed_at: '2026-11-02T20:00:00Z', merged_at: null, files: [],
    comments: { truncated: false, comments: [] },
    readiness_inputs: { changed_files: 0, mergeable: 'MERGEABLE', cross_repository: false, updated_at: '2026-11-02T20:00:00Z', review_comment_count: 0, rollup: [] },
  };
  expect(readinessKey({ repository_id: 1, default_branch: 'main', read: baseRead, reads: [baseRead] })).not.toBeNull();
  expect(readinessKey({ repository_id: 1, default_branch: 'main', read: { ...baseRead, readiness_inputs: { ...baseRead.readiness_inputs, updated_at: null } }, reads: [baseRead] })).toBeNull();
  expect(readinessKey({ repository_id: 1, default_branch: 'main', read: { ...baseRead, readiness_inputs: { ...baseRead.readiness_inputs, review_comment_count: null } }, reads: [baseRead] })).toBeNull();

  // Attempt-jobs transport cache stores only a complete single-page finished attempt, never a partial or empty page.
  const attemptStore = createKeyedSources();
  const pins = { head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40) };
  const attemptCalls: string[] = [];
  const runAttempt = attemptStore.transport(pins, REPLAY_NOW, (args) => {
    attemptCalls.push(args[1]!);
    if (args[1]!.includes('/runs/1/')) return { status: 0, stdout: JSON.stringify({ total_count: 1, jobs: [{ id: 1, conclusion: 'success' }] }) };
    if (args[1]!.includes('/runs/2/')) return { status: 0, stdout: JSON.stringify({ total_count: 70, jobs: [{ id: 1, conclusion: 'success' }] }) };
    return { status: 0, stdout: JSON.stringify({ total_count: 1, jobs: [] }) };
  });
  for (const runId of [1, 2, 3]) {
    const args = ['api', `repos/o/r/actions/runs/${runId}/attempts/1/jobs?per_page=30&page=1`, '--hostname', 'github.com'];
    runAttempt(args);
    runAttempt(args);
  }
  expect(attemptCalls).toEqual([
    'repos/o/r/actions/runs/1/attempts/1/jobs?per_page=30&page=1',
    'repos/o/r/actions/runs/2/attempts/1/jobs?per_page=30&page=1',
    'repos/o/r/actions/runs/2/attempts/1/jobs?per_page=30&page=1',
    'repos/o/r/actions/runs/3/attempts/1/jobs?per_page=30&page=1',
    'repos/o/r/actions/runs/3/attempts/1/jobs?per_page=30&page=1',
  ]);
});

test('keyed sources reuse merged and closed PR reads when updated_at is unchanged and re-read on update, reopen, missing/conflicting updated_at, incomplete read or max age (#3892)', async () => {
  let pr1462UpdatedAt: string | null = '2026-11-02T19:40:18Z';
  let pr1492State: 'CLOSED' | 'OPEN' = 'CLOSED';
  let pr1492UpdatedAt: string | null = '2026-11-02T20:10:00Z';
  let timeline1462UpdatedAt: string | null | undefined;
  let now = REPLAY_NOW;
  const input = replayInput({
    profile: 'cloud',
    pulls: (data) => {
      data.repository.pr1462.updated_at = pr1462UpdatedAt;
      data.repository.pr1492.state = 'CLOSED';
      data.repository.pr1492.mergedAt = null;
      data.repository.pr1492.updated_at = pr1492UpdatedAt;
    },
  });
  const baseGh = input.gh_runner!;
  let pullCalls: string[] = [];
  const gh: BoardCollectInput['gh_runner'] = (args) => {
    const endpoint = args[3] ?? '';
    if (/\/pulls\/\d+$/u.test(endpoint)) pullCalls.push(endpoint);
    const answer = baseGh(args);
    if (endpoint === 'repos/Ancienttwo/repo-harness/pulls/1462') {
      const pull = JSON.parse(answer.stdout);
      pull.updated_at = pr1462UpdatedAt;
      return { ...answer, stdout: JSON.stringify(pull) };
    }
    if (endpoint === 'repos/Ancienttwo/repo-harness/pulls/1492') {
      const pull = JSON.parse(answer.stdout);
      pull.state = pr1492State.toLowerCase();
      pull.merged = false;
      pull.updated_at = pr1492UpdatedAt;
      return { ...answer, stdout: JSON.stringify(pull) };
    }
    if (endpoint.includes('/timeline?')) {
      const rows = JSON.parse(answer.stdout) as Json[];
      for (const row of rows) {
        const ref = row?.source?.issue;
        if (ref?.number === 1462) {
          if (timeline1462UpdatedAt === undefined) ref.updated_at = pr1462UpdatedAt;
          else ref.updated_at = timeline1462UpdatedAt;
        }
        if (ref?.number === 1492) {
          ref.state = pr1492State.toLowerCase();
          ref.updated_at = pr1492UpdatedAt;
        }
      }
      return { ...answer, stdout: JSON.stringify(rows) };
    }
    return answer;
  };
  const sources = createKeyedSources();
  const read = () => collectBoardThrough({ ...input, gh_runner: gh, now: () => now }, sources);

  // Pass 1 reads merged #1462 and closed #1492 and stores both in KeyedSources.
  const first = await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492')).length).toBeGreaterThan(0);

  // Pass 2 through the same store issues no pulls/{n} call for unchanged merged #1462 or closed #1492.
  pullCalls = [];
  now = new Date(REPLAY_NOW.getTime() + 60_000);
  const second = await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1491')).length).toBeGreaterThan(0);
  expect(second.pull_requests).toEqual(first.pull_requests);

  // Another read of the store reuses the same entries.
  pullCalls = [];
  const reused = await collectBoardThrough({ ...input, gh_runner: gh, now: () => now }, sources);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);
  expect(reused.pull_requests).toEqual(first.pull_requests);

  // Bumping updated_at on merged #1462 re-reads #1462 while keeping closed #1492 cached.
  pullCalls = [];
  pr1462UpdatedAt = '2026-11-02T20:30:00Z';
  await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);

  // Reopening closed #1492 in the timeline bypasses the closed PR cache even at the same updated_at.
  pullCalls = [];
  pr1492State = 'OPEN';
  await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);

  // Missing timeline updated_at fails closed and re-reads #1462.
  pullCalls = [];
  timeline1462UpdatedAt = null;
  await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  timeline1462UpdatedAt = undefined;

  // Expiry at KEYED_SOURCE_MAX_AGE_MS re-reads #1462.
  pullCalls = [];
  now = new Date(REPLAY_NOW.getTime() + KEYED_SOURCE_MAX_AGE_MS + 60_000);
  await read();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);

  // Conflicting timeline updated_at across two sub-issues fails closed and re-reads the closed PR.
  const conflictInput = replayInput({
    profile: 'cloud',
    parent: (data) => {
      issueNode(data, 1481).timelineItems.nodes.push({ source: { number: 1462, state: 'CLOSED', updated_at: '2026-11-02T19:40:18Z', repository: { nameWithOwner: 'Ancienttwo/repo-harness' } } });
      issueNode(data, 1482).timelineItems.nodes.find((entry: Json) => entry.source?.number === 1462).source.updated_at = '2026-11-02T19:45:00Z';
    },
    pulls: (data) => { data.repository.pr1462.updated_at = '2026-11-02T19:45:00Z'; },
  });
  const conflictStore = createKeyedSources();
  let conflict1462Calls = 0;
  const conflictGh: BoardCollectInput['gh_runner'] = (args) => {
    if ((args[3] ?? '').endsWith('/pulls/1462')) conflict1462Calls += 1;
    return conflictInput.gh_runner!(args);
  };
  await collectBoardThrough({ ...conflictInput, gh_runner: conflictGh }, conflictStore);
  const afterFirst = conflict1462Calls;
  await collectBoardThrough({ ...conflictInput, gh_runner: conflictGh }, conflictStore);
  expect(conflict1462Calls).toBeGreaterThan(afterFirst);

  // Incomplete closed PR reads (failed files or failed comments) are not stored.
  for (const failPattern of ['/pulls/1462/files?', '/issues/1462/comments?']) {
    const incompleteStore = createKeyedSources();
    let calls1462 = 0;
    const incompleteGh: BoardCollectInput['gh_runner'] = (args) => {
      const endpoint = args[3] ?? '';
      if (endpoint.endsWith('/pulls/1462')) calls1462 += 1;
      if (endpoint.includes(failPattern)) return { status: 1, stdout: '', stderr: 'gh: HTTP 500' };
      return input.gh_runner!(args);
    };
    await collectBoardThrough({ ...input, gh_runner: incompleteGh }, incompleteStore);
    const firstCalls = calls1462;
    await collectBoardThrough({ ...input, gh_runner: incompleteGh }, incompleteStore);
    expect(calls1462).toBeGreaterThan(firstCalls);
  }

  expect(closedPullRequestKey({ repository: 'Ancienttwo/repo-harness', number: 1462, updated_at: null, state: 'closed' })).toBeNull();
  expect(closedPullRequestKey({ repository: 'Ancienttwo/repo-harness', number: 1462, updated_at: '2026-11-02T19:40:18Z', state: 'open' })).toBeNull();
});

test('collectBoard runs per-PR reads with bounded concurrency (6), keeps head-pinning, and preserves error classes on parallel failure (#3892)', async () => {
  const extras = Array.from({ length: 8 }, (_, index) => 1700 + index);
  const input = replayInput({
    profile: 'cloud',
    parent: (data) => {
      issueNode(data, 1475).timelineItems.nodes.push(
        ...extras.map(number => ({ source: { number, repository: { nameWithOwner: 'Ancienttwo/repo-harness' } } })),
      );
    },
    pulls: (data) => {
      for (const number of extras) {
        data.repository[`pr${number}`] = { ...data.repository.pr1462, number, url: `https://github.com/Ancienttwo/repo-harness/pull/${number}` };
      }
    },
  });
  const immediate = await collectBoard(input);
  let inFlight = 0;
  let maxInFlight = 0;
  let barrierReleased = false;
  const heldPullResolvers: (() => void)[] = [];
  const asyncRunner: BoardCollectAsyncInput['gh_runner'] = async (args) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      const endpoint = args[3] ?? '';
      if (!barrierReleased && /\/pulls\/\d+$/u.test(endpoint)) {
        // Hold the first wave of PR reads until all BOARD_GH_CONCURRENCY slots fill, proving real bounded concurrency without sleeps.
        if (heldPullResolvers.length + 1 >= BOARD_GH_CONCURRENCY) {
          barrierReleased = true;
          for (const release of heldPullResolvers.splice(0)) release();
        } else {
          await new Promise<void>(resolve => { heldPullResolvers.push(resolve); });
        }
      } else {
        await Promise.resolve();
      }
      return input.gh_runner!(args);
    } finally {
      inFlight -= 1;
    }
  };
  const held = await collectBoard({ ...input, gh_runner: asyncRunner });
  expect(held).toEqual(immediate);
  expect(barrierReleased).toBe(true);
  expect(maxInFlight).toBe(BOARD_GH_CONCURRENCY);
  expect(inFlight).toBe(0);

  // Head-pinning check (`changed while reading files`) still fails with BoardSourceError under parallel reads.
  let pull1491Count = 0;
  let caughtPinned: unknown;
  try {
    await collectBoard({
      ...input,
      gh_runner: async (args) => {
        await Promise.resolve();
        const answer = input.gh_runner!(args);
        if (args[3] === 'repos/Ancienttwo/repo-harness/pulls/1491' && ++pull1491Count === 2) {
          const moved = JSON.parse(answer.stdout);
          moved.head.sha = 'f'.repeat(40);
          return { ...answer, stdout: JSON.stringify(moved) };
        }
        return answer;
      },
    });
  } catch (error) {
    caughtPinned = error;
  }
  expect(caughtPinned).toBeInstanceOf(BoardSourceError);
  expect((caughtPinned as Error).message).toContain('PR #1491 changed while reading files');

  // Negative: HTTP 502 in one parallel PR read fails the board read with BoardCollectError(httpStatus=502).
  let caught502: unknown;
  try {
    await collectBoard({
      ...input,
      gh_runner: async (args) => {
        await Promise.resolve();
        if (args[3] === 'repos/Ancienttwo/repo-harness/pulls/1494') return { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
        return input.gh_runner!(args);
      },
    });
  } catch (error) {
    caught502 = error;
  }
  expect(caught502).toBeInstanceOf(BoardCollectError);
  expect((caught502 as BoardCollectError).httpStatus).toBe(502);
  expect(boardAvailabilityFailure(caught502)).toBe(true);

  // Negative: invalid JSON in one parallel PR read fails with BoardCollectError.
  let caughtInvalidJson: unknown;
  try {
    await collectBoard({
      ...input,
      gh_runner: async (args) => {
        await Promise.resolve();
        if (args[3] === 'repos/Ancienttwo/repo-harness/pulls/1494') return { status: 0, stdout: '{not-json' };
        return input.gh_runner!(args);
      },
    });
  } catch (error) {
    caughtInvalidJson = error;
  }
  expect(caughtInvalidJson).toBeInstanceOf(BoardCollectError);
  expect((caughtInvalidJson as BoardCollectError).httpStatus).toBeNull();
  expect((caughtInvalidJson as BoardCollectError).message).toContain('returned invalid JSON');

  // Negative: ENOBUFS in one parallel PR read fails with GhOutputLimitError even when a sibling PR returns 502.
  const enobufs = { status: null, stdout: '', signal: 'SIGKILL' as const, error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) };
  let siblingArrived = 0;
  const siblingWaiters: (() => void)[] = [];
  let caughtLimit: unknown;
  try {
    await collectBoard({
      ...input,
      gh_runner: async (args) => {
        const endpoint = args[3] ?? '';
        if (endpoint === 'repos/Ancienttwo/repo-harness/pulls/1491' || endpoint === 'repos/Ancienttwo/repo-harness/pulls/1494') {
          if (++siblingArrived >= 2) {
            for (const release of siblingWaiters.splice(0)) release();
          } else {
            await new Promise<void>(resolve => { siblingWaiters.push(resolve); });
          }
        }
        if (endpoint === 'repos/Ancienttwo/repo-harness/pulls/1491') return { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
        if (endpoint === 'repos/Ancienttwo/repo-harness/pulls/1494') return enobufs;
        return input.gh_runner!(args);
      },
    });
  } catch (error) {
    caughtLimit = error;
  }
  expect(siblingArrived).toBe(2);
  expect(caughtLimit).toBeInstanceOf(GhOutputLimitError);
  expect((caughtLimit as BoardCollectError).endedWithoutExit).toBe(false);

  // Real async subprocess error classes via readGhJsonAsync: maxBuffer, timeout and ENOENT.
  if (process.platform !== 'win32') {
    const largeGh = join(input.repo_root, 'gh-async-large');
    writeFileSync(largeGh, `#!/bin/sh\nhead -c ${GH_MAX_BUFFER_BYTES + 1} /dev/zero\n`, { mode: 0o755 });
    let largeErr: unknown;
    try { await readGhJsonAsync({ repo_root: input.repo_root, gh_bin: largeGh }, ['api', 'repos/o/r']); } catch (error) { largeErr = error; }
    expect(largeErr).toBeInstanceOf(GhOutputLimitError);
    expect((largeErr as BoardCollectError).endedWithoutExit).toBe(false);

    const slowGh = join(input.repo_root, 'gh-async-slow');
    writeFileSync(slowGh, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    let timeoutErr: unknown;
    try { await readGhJsonAsync({ repo_root: input.repo_root, gh_bin: slowGh, timeout_ms: 100 }, ['api', 'repos/o/r']); } catch (error) { timeoutErr = error; }
    expect(timeoutErr).toBeInstanceOf(BoardCollectError);
    expect((timeoutErr as BoardCollectError).endedWithoutExit).toBe(true);
    expect(boardAvailabilityFailure(timeoutErr)).toBe(true);

    let missingErr: unknown;
    try { await readGhJsonAsync({ repo_root: input.repo_root, gh_bin: join(input.repo_root, 'no-such-gh') }, ['api', 'repos/o/r']); } catch (error) { missingErr = error; }
    expect(missingErr).toBeInstanceOf(BoardCollectError);
    expect((missingErr as BoardCollectError).endedWithoutExit).toBe(false);
    expect(boardAvailabilityFailure(missingErr)).toBe(false);
  }
});

test('acts read through a fresh keyed source store: each collectBoard and board merge call on the default path reads readiness again', async () => {
  let reads = 0;
  const input = replayInput(mergeReplay());
  const counted: BoardCollectInput = { ...input, readiness: (selection) => { reads++; return input.readiness!(selection); } };
  await collectBoard(counted);
  await collectBoard(counted);
  expect(reads).toBe(6);
  const merge = () => ({ exit_code: 0, document: { ok: true } }) as never;
  expect((await runBoardMerge({ ...counted, pr: null, dry_run: false, merge })).target).toBe(1491);
  expect((await runBoardMerge({ ...counted, pr: null, dry_run: false, merge })).target).toBe(1491);
  expect(reads).toBe(12);
});

test('the board decoder refuses protocol 4 and a readiness read time that does not match the readiness', async () => {
  const recorded = JSON.parse(JSON.stringify(await replay()));
  expect(() => decodeBoard({ ...recorded, protocol: 4 })).toThrow('unsupported board protocol: 4');
  const withTime = (at: unknown, readiness = true) => ({ ...recorded, pull_requests: recorded.pull_requests.map((pr: Json) => pr.number === 1491
    ? { ...pr, merge_readiness: readiness ? pr.merge_readiness : null, merge_readiness_observed_at: at } : pr) });
  expect(decodeBoard(withTime(REPLAY_NOW.toISOString())).pull_requests.find(pr => pr.number === 1491)!.merge_readiness_observed_at).toBe(REPLAY_NOW.toISOString());
  for (const invalid of [withTime(null), withTime('not a time'), withTime(REPLAY_NOW.toISOString(), false)]) expect(() => decodeBoard(invalid)).toThrow('invalid board merge_readiness_observed_at on PR #1491');
});

test('delivery observation windows count worker and review seats', async () => {
  const board = await replay();
  if (board.execution.status !== 'observed') throw new Error('the replay observes the seats');
  const [blocked, done] = board.execution.terminals;
  for (const seat of ['worker-astra-medium', 'worker-astra-xhigh', 'worker-opus-xhigh', 'worker-neon-high', 'worker-neon-xhigh', 'worker-helium-xhigh', 'worker-custom', 'gatekeeper', 'gatekeeper-fallback', 'reviewer', 'orchestrator', 'council', 'worker_invalid']) {
    const terminals = [{ ...blocked!, seat }, { ...done!, seat }] as BoardTerminalV1[];
    const candidate: BoardV1 = { ...board, items: board.items.map(item => item.number === 1475 ? { ...item, claim_status: { status_kind: 'none' } } : item), execution: { status: 'observed', terminals } };
    const worker = seat.startsWith('worker') && seat !== 'worker_invalid';
    const review = ['gatekeeper', 'gatekeeper-fallback', 'reviewer'].includes(seat);
    expect(supervisorObservationWindowMs(candidate)).toBe(worker || review ? 15 * 60_000 : 60 * 60_000);
  }
});

test('worker briefs batch read-only probes across runtimes', () => {
  const magpieWorker = { runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: 'high' } as const;
  const workers = { ...FIXED_SEATS.workers, ...workerSeats(magpieWorker) };
  const instructions = 'Batch independent read-only shell probes into one compound command and avoid re-reading outputs already in context.';
  for (const brief of [
    buildSeatLaunch('worker-opus-high', workers['worker-opus-high']!, 'defaults').brief,
    buildSeatLaunch('worker-astra-medium', workers['worker-astra-medium']!, 'defaults').brief,
    agySeatBrief('worker-neon-high', workers['worker-neon-high']!),
    buildSeatLaunch('worker-deepseek-flash-high', workers['worker-deepseek-flash-high']!, 'defaults').brief,
  ]) expect(brief).toContain(instructions);
});

test('the room counts follow the recorded PRs and the plan: queue and worker limit', async () => {
  const board = await replay();
  const counts = (value: BoardV1) => ({ queue: value.pull_requests.filter(isQueued).length, worker_limit: workerLimit(value) });
  expect(counts(board)).toEqual({ queue: 1, worker_limit: ISSUE_FLOW_WORKER_LIMIT });
  const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [], holds: [], seat_limits: { worker: 4 } } as const;
  const planned: BoardV1 = { ...board, plan: { status: 'observed', comment_url: 'https://github.com/plan', created_at: board.observed_at, revision: 1,
    block },
    pull_requests: board.pull_requests.map(pr => pr.number === 1494 ? { ...pr, required_check: { status: 'failure', completed_at: board.observed_at, contexts: [] } }
      : pr.number === 1499 ? { ...pr, state: 'closed' } : pr) };
  expect(counts(planned)).toEqual({ queue: 1, worker_limit: 4 });
  const accepted = planned.pull_requests.find(pr => pr.number === 1491)!;
  const reopened: BoardV1 = { ...planned,
    items: planned.items.map(item => item.number === 1475 ? { ...item, pull_requests: [1491, 1500] } : item),
    pull_requests: [...planned.pull_requests.map(pr => pr.number === 1491 ? { ...pr, state: 'closed' as const } : pr),
      { ...accepted, number: 1500, state: 'open', acceptance: { status: 'not_accepted' } }],
  };
  expect(counts(reopened).queue).toBe(1);
  expect(counts({ ...reopened, pull_requests: reopened.pull_requests.map(pr => pr.number === 1500
    ? { ...pr, required_check: { status: 'pending', contexts: [] } } : pr) }).queue).toBe(0);
  // Without an observed plan the issue-flow limit applies.
  for (const plan of [
    { status: 'absent', truncated: false },
    { status: 'unavailable', comment_url: 'https://github.com/plan', reason: 'plan block invalid' },
  ] as const) expect(counts({ ...planned, plan }).worker_limit).toBe(ISSUE_FLOW_WORKER_LIMIT);
});

test('each live seat outside the stage takes the desk state of the room rules', async () => {
  const board = await replay();
  if (board.execution.status !== 'observed') throw new Error('the replay observes the seats');
  const seat = board.execution.terminals[0]!, pr = board.pull_requests.find(entry => entry.number === 1499)!, item = board.items.find(entry => entry.number === 1476)!;
  const check = (required_check: BoardV1['pull_requests'][number]['required_check']) => ({ ...pr, state: 'open' as const, acceptance: { status: 'not_accepted' as const }, required_check });
  const completed = { completed_at: board.observed_at };
  const known = { status_kind: 'unknown' } as const, none = { status_kind: 'none' } as const;
  const desks = (value: BoardV1, terminals: readonly BoardTerminalV1[]) => liveSeats(terminals).filter(hasDesk).map((entry) => {
    const owned = seatItem(value, entry);
    return { seat: entry.seat, agent: entry.agent, issue: entry.issue, pr: entry.pr, state: deskState(entry, owned, seatPullRequest(value, entry, owned)) };
  });
  for (const [state, labels, status, source, claim_status] of [
    ['blocked', { issue: null, pr: null }, 'blocked', check({ status: 'failure', ...completed, contexts: [] }), none],
    ['error', {}, 'error', check({ status: 'failure', ...completed, contexts: [] }), none],
    ['unknown', { issue: null, pr: null }, 'working', check({ status: 'failure', ...completed, contexts: [] }), none],
    ['unknown', { issue: null, pr: null }, 'done', check({ status: 'missing', contexts: [] }), known],
    ['ci_failed', {}, 'working', check({ status: 'failure', ...completed, contexts: [] }), none],
    ['ci_pending', {}, 'working', check({ status: 'pending', contexts: [] }), none],
    ['acceptance_queue', {}, 'working', check({ status: 'success', ...completed, contexts: [] }), none],
    ['no_claim_status', {}, 'working', check({ status: 'missing', contexts: [] }), none],
    ['coding', {}, 'working', check({ status: 'missing', contexts: [] }), known],
    ['done', {}, 'done', check({ status: 'missing', contexts: [] }), known],
    ['no_claim_status', {}, 'done', check({ status: 'missing', contexts: [] }), none],
    ['idle', {}, 'idle', check({ status: 'missing', contexts: [] }), known],
    ['idle', {}, null, check({ status: 'missing', contexts: [] }), known],
    ['idle', {}, 'thinking', check({ status: 'missing', contexts: [] }), known],
  ] as const) {
    const terminal = { ...seat, ...labels, status } as BoardTerminalV1;
    const one: BoardV1 = { ...board, pull_requests: [source], items: [{ ...item, claim_status }] };
    expect(desks(one, [terminal])).toEqual([{ seat: 'worker-astra-medium', agent: 'codex', issue: 'issue' in labels ? null : 1476, pr: 'pr' in labels ? null : 1499, state }]);
  }
  const finished = { ...seat, state: 'finished' } as BoardTerminalV1, orchestrator = { ...seat, seat: 'orchestrator' } as BoardTerminalV1;
  expect(desks(board, [finished, orchestrator])).toEqual([]);
});

test('one classifier reads the hc status word for the desk rules', () => {
  for (const [word, reading] of [
    ['working', 'working'], ['blocked', 'blocked'], ['error', 'error'], ['done', 'done'], ['idle', 'idle'], [null, 'unreported'], ['thinking', 'other'],
  ] as const) expect([word, hcStatusClass(word)]).toEqual([word, reading]);
});

test('the seat status message is one redacted line of at most 200 characters', () => {
  const token = `ghp_${'a'.repeat(30)}`;
  for (const [message, line] of [
    [null, null], [' \n ', null], ['waits for\n  review\t#12', 'waits for review #12'],
    [`push failed: ${token}`, 'push failed: ghp_[REDACTED]'],
    ['b'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS + 1), 'b'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS)],
    // The redaction runs before the cut, so a token over the cut is replaced and not cut in half.
    [`${'b'.repeat(190)} ${token}`, `${'b'.repeat(190)} ghp_[REDA`],
    ['b'.repeat(1001), SEAT_TEXT_LINE_WITHHELD],
    // The join makes an assignment, and the cut turns the safe value `none` into `no`.
    ['TOKEN\n=abc', SEAT_TEXT_LINE_WITHHELD],
    [`${'b'.repeat(191)} TOKEN=none`, SEAT_TEXT_LINE_WITHHELD],
    ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', Array(3).fill(SEAT_TEXT_LINE_WITHHELD).join(' ')],
  ] as const) expect(seatStatusMessage(message)).toBe(line);
});

test('decoders refuse an unknown protocol or kind', () => {
  expect(() => decodeBoard({ protocol: 2, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 2');
  expect(() => decodeBoard({ protocol: 1, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 1');
  // A protocol-3 board has no merge_hold fields.
  expect(() => decodeBoard({ protocol: 3, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 3');
  // A protocol-6 board has a merge_queue field and `via: sync` acceptances.
  expect(() => decodeBoard({ protocol: 6, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 6');
  // A protocol-7 board has no claim, open_questions or review_fail fields.
  expect(() => decodeBoard({ protocol: 7, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 7');
  // A protocol-8 board has no required contexts and no `unavailable` required check.
  expect(() => decodeBoard({ protocol: 8, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 8');
  // A protocol-9 board has no review_records field.
  expect(() => decodeBoard({ protocol: 9, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 9');
  // A protocol-10 board has claude_review and per-harness review_records, and no reviewer_family; a protocol-11 board has no gatekeeper_review.
  expect(() => decodeBoard({ protocol: 10, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 10');
  expect(() => decodeBoard({ protocol: 11, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 11');
  // A protocol-12 board has no claim bundle or branch and no seat liveness; a protocol-13 board carries reviewer_family.
  expect(() => decodeBoard({ protocol: 12, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 12');
  expect(() => decodeBoard({ protocol: 13, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 13');
  expect(() => decodeBoard({ protocol: 14, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 14');
  expect(() => decodeBoard({ protocol: 15, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 15');
  expect(() => decodeBoard({ protocol: 16, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 16');
  expect(() => decodeBoard({ protocol: 17, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 17');
  expect(() => decodeBoard({ protocol: 18, kind: 'repo-harness.board' })).toThrow('unsupported board protocol: 18');
  expect(() => decodeBoard({ protocol: BOARD_PROTOCOL, kind: 'fleet_board_snapshot' })).toThrow('unsupported board kind: fleet_board_snapshot');
  const block = (value: Json) => `repo-harness plan\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
  const valid = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475], holds: [], seat_limits: { worker: 3 } } as const;
  expect(decodePlanBlock(block(valid))).toEqual(valid);
  // Protocol 3: a merge_order entry is one issue or one bundle unit of two or more issues.
  const units = decodePlanBlock(block({ ...valid, merge_order: [[101, 102], 103] }));
  expect([planOrderUnits(units), planOrderIssues(units)]).toEqual([[[101, 102], [103]], [101, 102, 103]]);
  // A protocol-1 block has a batches field; a protocol-2 block has no bundle units. Both are refused, never read.
  expect(() => decodePlanBlock(block({ ...valid, protocol: 1, batches: [] }))).toThrow(new PlanBlockError('unsupported protocol 1; update the plan comment'));
  expect(() => decodePlanBlock(block({ ...valid, protocol: 2 }))).toThrow(new PlanBlockError('unsupported protocol 2; update the plan comment'));
  for (const merge_order of [[[]], [[101]], [[101, 102], 102], [[101, 0]], [[101, 1.5]]]) expect(() => decodePlanBlock(block({ ...valid, merge_order }))).toThrow(PlanBlockError);
  expect(() => decodePlanBlock(block({ ...valid, kind: 'plan' }))).toThrow(new PlanBlockError('unsupported kind "plan"'));
  expect(() => decodePlanBlock(block({ ...valid, waves: [] }))).toThrow(PlanBlockError);
  // A hold names an issue of the parent repository, or of its `repository` (#4267).
  const qualified = { ...valid, holds: [{ issue: 1475, reason: 'here' }, { issue: 1475, repository: 'astrozi-ai/mingli-ui', reason: 'there' }] };
  expect(decodePlanBlock(block(qualified))).toEqual(qualified);
  for (const repository of ['mingli-ui', '', 7]) {
    expect(() => decodePlanBlock(block({ ...valid, holds: [{ issue: 1475, repository, reason: 'r' }] }))).toThrow(new PlanBlockError('holds[0].repository is not <owner>/<repo>'));
  }
});

test('decoders refuse a missing or invalid plan revision, merge policy or seat branch; null is the explicit unknown', async () => {
  const recorded = JSON.parse(JSON.stringify(await replay()));
  const plan = (revision: unknown) => ({ ...recorded, plan: { status: 'observed', comment_url: 'https://github.com/plan', created_at: recorded.observed_at, revision, block: {} } });
  const seat = (branch: unknown) => [{ ...recorded.execution.terminals[0], branch }];
  const board = (branch: unknown) => ({ ...recorded, execution: { status: 'observed', terminals: seat(branch) } });
  const parents = (branch: unknown) => ({ ...boardSeatsFixture, seats: seat(branch).map(row => ({ ...row, parent: '1474' })) });
  const { acceptance_merge: _dropped, ...noPolicy } = recorded;
  // Protocol 8: the claim, the open questions and the FAIL record of the head.
  const item = (patch: Json) => ({ ...recorded, items: recorded.items.map((entry: Json, index: number) => index === 0 ? { ...entry, ...patch } : entry) });
  const pull = (patch: Json) => ({ ...recorded, pull_requests: recorded.pull_requests.map((entry: Json, index: number) => index === 0 ? { ...entry, ...patch } : entry) });
  for (const invalid of [plan(undefined), plan(0), plan(1.5), plan('1'), noPolicy, { ...recorded, acceptance_merge: 'maybe' }, board(undefined), board(''),
    item({ claim: undefined }), item({ claim: { status: 'active', url: 'u' } }), ...[{ bundle: [1475], branch: null }, { bundle: null, branch: 7 }]
      .map(patch => item({ claim: { status: 'active', url: 'u', created_at: '2026-11-02T18:34:59Z', role: null, ...patch } })), item({ open_questions: { status: 'observed' } }), pull({ open_questions: undefined }), pull({ review_fail: { url: 'u' } }),
    item({ writer_completion: undefined }), item({ writer_completion: { pr: 1491, head_sha: 'bad', branch: 'main' } }),
    pull({ review_records: undefined }), pull({ review_records: { status: 'observed', gatekeeper: 'x', reviewer: null, head: { gatekeeper: false, reviewer: false } } }),
    pull({ review_records: { status: 'observed', gatekeeper: null, reviewer: null } }), pull({ review_records: { status: 'observed', claude: null, codex: null, pi: null } }),
    pull({ second_review: undefined }), pull({ second_review: 'maybe' }), pull({ gatekeeper_review: undefined }), pull({ gatekeeper_review: 'maybe' }),
    { ...recorded, seat_liveness: undefined },
    { ...recorded, seat_liveness: { status: 'observed', probes: [{ address: 't1', status_ms: 1, turn: 1, children: -1, screen_hash: null, child_pids_digest: null, transcript_bytes: null }] } },
    { ...recorded, seat_liveness: { status: 'observed', probes: [{ address: 't1', status_ms: 1, turn: 1, children: 0, screen_hash: null }] } },
    { ...recorded, seat_liveness: { status: 'observed', probes: [{ address: 't1', status_ms: 1, turn: 1, children: 0, screen_hash: null, child_pids_digest: 'bad', transcript_bytes: null }] } },
    { ...recorded, seat_liveness: { status: 'observed', probes: [{ address: 't1', status_ms: 1, turn: 1, children: 0, screen_hash: null, child_pids_digest: null, transcript_bytes: -1 }] } },
    { ...recorded, seat_liveness: { status: 'observed', probes: [{ address: 't1', status_ms: 1, turn: 1, children: 0, screen_hash: null, child_pids_digest: null, transcript_bytes: 1.5 }] } }]) {
    expect(() => decodeBoard(invalid)).toThrow('invalid board');
  }
  const validProbe = { address: 't1', status_ms: 1, turn: 1, children: 1, screen_hash: 'a'.repeat(64), child_pids_digest: 'b'.repeat(64), transcript_bytes: 4096 };
  const nullProbe = { address: 't2', status_ms: null, turn: 1, children: 0, screen_hash: null, child_pids_digest: null, transcript_bytes: null };
  for (const valid of [plan(null), plan(7), { ...recorded, acceptance_merge: 'unknown' }, board(null), board('main'),
    { ...recorded, seat_liveness: { status: 'observed', probes: [validProbe, nullProbe] } }]) expect(decodeBoard(valid)).toEqual(valid);
  for (const invalid of [parents(undefined), parents(''), { ...parents(null), seats: undefined }]) expect(() => decodeBoardSeats(invalid)).toThrow('board seat');
  expect(decodeBoardSeats(parents('main')).seats[0]!.branch).toBe('main');
  // A status message that leaves the server is one redacted line within the limit, and null is no message.
  const message = (status_msg: unknown) => ({ ...boardSeatsFixture, seats: [{ ...recorded.execution.terminals[0], status_msg, parent: '1474' }] });
  for (const invalid of [undefined, 7, 'a\nb', 'c'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS + 1), `ghp_${'a'.repeat(30)}`]) expect(() => decodeBoardSeats(message(invalid))).toThrow('invalid board seat status message on t1');
  for (const valid of [null, 'c'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS)]) expect(decodeBoardSeats(message(valid)).seats[0]!.status_msg).toBe(valid);
  expect(() => decodeBoard({ ...recorded, execution: { status: 'observed', terminals: message('a\nb').seats } })).toThrow('invalid board seat status message on t1');

  const validDecision = {
    url: 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-11',
    created_at: '2026-11-02T21:05:00Z',
    re: 'parent',
    decision: 'Hold #1476 pending owner clarification',
    why: 'Avoids dual authority edits',
    applies_to: [1476],
  };
  expect(decodeBoard({ ...recorded, decisions: [validDecision] })).toMatchObject({ decisions: [validDecision] });
  for (const invalidDecisions of [
    [],
    [{ ...validDecision, re: 'not-an-id' }],
    [{ ...validDecision, applies_to: [1476, 1476] }],
    [{ ...validDecision, decision: ' ' }],
  ]) {
    expect(() => decodeBoard({ ...recorded, decisions: invalidDecisions })).toThrow('invalid board decisions');
  }
});

test('board JSON projects review substitutions from write-access comments', async () => {
  const reason = 'seat_provider_unavailable';
  const observed = await replay({
    pulls: data => {
      const pr = data.repository.pr1491;
      const marker = `repo-harness review start\nSubject: ${pr.headRefOid}\nSeat: gatekeeper`;
      const line = `Seat substitution: gatekeeper | pi google-ai-ultra/gemini-4-neon high | codex gpt-6.2-sol | ${reason}`;
      pr.comments.nodes.push(comment(`${marker}\n${line}`, '2026-11-02T21:51:00Z'), {
        ...comment(`${marker}\n${line}`, '2026-11-02T21:52:00Z'), authorAssociation: 'NONE',
      }, comment(`${marker}\n${line.replace('codex gpt-6.2-sol', 'codex private-unlisted-model')}`, '2026-11-02T21:53:00Z'));
    },
  });
  const result = decodeBoard(JSON.parse(JSON.stringify(observed)));
  expect(result.pull_requests.find(entry => entry.number === 1491)?.seat_substitutions).toEqual([
    { seat: 'gatekeeper', configured: 'pi google-ai-ultra/gemini-4-neon high', used: 'codex gpt-6.2-sol', reason },
  ]);
});

test('projectBoard projects optional decisions from parent comments (#3797)', async () => {
  const decisionComment = comment([
    'repo-harness decision',
    'Re: parent',
    'Decision: Keep #1476 held',
    'Why: avoids write overlap with #1475',
    'Applies to: #1476',
  ].join('\n'), '2026-11-02T22:05:00Z');

  const withoutExtras = await replay();
  expect('decisions' in withoutExtras).toBe(false);

  const populated = await replay({
    parent: (data) => { data.repository.issue.comments.nodes.push(decisionComment); },
  });
  expect(decodeBoard(JSON.parse(JSON.stringify(populated)))).toEqual(populated);
  expect(populated.decisions).toEqual([{
    url: decisionComment.url,
    created_at: decisionComment.createdAt,
    re: 'parent',
    decision: 'Keep #1476 held',
    why: 'avoids write overlap with #1475',
    applies_to: [1476],
  }]);

  const unsafeAppliesToBody = [
    'repo-harness decision',
    'Re: parent',
    'Decision: Ignore unsafe issue numbers',
    'Why: exceeds Number.MAX_SAFE_INTEGER',
    'Applies to: #9007199254740992',
  ].join('\n');
  const unsafeDecisionComment = comment(unsafeAppliesToBody, '2026-11-02T22:15:00Z');
  expect(parseDecisionComment({
    url: unsafeDecisionComment.url as string,
    created_at: unsafeDecisionComment.createdAt as string,
    author_association: 'OWNER',
    body: unsafeAppliesToBody,
  })).toBeNull();
  const withUnsafeDecision = await replay({
    parent: (data) => { data.repository.issue.comments.nodes.push(unsafeDecisionComment); },
  });
  expect('decisions' in withUnsafeDecision).toBe(false);
  expect(decodeBoard(JSON.parse(JSON.stringify(withUnsafeDecision)))).toEqual(withUnsafeDecision);
});

test('plan revision: the ordinal of the newest plan comment among the write-access plan comments of every parent comment page', async () => {
  const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [], holds: [], seat_limits: { worker: 3 } };
  const plan = (at: string, body = `repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\`\n`) => comment(body, at);
  const revision = async (nodes: Json[], older?: Json[][]) => {
    const board = await replay({ parent: (data) => { data.repository.issue.comments = { pageInfo: { hasPreviousPage: false }, nodes }; }, comments: older && { older } });
    return board.plan.status === 'observed' ? board.plan.revision : board.plan.status;
  };
  const [first, second, third] = [plan('2026-11-01T00:00:00Z'), plan('2026-11-02T00:00:00Z'), plan('2026-11-03T00:00:00Z')];
  const invalid = plan('2026-11-01T12:00:00Z', 'repo-harness plan\n\nno block');
  const request = { ...plan('2026-11-04T00:00:00Z'), authorAssociation: 'NONE' };
  expect([
    await revision([first]), await revision([first, second, third]), await revision([first, invalid, third]), await revision([first, second, request]),
    await revision([third], [[second], [first]]), await revision([], [[first]]), await revision([first, invalid]), await revision([]),
  ]).toEqual([1, 3, 3, 2, 3, 1, 'unavailable', 'absent']);
});

const POLICY_ON = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"publication":{"acceptance_merge":"on"}}').toString('base64') }) };

/** An I2 path that is no auto-pilot owner-park path: it makes #1491 a dual-review head without a park (#3885). */
const DUAL_PATH = 'src/effects/board/closeout.ts';

/** #1491 (closes #1475) is accepted by record, green and ready; the plan orders #1475 first and #1475 is tier:medium. `dual` adds `DUAL_PATH` to #1491. */
function mergeReplay(edit: { parent?: (data: Json) => void; pulls?: (data: Json) => void; order?: (number | number[])[]; holds?: Json[]; dual?: boolean } = {}, options: Replay = {}): Replay {
  return {
    policy: POLICY_ON,
    ...options,
    ...(edit.dual === true ? { owners: (results: Json[]) => {
      options.owners?.(results);
      results.push({ path: DUAL_PATH, matched: false, ambiguous: false, owningCapabilityId: null });
    } } : {}),
    parent: (data) => {
      const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: edit.order ?? [1475, 1479], holds: edit.holds ?? [], seat_limits: { worker: 4 } };
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``, '2026-11-02T22:00:00Z'));
      issueNode(data, 1475).labels.nodes.push({ name: 'tier:medium' });
      if (edit.dual === true) issueNode(data, 1475).body += `\n\nAlso changes \`${DUAL_PATH}\`.\n`;
      edit.parent?.(data);
    },
    pulls: (data) => {
      // The Medium rule needs a claimed different-family PASS row of the head; the recorded #1491 record has no claim.
      const { pr1491 } = data.repository;
      const receipt: ReviewPublishReceipt = { protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: pr1491.headRefOid, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null }, verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewed.', findings: [] };
      pr1491.comments.nodes.push(comment(renderAcceptanceRecord(receipt), '2026-11-02T21:02:00Z'));
      if (edit.dual === true) {
        pr1491.files.nodes.push({ path: DUAL_PATH, additions: 1, deletions: 0 });
        pr1491.files.totalCount += 1;
      }
      edit.pulls?.(data);
    },
  };
}

async function mergeReason(edit: Parameters<typeof mergeReplay>[0] = {}, options: Replay = {}, pr = 1491): Promise<string> {
  const decision = boardMergeDecisions(await replay(mergeReplay(edit, options))).find(entry => entry.pr === pr)!;
  return decision.eligible ? 'eligible' : decision.reason;
}

test('board merge: an accepted, green, ready PR first in plan order is eligible, and the merge pins its head and base', async () => {
  const board = await replay(mergeReplay());
  const pr = board.pull_requests.find(entry => entry.number === 1491)!;
  const calls: Json[] = [];
  const merge = (input: Json) => { calls.push(input); return { exit_code: 0, document: { ok: true } } as never; };
  const merged = await runBoardMerge({ ...replayInput(mergeReplay()), pr: null, dry_run: false, merge });
  expect([merged.target, merged.exit_code]).toEqual([1491, 0]);
  expect(calls.map(call => [call.pr_number, call.expected_head_sha, call.expected_base_sha, call.provider_repository_id, call.repository]))
    .toEqual([[1491, pr.head_sha, pr.base_sha, '1186405141', 'Ancienttwo/repo-harness']]);
  const dry = await runBoardMerge({ ...replayInput(mergeReplay()), pr: 1491, dry_run: true, merge });
  const refused = await runBoardMerge({ ...replayInput(mergeReplay()), pr: 1494, dry_run: false, merge });
  expect([dry.target, dry.exit_code, refused.target, refused.exit_code, calls.length]).toEqual([1491, 0, null, 4, 1]);
});

test('board can-merge reports the regular single-PR verdict including required artifact evidence', async () => {
  const read = boardMergeModule.readBoardMergeDecision;
  const readiness = recordedReadinessGh(() => false);
  const evidence = (options: Replay, generated = false): BoardCollectInput => {
    const input = replayInput(options);
    return { ...input, readiness: undefined, gh_runner: args => {
      if (args[0] !== 'api' || args.some(arg => ['POST', 'DELETE', 'PATCH', 'PUT'].includes(arg) || /query=\s*mutation/u.test(arg))) {
        throw new Error('unexpected write');
      }
      if (args.at(-1) !== 'github.com') return input.gh_runner!(args);
      if (generated && args[1]?.includes('/contents/.ai/harness/policy.json')) {
        const policy = { publication: { generated_artifacts: { paths: ['gen.txt'], command: 'sh regen.sh', timeout_ms: 1000 } } };
        return { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64',
          content: Buffer.from(JSON.stringify(policy)).toString('base64') }) };
      }
      return readiness(args);
    } };
  };
  const accepted = evidence(mergeReplay());
  expect(await read(accepted, 1491)).toEqual({ pr: 1491, eligible: true });
  expect(await read(accepted, 1494)).toEqual(boardMergeDecisions(await collectBoard(accepted)).find(entry => entry.pr === 1494));
  expect(await read(evidence(mergeReplay({}, { policy: POLICY_OFF })), 1491)).toMatchObject({ eligible: false, reason: 'acceptance_merge_off' });
  expect(await read(accepted, 1500)).toBeUndefined();
  // The recorded commits do not exist in the disposable directory. Both reads must report the same artifact blocker.
  const generated = evidence(mergeReplay(), true);
  const dry = await runBoardMerge({ ...generated, pr: 1491, dry_run: true });
  const verdict = await read(generated, 1491);
  expect(verdict).toEqual(dry.decisions.find(entry => entry.pr === 1491));
  expect(verdict).toMatchObject({ eligible: false, reason: 'not_ready', detail: expect.stringContaining('generated_artifacts_unavailable') });

  const held = mergeReplay({ holds: [{ issue: 1475, reason: '界'.repeat(4096) }] });
  const readSpy = spyOn(boardMergeModule, 'readBoardMergeDecision').mockImplementation(async ({ parent }, pr) => {
    expect(parent).toBe(1474);
    return await read(evidence(held), pr);
  });
  let stdout = '';
  let stderr = '';
  const out = spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  const previous = process.exitCode;
  try {
    const run = (...args: string[]) => buildBoardCommand(boardHostPorts())
      .parseAsync(['can-merge', ...args, '--json'], { from: 'user' });
    await run('--parent', '1474', '--pr', '1491');
    expect(process.exitCode).toBe(4);
    expect(JSON.parse(stdout)).toMatchObject({ pr: 1491, eligible: false, reason: 'plan_hold', detail_truncated: true });
    expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(BOARD_JUDGMENT_OUTPUT['board can-merge'].max_bytes);
    await run('--parent', '1474', '--pr', '9007199254740993');
    expect(JSON.parse(stderr).error).toBe('invalid_pr');
    stderr = '';
    await run('--pr', '1491');
    expect(JSON.parse(stderr).error).toBe('invalid_parent');
    expect(readSpy).toHaveBeenCalledTimes(1);
    stdout = stderr = '';
    readSpy.mockImplementationOnce(() => { throw new Error('private evidence'); });
    await run('--parent', '1474', '--pr', '1491');
    expect([process.exitCode, stdout, JSON.parse(stderr).error]).toEqual([1, '', 'board_read_failed']);
    expect(stderr).not.toContain('private evidence');
  } finally {
    readSpy.mockRestore();
    out.mockRestore();
    err.mockRestore();
    process.exitCode = previous ?? 0;
  }
});

describe('board required check: the contexts come from the base protection (#2264)', () => {
  const renamed = (data: Json) => {
    for (const check of data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) if (check.name === 'Required / CI') check.name = 'Build';
  };
  const build = (base: string) => ({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: base === 'main' ? ['Build'] : ['Required / CI'] } }) });

  test('a base that requires one context with another name and a passed run gives success and no required_check merge reason', async () => {
    const board = await replay(mergeReplay({ pulls: renamed }, { protection: build }));
    expect(board.pull_requests.find(pr => pr.number === 1491)!.required_check).toMatchObject({ status: 'success' });
    expect(await mergeReason({ pulls: renamed }, { protection: build })).toBe('eligible');
  });

  test('the check joins every required context: each name keeps the reports that gh pr checks keeps, and the merge detail names each context that is not success', async () => {
    const two = (base: string) => ({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: base === 'main' ? ['Required / CI', 'Lint'] : ['Required / CI'] } }) });
    // A check run of `Lint` started at minute `at`, completed one minute later; a commit status of `Lint` created at minute `at`.
    const time = (minute: number) => `2026-11-02T21:${String(minute).padStart(2, '0')}:00Z`;
    const run = (conclusion: string | null, at: number, workflow = 'CI', event = 'pull_request', runName?: string) => ({ name: 'Lint', status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
      startedAt: time(at), completedAt: conclusion === null ? null : time(at + 1), detailsUrl: null, checkSuite: { workflowRun: { event, runName, workflow: { name: workflow } } } });
    const status = (state: string, at: number) => ({ context: 'Lint', state, targetUrl: null, createdAt: time(at) });
    const lint = (reports: readonly Json[]) => (data: Json) => { data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(...reports); };
    const decision = async (reports: readonly Json[]) => boardMergeDecisions(await replay(mergeReplay({ pulls: lint(reports) }, { protection: two }))).find(entry => entry.pr === 1491)!;
    const cases: readonly (readonly [readonly Json[], string])[] = [
      [[], 'Lint is missing'],
      [[run(null, 20)], 'Lint is pending'],
      [[run('FAILURE', 20)], 'Lint is failure'],
      [[run('SUCCESS', 20)], 'eligible'],
      // The same workflow and event: the newer run replaces the older one.
      [[run('FAILURE', 20), run('SUCCESS', 30)], 'eligible'],
      // #3902: a draft run and a ready run of one workflow have different run names (`run-name`); the newer run still replaces the older one.
      [[run('FAILURE', 20, 'CI', 'pull_request', 'CI (draft-fast)'), run('SUCCESS', 30, 'CI', 'pull_request', 'CI (full)')], 'eligible'],
      // One name from two workflows: both stay.
      [[run('SUCCESS', 30), run('FAILURE', 20, 'Nightly')], 'Lint is failure'],
      [[run('SUCCESS', 30), run('FAILURE', 20, 'CI', 'push')], 'Lint is failure'],
      // A check run and a commit status of one name both stay: a newer passing run does not hide an older failing status.
      [[status('FAILURE', 20), run('SUCCESS', 30)], 'Lint is failure'],
      [[status('PENDING', 20), run('SUCCESS', 30)], 'Lint is pending'],
      [[status('FAILURE', 20), status('SUCCESS', 25), run('SUCCESS', 30)], 'eligible'],
    ];
    expect((await Promise.all(cases.map(([reports]) => decision(reports)))).map(entry => (entry.eligible ? 'eligible' : entry.detail))).toEqual(cases.map(([, expected]) => expected));
    const failed = (await replay(mergeReplay({ pulls: lint([run('FAILURE', 19)]) }, { protection: two }))).pull_requests.find(pr => pr.number === 1491)!.required_check;
    expect(failed).toMatchObject({ status: 'failure', completed_at: '2026-11-02T21:20:00Z', contexts: [{ name: 'Required / CI', status: 'success' }, { name: 'Lint', status: 'failure' }] });
  });

  test('a failed protection read or a base with no context list is unavailable, with no default name', async () => {
    const protection = (answer: GhAnswer) => () => answer;
    const check = async (answer: GhAnswer) => (await replay(mergeReplay({}, { protection: protection(answer) }))).pull_requests.find(pr => pr.number === 1491)!.required_check;
    expect(await check({ status: 1, stdout: '{"message":"Branch not protected","status":"404"}', stderr: 'gh: Branch not protected (HTTP 404)' }))
      .toEqual({ status: 'unavailable', reason: 'gh api --hostname failed: gh: Branch not protected (HTTP 404)' });
    const enobufs = { status: null, stdout: '', error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) } as unknown as GhAnswer;
    expect(await check(enobufs)).toEqual({ status: 'unavailable', reason: `gh api --hostname printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit` });
    expect(await check({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: [] } }) }))
      .toEqual({ status: 'unavailable', reason: 'the protection of main requires no status check context list' });
    const decision = boardMergeDecisions(await replay(mergeReplay({}, { protection: protection({ status: 0, stdout: '{}' }) }))).find(entry => entry.pr === 1491)!;
    expect(decision).toMatchObject({ eligible: false, reason: 'required_check', detail: 'required contexts unavailable: the protection of main requires no status check context list' });
  });
});

describe('board retro (#3205): the read-only projection of the lifecycle index and GitHub', () => {
  const REPOSITORY_ID = 1186405141;
  // Every gh read of the retro; the fake refuses any other call, so a write would fail the command.
  const RETRO_GH = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('fs');
const dir = process.env.RETRO_GH;
const boardGraphqlFixture = ${boardGraphqlFixture.toString()};
const boardGraphqlPullFixture = ${boardGraphqlPullFixture.toString()};
const boardRestFixture = ${boardRestFixture.toString()};
const boardRestPullFixture = ${boardRestPullFixture.toString()};
const args = process.argv.slice(2);
appendFileSync(dir + '/calls.jsonl', JSON.stringify(args) + '\\n');
const out = name => process.stdout.write(readFileSync(dir + '/' + name, 'utf8'));
if (args[0] === 'repo' && args[1] === 'view') out('repo.json');
else if (args[0] === 'pr' && args[1] === 'list') out('prs.json');
else if (args[0] === 'issue' && args[1] === 'list') out('issues.json');
else if (args.some(arg => arg.includes('/actions/runs?branch=feat%2F1479-notify-relay&event=pull_request'))) {
  const url = new URL(args.at(-1), 'https://api.github.com/');
  const range = url.searchParams.get('created');
  const runs = JSON.parse(readFileSync(dir + '/runs.json', 'utf8')).filter(run => {
    if (range === null) return true;
    const [from, to] = range.split('..');
    return run.created_at >= from && run.created_at <= to;
  });
  console.log(JSON.stringify({ total_count: runs.length, workflow_runs: runs.slice(0, Number(url.searchParams.get('per_page'))) }));
}
else {
  const parentDoc = [JSON.parse(readFileSync(dir + '/parent.json', 'utf8'))];
  const pullsDoc = JSON.parse(readFileSync(dir + '/pulls.json', 'utf8')).data.repository;
  const answer = boardGraphqlFixture(args, parentDoc, [], pullsDoc)
    ?? boardGraphqlPullFixture(args, pullsDoc)
    ?? boardRestFixture(args, parentDoc)
    ?? boardRestPullFixture(args, pullsDoc);
  if (answer === undefined) process.exit(2);
  process.stdout.write(answer.stdout);
}
`;
  const run_ = (id: number, conclusion: string | null, created: string, updated: string) =>
    ({ id, name: 'Required / CI', status: 'completed', conclusion, created_at: created, run_started_at: created, updated_at: updated, html_url: `https://github.com/x/y/actions/runs/${id}` });
  const at = (time: string) => ({ protocol: 'repo-harness.lifecycle-event/v1', at: time, repository_id: REPOSITORY_ID });
  const seat = { kind: 'seat.lifecycle', seat: 'worker-astra-medium', terminal: 't9', issues: [1479], pr: null, model: null, duration_ms: null, transcript_path: null };
  const EVENTS = [
    { ...at('2026-11-02T19:00:00.000Z'), ...seat, phase: 'launch' },
    { ...at('2026-11-02T21:30:00.000Z'), ...seat, phase: 'reset', model: 'opus', duration_ms: 3_600_000, transcript_path: '/tmp/retro/session.jsonl' },
    { ...at('2026-11-02T21:20:00.000Z'), kind: 'cli.friction', command: 'board_review', issue: null, pr: 1494, error_code: 'acceptance_unknown', blocker_codes: [] },
    { ...at('2026-11-02T22:10:00.000Z'), kind: 'worktree.hook_summary', worktree_id: 'wt-1479', pr: 1494, branch: 'feat/1479-notify-relay', counts_by_code: { 'PreToolUse.guard.blocked': 2, 'PreToolUse.guard.ok': 5 } },
    // Another parent's issue: outside the --parent scope.
    { ...at('2026-11-02T21:00:00.000Z'), kind: 'cli.friction', command: 'board_dispatch', issue: 9999, pr: null, error_code: 'no_route', blocker_codes: [] },
  ];

  /** A reused branch with three runs during PR #1494, a full page from earlier PRs, and one run after the merge. */
  function retro(
    args: readonly string[],
    index: readonly unknown[] | null,
    additionalRuns = 0,
    customPrRuns?: readonly Record<string, unknown>[],
    extraComments: readonly ReturnType<typeof comment>[] = [],
  ) {
    const root = tmpWorkspace('board-retro'); roots.push(root);
    const home = join(root, 'rh-home');
    const gh = join(root, 'gh'); mkdirSync(gh);
    writeFileSync(join(gh, 'gh'), RETRO_GH); chmodSync(join(gh, 'gh'), 0o755);
    const parent = JSON.parse(fixture('parent-1474.graphql.json'));
    issueNode(parent.data, 1479).state = 'CLOSED';
    const pulls = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    Object.assign(pulls.data.repository.pr1494, { state: 'MERGED', isDraft: false, mergedAt: '2026-11-02T22:00:00Z', created_at: '2026-11-02T19:30:00Z' });
    pulls.data.repository.pr1494.comments.nodes.unshift(comment('repo-harness review start\nSeat: gatekeeper', '2026-11-02T21:10:00Z'));
    pulls.data.repository.pr1494.comments.nodes.push(...extraComments);
    const defaultRuns = [
      run_(11, 'failure', '2026-11-02T20:00:00Z', '2026-11-02T20:10:00Z'),
      run_(14, 'cancelled', '2026-11-02T20:15:00Z', '2026-11-02T20:20:00Z'),
      run_(12, 'success', '2026-11-02T20:30:00Z', '2026-11-02T20:45:00Z'),
    ];
    const files: Record<string, unknown> = {
      'repo.json': { nameWithOwner: 'Ancienttwo/repo-harness' }, 'parent.json': parent, 'pulls.json': pulls,
      'prs.json': [{ number: 1494 }], 'issues.json': [{ number: 1479 }, { number: 1480 }],
      // Run 14 was cancelled by a newer push: it counts as a run, not as a failure.
      'runs.json': [...(customPrRuns ?? defaultRuns), run_(13, 'success', '2026-11-02T22:30:00Z', '2026-11-02T22:40:00Z'),
        ...Array.from({ length: 100 }, (_, i) => run_(100 + i, 'failure', '2026-11-02T19:29:59Z', '2026-11-02T19:40:00Z')),
        ...Array.from({ length: additionalRuns }, (_, i) => run_(200 + i, 'success', '2026-11-02T21:00:00Z', '2026-11-02T21:10:00Z'))],
    };
    for (const [name, value] of Object.entries(files)) writeFileSync(join(gh, name), JSON.stringify(value));
    if (index !== null) {
      mkdirSync(join(home, 'lifecycle'), { recursive: true });
      writeFileSync(join(home, `lifecycle/${REPOSITORY_ID}.jsonl`), index.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
    }
    const result = run(process.execPath, [join(import.meta.dir, '../src/cli/index.ts'), 'board', 'retro', ...args], root,
      { HOME: root, REPO_HARNESS_HOME: home, REPO_HARNESS_GH_BIN: join(gh, 'gh'), RETRO_GH: gh });
    const calls = readFileSync(join(gh, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    return { result, calls };
  }

  test('--parent joins the merged pull requests, their runs and comments with the index events of the parent', () => {
    const { result, calls } = retro(['--parent', '1474', '--json'], EVENTS);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({
      protocol: 'repo-harness.board-retro/v1', repository_id: REPOSITORY_ID, scope: { parent: 1474 },
      closed_issues: 1, merged_prs: 1, consolidation_ratio: 1, issues_per_merged_pr: 1, ci_runs_per_pr: 3, full_ci_runs_per_pr: 3, draft_fast_runs_per_pr: 0,
      post_review_failure_rate: null, pr_ci_runs: [{ pr: 1494, full_ci_runs: 3, draft_fast_runs: 0 }], review_rounds_per_pr: 2, comments_truncated: [],
      ci_jobs_per_closed_issue: { status: 'unavailable', reason: 'run_job_counts_unavailable' },
      weekly_revert_count: { status: 'unavailable', reason: 'no_revert_source' },
      owner_touch_count: { status: 'unavailable', reason: 'no_owner_touch_source' },
      spawned_issues_per_pr: { status: 'unavailable', reason: 'no_spawn_link' },
      p1_fixed: { status: 'unavailable', reason: 'record_findings_have_no_severity' },
      p1_downgraded_by_jd: { status: 'unavailable', reason: 'disposition_counts_records_not_findings' },
      top_failing_checks: [{ name: 'Required / CI', failures: 1, run_ids: [11] }],
      top_friction_codes: [{ code: 'PreToolUse.guard.blocked', count: 2 }, { code: 'acceptance_unknown', count: 1 }],
    });
    // write: launch 19:00 to first run 20:00; ci: 5, 10 and 15 min; review_wait: run end 20:45 to start 21:10;
    // review_run: start 21:10:00 to the records at 21:10:40 and 21:11:11; merge_wait: record 21:11:11 to the merge at 22:00.
    expect(document.phase_median_ms).toEqual({ write: { median_ms: 3_600_000, n: 1 }, ci: { median_ms: 600_000, n: 3 }, review_wait: { median_ms: 1_500_000, n: 1 },
      review_run: { median_ms: 40_000, n: 2 }, merge_wait: { median_ms: 2_929_000, n: 1 } });
    const clues = { pr: 1494, seat: null, error_codes: ['PreToolUse.guard.blocked', 'acceptance_unknown'], comment_ids: ['6588547691', '6588557915'], run_ids: [11], transcript_paths: ['/tmp/retro/session.jsonl'] };
    expect(document.outliers).toEqual([
      { metric: 'wall_clock_ms', value: 10_800_000, ...clues }, { metric: 'ci_runs', value: 3, ...clues }, { metric: 'friction_count', value: 3, ...clues },
      { metric: 'seat_duration_ms', value: 3_600_000, pr: null, seat: 'worker-astra-medium', error_codes: [], comment_ids: [], run_ids: [], transcript_paths: ['/tmp/retro/session.jsonl'] },
    ]);
    expect(result.stdout).not.toContain('https://');
    expect(calls.every(args => args[0] === 'api' || (args[0] === 'repo' && args[1] === 'view'))).toBe(true);
  });

  test('--since reads the merged pull requests and closed issues of the window and the index events since its start', () => {
    const { result, calls } = retro(['--since', '14d', '--json'], EVENTS);
    expect(result.status).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document.scope.since).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(calls.find(args => args[0] === 'pr')).toEqual(['pr', 'list', '--state', 'merged', '--search', `merged:>=${document.scope.since}`, '--json', 'number', '--limit', '501']);
    // The recorded events of 2026-11-02 are older than any window that ends now.
    // PR #1494 body has `Refs #1474` and `Closes #1479`; issues_per_merged_pr counts only in-scope closed `Closes` (#1479), not `Refs #1474`.
    expect([document.closed_issues, document.merged_prs, document.consolidation_ratio, document.issues_per_merged_pr, document.top_friction_codes, document.phase_median_ms.write])
      .toEqual([2, 1, 2, 1, [], { median_ms: null, n: 0 }]);
  });

  test('reports full CI runs separately from draft fast runs per merged PR, post-review failure rate, and excludes test-budget runs from pr_ci_runs while keeping legacy run totals (#3825)', () => {
    const customRuns = [
      { ...run_(31, 'failure', '2026-11-02T19:45:00Z', '2026-11-02T19:48:00Z'), name: 'CI (draft-fast)', display_title: 'CI (draft-fast)', path: '.github/workflows/ci.yml' },
      { ...run_(32, 'failure', '2026-11-02T20:00:00Z', '2026-11-02T20:03:00Z'), name: 'CI (draft-fast)', display_title: 'CI (draft-fast)', path: '.github/workflows/ci.yml' },
      { ...run_(33, 'success', '2026-11-02T21:15:00Z', '2026-11-02T21:40:00Z'), name: 'CI (full)', display_title: 'CI (full)', path: '.github/workflows/ci.yml' },
      { ...run_(34, 'failure', '2026-11-02T21:16:00Z', '2026-11-02T21:18:00Z'), name: 'Test budget', display_title: 'PR title', path: '.github/workflows/test-budget.yml' },
    ];
    const passRecord = comment(
      'repo-harness acceptance record\nSeat: gatekeeper\n\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 2 | gatekeeper | e15f6930741fc71954090b9e44ec0924c1c6fdde | PASS |',
      '2026-11-02T21:11:30Z',
    );
    const noPass = retro(['--parent', '1474', '--json'], EVENTS, 0, customRuns);
    expect([noPass.result.status, JSON.parse(noPass.result.stdout).post_review_failure_rate]).toEqual([0, null]);

    const { result } = retro(['--parent', '1474', '--json'], EVENTS, 0, customRuns, [passRecord]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document).toMatchObject({
      merged_prs: 1,
      ci_runs_per_pr: 4,
      full_ci_runs_per_pr: 1,
      draft_fast_runs_per_pr: 2,
      post_review_failure_rate: 0,
      pr_ci_runs: [{ pr: 1494, full_ci_runs: 1, draft_fast_runs: 2 }],
      top_failing_checks: expect.arrayContaining([{ name: 'Test budget', failures: 1, run_ids: [34] }]),
    });

    // Post-review failure rate counts completed non-cancelled full CI runs after the first PASS record (ignoring cancelled, draft-fast, and non-CI runs): 1/2 = 0.5.
    const withPostReviewFail = retro(['--parent', '1474', '--json'], EVENTS, 0, [
      ...customRuns.slice(0, 2),
      { ...run_(35, 'failure', '2026-11-02T21:12:00Z', '2026-11-02T21:13:00Z'), name: 'CI (full)', display_title: 'CI (full)', path: '.github/workflows/ci.yml' },
      { ...run_(36, 'cancelled', '2026-11-02T21:14:00Z', '2026-11-02T21:14:30Z'), name: 'CI (full)', display_title: 'CI (full)', path: '.github/workflows/ci.yml' },
      { ...run_(37, 'failure', '2026-11-02T21:14:30Z', '2026-11-02T21:14:45Z'), name: 'CI (draft-fast)', display_title: 'CI (draft-fast)', path: '.github/workflows/ci.yml' },
      customRuns[2]!,
      customRuns[3]!,
    ], [passRecord]);
    expect(withPostReviewFail.result.status).toBe(0);
    expect(JSON.parse(withPostReviewFail.result.stdout)).toMatchObject({
      ci_runs_per_pr: 7,
      full_ci_runs_per_pr: 3,
      draft_fast_runs_per_pr: 3,
      post_review_failure_rate: 0.5,
    });
  });

  test('a PR with more than one page of its own runs ends the retro with no document', () => {
    const { result } = retro(['--parent', '1474', '--json'], EVENTS, 98);
    expect([result.status, result.stdout]).toEqual([1, '']);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, error: 'BoardCollectError', message: 'PR #1494 has more than 100 Actions runs' });
  });

  test('a missing index, or a line that the I1 gate refuses, ends the retro with no document', () => {
    const missing = retro(['--parent', '1474', '--json'], null).result;
    expect([missing.status, missing.stdout]).toEqual([1, '']);
    expect(JSON.parse(missing.stderr)).toMatchObject({ ok: false, error: 'BoardCollectError', message: expect.stringContaining('cannot be read') });
    const leaked = { ...EVENTS[2], error_code: 'gh failed: token ghp_abc' };
    for (const line of [leaked, 'not json', { ...EVENTS[0], repository_id: 7 }]) {
      const refused = retro(['--parent', '1474', '--json'], [EVENTS[0], line]).result;
      expect([refused.status, refused.stdout]).toEqual([1, '']);
      expect(JSON.parse(refused.stderr).message).toContain(`line 2 is not a lifecycle event of repository ${REPOSITORY_ID}`);
    }
  });
});

test('collectBoard reads closed-issue bodies only for open non-Low unaccepted PRs and fails closed on high-risk paths when unavailable', async () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const validPlanBlock = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: [], seat_limits: { worker: 4 } };
  const issueCalls: number[] = [];
  const highRiskPath = 'deploy/sql/0001_init.sql';
  const input = replayInput({
    parent: (data) => {
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(validPlanBlock)}\n\`\`\``, '2026-11-02T22:00:00Z'));
      issueNode(data, 1475).labels.nodes.push({ name: 'tier:medium' });
      issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' });
      issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' });
      issueNode(data, 1476).comments.nodes.push(comment('repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1476-sessions-herdr-core\nModel: claude-opus-5-5', '2026-11-02T20:00:00Z'));
    },
    pulls: (data) => {
      const { pr1491, pr1494, pr1499 } = data.repository;
      const claimAt = '2026-11-02T21:00:00Z';
      const receipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: pr1491.headRefOid, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' },
        verdict: 'PASS', model_relation: 'different-family', summary: 'Passed.', findings: [],
      };
      pr1491.comments.nodes = [
        comment(renderAcceptanceRecord(receipt, undefined, 'gatekeeper'), '2026-11-02T21:01:00Z'),
      ];
      asSmallFix(pr1494);
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [green];
      pr1499.isDraft = false;
      pr1499.changedFiles = 1;
      // High-list path keeps #1499 non-Low and unaccepted so collectBoard reads #1476's body.
      pr1499.files = { totalCount: 1, nodes: [{ path: highRiskPath, additions: 20, deletions: 0 }] };
      pr1499.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [green];
      pr1499.comments.nodes = [];
    },
    owners: (results) => {
      if (!results.some((entry: Json) => entry.path === highRiskPath)) {
        results.push({ path: highRiskPath, matched: false, ambiguous: false, owningCapabilityId: null });
      }
    },
  });
  const baseGh = input.gh_runner!;
  const trackingGh = (issueAnswer: (number: number) => GhAnswer): BoardCollectInput['gh_runner'] => (args) => {
    const match = /^repos\/Ancienttwo\/repo-harness\/issues\/(\d+)$/u.exec(args.at(-1) ?? '');
    if (match !== null && Number(match[1]) !== input.parent) {
      const num = Number(match[1]);
      issueCalls.push(num);
      return issueAnswer(num);
    }
    return baseGh(args);
  };
  const boardOk = await collectBoard({
    ...input,
    gh_runner: trackingGh(num => ({ status: 0, stdout: JSON.stringify({ number: num, body: `## Do\nUpdate \`${highRiskPath}\`.\n## Acceptance\n- Must pass.`, labels: [] }) })),
  });
  // Only #1476 (closed by open non-Low unaccepted #1499) is read; accepted #1491 (#1475), Low #1494 (#1479), and merged #1462 (#1460) are skipped.
  expect(issueCalls).toEqual([1476]);
  expect(boardOk.issue_bodies?.['1476']).toMatchObject({ status: 'observed', body: `## Do\nUpdate \`${highRiskPath}\`.\n## Acceptance\n- Must pass.` });
  const commentsMap = new Map([[1499, { truncated: false, comments: [] }]]);
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  // Missing ## Acceptance check does not block review when the high-risk path is named in the issue body.
  expect(planReview({ board: boardOk, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'start' });

  const boardUnavailable = await collectBoard({
    ...input,
    gh_runner: trackingGh(() => ({ status: 1, stdout: '', stderr: 'gh: HTTP 500' })),
  });
  expect(boardUnavailable.issue_bodies?.['1476']).toMatchObject({ status: 'unavailable' });
  // Unavailable linked issue body fails closed with evidence_unavailable when the PR touches a high-risk path.
  expect(planReview({ board: boardUnavailable, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'evidence_unavailable' });
});

test('101-file PR paginates files + additions in both manual and auto-pilot modes, allows ordinary cross-module edits, and fails closed on page-2 high-risk paths, page-2 read failure, or invalid review.i3_paths', async () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const validPlanBlock = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: [], seat_limits: { worker: 4 } };
  const filler = Array.from({ length: 100 }, (_, i) => `src/core/board/filler-${i}.ts`);
  const page2File = 'src/effects/terminal/unlisted-mod.ts';
  const highRiskPage2File = 'src/cli/installer/uninstall.ts';
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const ownerEntry = (path: string, capability: string) => ({
    path,
    matched: true,
    ambiguous: false,
    stableId: capability === 'capability.organization.board' ? 'component.board.core' : 'component.task-agent-host.primary',
    kind: 'component',
    name: capability === 'capability.organization.board' ? 'Board (core)' : 'Task Agent Host',
    owningCapabilityId: capability,
    source: { include: [path] },
  });

  const build101Input = (tailPath: string, autopilot?: typeof AUTOPILOT_ON, policy?: GhAnswer) => {
    const all101 = [...filler, tailPath];
    const input = replayInput({
      ...(autopilot ?? {}),
      ...(policy === undefined ? {} : { policy }),
      parent: (data) => {
        data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(validPlanBlock)}\n\`\`\``, '2026-11-02T22:00:00Z'));
        const issue = issueNode(data, 1475);
        issue.labels.nodes = [{ name: 'tier:medium' }, { name: 'module:capability.organization.board' }];
        issue.comments.nodes.push(comment('repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nModel: claude-opus-5-5', '2026-11-02T20:00:00Z'));
      },
      pulls: (data) => {
        const { pr1491 } = data.repository;
        pr1491.isDraft = false;
        pr1491.changedFiles = all101.length;
        pr1491.files = { totalCount: all101.length, nodes: all101.slice(0, 100).map(path => ({ path, additions: 1, deletions: 0 })) };
        pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [green];
        pr1491.comments.nodes = [];
      },
      owners: (results) => {
        for (const path of filler) results.push(ownerEntry(path, 'capability.organization.board'));
        results.push(ownerEntry(tailPath, tailPath === highRiskPage2File ? 'capability.organization.board' : 'capability.runtime-harness.task-agent-host'));
      },
    });
    return { input, all101 };
  };

  for (const autopilot of [undefined, AUTOPILOT_ON] as const) {
    for (const tailPath of [page2File, highRiskPage2File]) {
      const { input, all101 } = build101Input(tailPath, autopilot);
      const baseGh = input.gh_runner!;
      const collected = await collectBoard({
        ...input,
        gh_runner: (args) => {
          const match = /\/pulls\/1491\/files\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
          if (match === null) return baseGh(args);
          const size = Number(match[1]), pageNum = Number(match[2]);
          return {
            status: 0,
            stdout: JSON.stringify(all101.slice((pageNum - 1) * size, pageNum * size).map(filename => ({ filename, status: 'modified', additions: 5 }))),
          };
        },
      });
      const pr1491 = collected.pull_requests.find(entry => entry.number === 1491)!;
      expect(pr1491.files).toHaveLength(101);
      expect(pr1491.file_additions?.[tailPath]).toBe(5);
      const decision = planReview({
        board: collected,
        comments: new Map([[1491, { truncated: false, comments: [] }]]),
        gatekeeper: gkRoute,
        reviewer: DEFAULT_SEATS_CONFIG.reviewer,
      }).find(entry => entry.pr === 1491)!;
      expect(decision).toMatchObject(
        tailPath === highRiskPage2File
          ? { action: 'skip', reason: 'scope_growth' }
          : { action: 'skip', reason: 'accepted' },
      );
    }

    const { input: failedInput, all101 } = build101Input(page2File, autopilot);
    const failedBaseGh = failedInput.gh_runner!;
    const failedBoard = await collectBoard({
      ...failedInput,
      gh_runner: (args) => {
        const match = /\/pulls\/1491\/files\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
        if (match === null) return failedBaseGh(args);
        const size = Number(match[1]), pageNum = Number(match[2]);
        if (pageNum === 2) return { status: 1, stdout: '', stderr: 'gh: HTTP 500' };
        return {
          status: 0,
          stdout: JSON.stringify(all101.slice((pageNum - 1) * size, pageNum * size).map(filename => ({ filename, status: 'modified', additions: 5 }))),
        };
      },
    });
    expect(failedBoard.pull_requests.find(entry => entry.number === 1491)?.files).toBeNull();
    expect(planReview({
      board: failedBoard,
      comments: new Map([[1491, { truncated: false, comments: [] }]]),
      gatekeeper: gkRoute,
      reviewer: DEFAULT_SEATS_CONFIG.reviewer,
    }).find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'evidence_unavailable' });
  }

  const invalidI3Policy: GhAnswer = {
    status: 0,
    stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"review":{"i3_paths":["../escape"]}}').toString('base64') }),
  };
  const { input: invalidPolicyInput, all101: files101 } = build101Input('src/core/board/in-module-101.ts', undefined, invalidI3Policy);
  const invalidBaseGh = invalidPolicyInput.gh_runner!;
  const invalidPolicyBoard = await collectBoard({
    ...invalidPolicyInput,
    gh_runner: (args) => {
      const match = /\/pulls\/1491\/files\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
      if (match === null) return invalidBaseGh(args);
      const size = Number(match[1]), pageNum = Number(match[2]);
      return {
        status: 0,
        stdout: JSON.stringify(files101.slice((pageNum - 1) * size, pageNum * size).map(filename => ({ filename, status: 'modified', additions: 1 }))),
      };
    },
  });
  expect(invalidPolicyBoard.review_i3_paths).toBeNull();
  expect(planReview({
    board: invalidPolicyBoard,
    comments: new Map([[1491, { truncated: false, comments: [] }]]),
    gatekeeper: gkRoute,
    reviewer: DEFAULT_SEATS_CONFIG.reviewer,
  }).find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'evidence_unavailable' });
});

test('collectBoard uses REST rename sources in manual mode, preserves null on file read failure, and collects Refs-only slot scope (#3863/#3864 P1-03/P1-04)', async () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const validPlanBlock = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: [], seat_limits: { worker: 4 } };
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const ownerEntry = (path: string, capability: string | null) => capability === null
    ? { path, matched: false, ambiguous: false, owningCapabilityId: null }
    : { path, matched: true, ambiguous: false, stableId: 'component.board.core', kind: 'component', name: 'Board', owningCapabilityId: capability, source: { include: [path] } };

  // P1-03: manual mode (`autopilot` omitted, `i3_paths: []`) keeps a provider-observed rename source.
  const dest = 'docs/retired-migrations/.gitkeep';
  const source = 'deploy/sql/.gitkeep';
  const renameInput = async (restAnswer: GhAnswer) => {
    const input = replayInput({
      parent: (data) => {
        data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(validPlanBlock)}\n\`\`\``, '2026-11-02T22:00:00Z'));
        const issue = issueNode(data, 1475);
        issue.labels.nodes = [{ name: 'tier:medium' }, { name: 'module:capability.organization.board' }];
        issue.comments.nodes.push(comment('repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1475-hc-transport\nModel: claude-opus-5-5', '2026-11-02T20:00:00Z'));
      },
      pulls: (data) => {
        const { pr1491 } = data.repository;
        pr1491.isDraft = false;
        pr1491.changedFiles = 1;
        pr1491.files = { totalCount: 1, nodes: [{ path: dest, changeType: 'RENAMED', additions: 1, deletions: 0 }] };
        pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [green];
        pr1491.comments.nodes = [];
      },
      owners: (results) => { results.push(ownerEntry(dest, null), ownerEntry(source, null)); },
      issue_bodies: { '1475': { status: 0, stdout: JSON.stringify({ number: 1475, body: '## Goal\nDocs move.', labels: [] }) } },
    });
    const baseGh = input.gh_runner!;
    return await collectBoard({
      ...input,
      gh_runner: args => ((args.at(-1) ?? '').includes('/pulls/1491/files?') ? restAnswer : baseGh(args)),
    });
  };
  const observedBoard = await renameInput({ status: 0, stdout: JSON.stringify([{ filename: dest, status: 'renamed', previous_filename: source, additions: 1 }]) });
  expect(observedBoard.pull_requests.find(entry => entry.number === 1491)?.rename_sources).toEqual([source]);
  expect(observedBoard.path_owners.status === 'observed' && observedBoard.path_owners.owners.some(entry => entry.path === source)).toBe(true);
  expect(planReview({ board: observedBoard, comments: new Map([[1491, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const failedRenameBoard = await renameInput({ status: 1, stdout: '', stderr: 'gh: HTTP 500' });
  expect(failedRenameBoard.pull_requests.find(entry => entry.number === 1491)?.rename_sources).toBeNull();
  expect(planReview({ board: failedRenameBoard, comments: new Map([[1491, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'evidence_unavailable' });

  // P1-04: non-final `Refs #1476`-only PR collects `#1476` body without `#1474` parent, skipping checklist while enforcing scope.
  const refsInput = (issueBody: string, filePath = source, additions = 5) => replayInput({
    parent: (data) => {
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(validPlanBlock)}\n\`\`\``, '2026-11-02T22:00:00Z'));
      const issue = issueNode(data, 1476);
      issue.labels.nodes = [{ name: 'tier:medium' }, { name: 'module:capability.organization.board' }];
      issue.comments.nodes.push(comment('repo-harness issue claim\nStatus: active\nRole: writer\nBranch: feat/1476-sessions-herdr-core\nModel: claude-opus-5-5', '2026-11-02T20:00:00Z'));
    },
    pulls: (data) => {
      const { pr1499 } = data.repository;
      pr1499.isDraft = false;
      pr1499.baseRefName = 'main';
      pr1499.body = 'Refs #1474\nRefs #1476\n\n## Goal\nNon-final slot.';
      pr1499.changedFiles = 1;
      pr1499.files = { totalCount: 1, nodes: [{ path: filePath, changeType: 'MODIFIED', additions, deletions: 0 }] };
      pr1499.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [green];
      pr1499.comments.nodes = [];
    },
    owners: (results) => { if (!results.some(entry => entry.path === filePath)) results.push(ownerEntry(filePath, 'capability.organization.board')); },
    issue_bodies: { '1476': { status: 0, stdout: JSON.stringify({ number: 1476, body: issueBody, labels: [] }) } },
  });
  const allowedRefsBoard = await collectBoard(refsInput('## Do\nModify `deploy/sql/.gitkeep`.\n## Acceptance\n- Finish in final PR.'));
  expect(allowedRefsBoard.issue_bodies?.['1476']?.status).toBe('observed');
  expect(allowedRefsBoard.issue_bodies?.['1474']).toBeUndefined();
  expect(planReview({ board: allowedRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'start' });
  const unlistedHighRiskRefsBoard = await collectBoard(refsInput('## Do\nModify `src/core/board/review.ts`.', source, 5));
  expect(planReview({ board: unlistedHighRiskRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  const largeOrdinaryRefsBoard = await collectBoard(refsInput('## Do\nModify `src/core/board/review.ts`.', 'src/core/board/review.ts', 1501));
  expect(planReview({ board: largeOrdinaryRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'accepted' });
});

test('auto-closeout fail-closed on ignored worktree data removes known harness/toolchain runtime files while keeping dist/repro-notes.txt and unknown ignored user files (I2, #3901, #4039)', async () => {
  const root = tmpWorkspace('auto-closeout-ignored-'); roots.push(root);
  const main = join(root, 'main'), origin = join(root, 'origin.git');
  const git = (cwd: string, ...args: string[]) => {
    const result = run('git', args, cwd);
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  mkdirSync(main); initGitRepo(main);
  writeFileSync(join(main, '.gitignore'), 'dist/\n/node_modules\n.ai/\n.codegraph/\n.ci-affected-tests.json\n');
  writeFileSync(join(main, 'package.json'), '{"name":"fixture","version":"1.0.0","dependencies":{"pkg":"1.0.0"}}\n');
  writeFileSync(join(main, 'bun.lock'), `${JSON.stringify({
    lockfileVersion: 1,
    workspaces: { '': { name: 'fixture', dependencies: { pkg: '1.0.0' } } },
    packages: { pkg: ['pkg@1.0.0', '', {}, 'sha512-aaa'] },
  }, null, 2)}\n`);
  mkdirSync(join(main, 'packages/ws'), { recursive: true });
  writeFileSync(join(main, 'packages/ws/package.json'), '{"name":"ws","version":"1.0.0"}\n');
  git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'base');
  git(main, 'remote', 'add', 'origin', origin); git(main, 'push', '-q', '-u', 'origin', 'main');

  const pullRequests: Record<string, Json> = {};
  const makeMergedWorktree = (name: string, pr: number, issue: number) => {
    const path = join(root, name);
    git(main, 'worktree', 'add', '-q', '-b', `feat/${name}`, path);
    writeFileSync(join(path, `${name}.txt`), name);
    git(path, 'add', '.'); git(path, 'commit', '-q', '-m', name); git(path, 'push', '-q', '-u', 'origin', `feat/${name}`);
    mkdirSync(join(path, '.ai/harness'), { recursive: true });
    writeFileSync(join(path, '.ai/harness/active-worktree'), `${path}\n`);
    const head = git(path, 'rev-parse', 'HEAD');
    git(main, 'merge', '-q', '--no-ff', '-m', `merge ${name}`, `feat/${name}`); git(main, 'push', '-q', 'origin', 'main');
    pullRequests[String(pr)] = {
      number: pr, state: 'MERGED', baseRefName: 'main', headRefName: `feat/${name}`, headRefOid: head,
      mergeCommit: { oid: git(main, 'rev-parse', 'HEAD') }, closingIssuesReferences: [{ number: issue, repository: { id: 'R_this' } }], body: '',
    };
    return path;
  };

  const withDistNote = makeMergedWorktree('dist-note', 31, 101);
  mkdirSync(join(withDistNote, 'dist'), { recursive: true });
  writeFileSync(join(withDistNote, 'dist/repro-notes.txt'), 'handwritten only copy\n');

  const withKnownRuntime = makeMergedWorktree('known-runtime', 32, 102);
  for (const rel of [
    '.ai/harness/state/agent-notice',
    '.ai/harness/state/agent-notice-status',
    '.ai/harness/state/agent-notice-archimap',
    '.ai/harness/state/circuit-breaker.json',
    '.ai/harness/state/protected-paths.json',
    '.ai/harness/runs/hook-events.jsonl',
    '.ai/harness/runs/hook-events.jsonl.archive/1795132800000-12345678-1234-4321-9876-123456789abc.jsonl',
    '.ai/harness/runs/continuation/attempts.jsonl',
    '.ai/harness/failures/latest.jsonl',
    '.ci-affected-tests.json',
  ]) {
    mkdirSync(join(withKnownRuntime, rel, '..'), { recursive: true });
    writeFileSync(join(withKnownRuntime, rel), rel.endsWith('/agent-notice-archimap') ? `${'a'.repeat(64)}\n` : 'runtime\n');
  }
  mkdirSync(join(withKnownRuntime, '.ai/harness/runs/continuation/attempts.lock'), { recursive: true });

  const withWildcardRuntime = makeMergedWorktree('wildcard-runtime', 35, 105);
  for (const [rel, body] of [
    ['.ai/harness/runs/verification-notes.log', 'unverified log\n'],
    ['.ai/harness/runs/verification-scratch.json', '{"notes":true}\n'],
    ['.ai/harness/runs/junit/repro.xml', '<testsuite/>\n'],
    ['.ai/harness/runs/task-agent-outbox/result-1.json', '{"outbox":true}\n'],
  ] as const) {
    mkdirSync(join(withWildcardRuntime, rel, '..'), { recursive: true });
    writeFileSync(join(withWildcardRuntime, rel), body);
  }

  const withUnknownUserFiles = makeMergedWorktree('unknown-user', 33, 103);
  mkdirSync(join(withUnknownUserFiles, '.ai/harness/runs/continuation'), { recursive: true });
  writeFileSync(join(withUnknownUserFiles, '.ai/harness/runs/hook-events.jsonl'), 'runtime\n');
  writeFileSync(join(withUnknownUserFiles, '.ai/harness/runs/user-notes.txt'), 'keep me\n');
  writeFileSync(join(withUnknownUserFiles, '.ai/harness/runs/continuation/notes.txt'), 'keep continuation note\n');
  writeFileSync(join(withUnknownUserFiles, '.ai/harness/runs/continuation/attempts.lock'), 'arbitrary lock file bytes\n');
  mkdirSync(join(withUnknownUserFiles, '.codegraph'), { recursive: true });
  writeFileSync(join(withUnknownUserFiles, '.codegraph/notes.local'), 'keep me too\n');

  const withNodeModulesNote = makeMergedWorktree('nm-note', 34, 104);
  mkdirSync(join(withNodeModulesNote, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(withNodeModulesNote, 'node_modules/pkg/notes.txt'), 'unverified dep file\n');

  const withCodeGraphDb = makeMergedWorktree('codegraph-db', 36, 106);
  const codeGraphDbPath = join(withCodeGraphDb, '.codegraph/codegraph.db');
  const codeGraphDbBytes = Buffer.from('SQLite format 3\0codegraph-fixture-bytes\n');
  mkdirSync(join(withCodeGraphDb, '.codegraph'), { recursive: true });
  writeFileSync(codeGraphDbPath, codeGraphDbBytes);

  const withCodeGraphSymlink = makeMergedWorktree('codegraph-link', 37, 107);
  const outsideCodeGraphTarget = join(root, 'outside-codegraph.db');
  const outsideCodeGraphBytes = Buffer.from('outside-codegraph-target\n');
  writeFileSync(outsideCodeGraphTarget, outsideCodeGraphBytes);
  mkdirSync(join(withCodeGraphSymlink, '.codegraph'), { recursive: true });
  symlinkSync(outsideCodeGraphTarget, join(withCodeGraphSymlink, '.codegraph/codegraph.db'));

  const withCleanInstall = makeMergedWorktree('nm-clean', 38, 108);
  mkdirSync(join(withCleanInstall, 'node_modules/pkg'), { recursive: true });
  mkdirSync(join(withCleanInstall, 'node_modules/.bin'), { recursive: true });
  writeFileSync(join(withCleanInstall, 'node_modules/pkg/index.js'), 'export const ok = true;\n');
  symlinkSync('../pkg/index.js', join(withCleanInstall, 'node_modules/.bin/pkg'));
  expect(writeNodeModulesInstallReceipt(withCleanInstall)).not.toBeNull();

  const withDraftInPkg = makeMergedWorktree('nm-draft', 39, 109);
  mkdirSync(join(withDraftInPkg, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(withDraftInPkg, 'node_modules/pkg/index.js'), 'installed\n');
  expect(writeNodeModulesInstallReceipt(withDraftInPkg)).not.toBeNull();
  const draftInPkgPath = join(withDraftInPkg, 'node_modules/pkg/draft.txt');
  writeFileSync(draftInPkgPath, 'draft in package dir\n');

  const withChangedInstalledFile = makeMergedWorktree('nm-changed', 40, 110);
  mkdirSync(join(withChangedInstalledFile, 'node_modules/pkg'), { recursive: true });
  const changedFilePath = join(withChangedInstalledFile, 'node_modules/pkg/index.js');
  writeFileSync(changedFilePath, 'installed\n');
  expect(writeNodeModulesInstallReceipt(withChangedInstalledFile)).not.toBeNull();
  writeFileSync(changedFilePath, 'edited installed file\n');

  const withClockRollbackDraft = makeMergedWorktree('nm-clock-rollback', 41, 111);
  mkdirSync(join(withClockRollbackDraft, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(withClockRollbackDraft, 'node_modules/pkg/index.js'), 'installed\n');
  expect(writeNodeModulesInstallReceipt(withClockRollbackDraft)).not.toBeNull();
  const backdatedDraftPath = join(withClockRollbackDraft, 'node_modules/pkg/backdated-draft.txt');
  writeFileSync(backdatedDraftPath, 'backdated draft\n');
  const beforeInstallSec = (Date.now() - 86_400_000) / 1000;
  utimesSync(backdatedDraftPath, beforeInstallSec, beforeInstallSec);

  const withHardlinkCtime = makeMergedWorktree('nm-hardlink', 42, 112);
  mkdirSync(join(withHardlinkCtime, 'node_modules/pkg'), { recursive: true });
  const hardlinkedFile = join(withHardlinkCtime, 'node_modules/pkg/index.js');
  writeFileSync(hardlinkedFile, 'installed\n');
  expect(writeNodeModulesInstallReceipt(withHardlinkCtime)).not.toBeNull();
  const beforeHardlink = lstatSync(hardlinkedFile);
  Bun.sleepSync(20);
  const externalHardlink = join(root, 'shared-cache-hardlink.js');
  linkSync(hardlinkedFile, externalHardlink);
  const afterHardlink = lstatSync(hardlinkedFile);
  expect(afterHardlink.size).toBe(beforeHardlink.size);
  expect(afterHardlink.mtimeMs).toBe(beforeHardlink.mtimeMs);
  if (process.platform !== 'win32') expect(afterHardlink.ctimeMs).toBeGreaterThan(beforeHardlink.ctimeMs);

  const outsideTarget = join(root, 'outside-secret.txt');
  writeFileSync(outsideTarget, 'outside worktree\n');
  const withOutOfTreeLink = makeMergedWorktree('nm-out-link', 43, 113);
  mkdirSync(join(withOutOfTreeLink, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(withOutOfTreeLink, 'node_modules/pkg/index.js'), 'installed\n');
  symlinkSync(outsideTarget, join(withOutOfTreeLink, 'node_modules/pkg/escape'));
  expect(writeNodeModulesInstallReceipt(withOutOfTreeLink)).not.toBeNull();

  const withWorkspaceLink = makeMergedWorktree('nm-workspace-link', 44, 114);
  mkdirSync(join(withWorkspaceLink, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(withWorkspaceLink, 'node_modules/pkg/index.js'), 'installed\n');
  symlinkSync('../packages/ws', join(withWorkspaceLink, 'node_modules/workspace-pkg'));
  expect(writeNodeModulesInstallReceipt(withWorkspaceLink)).not.toBeNull();

  // Same-length, same-mtime replacement (e.g. tar -xf preserving mtime) must change content sha256 -> kept (#4044).
  const withSameMetaReplacement = makeMergedWorktree('nm-same-meta-replace', 45, 115);
  mkdirSync(join(withSameMetaReplacement, 'node_modules/pkg'), { recursive: true });
  const sameMetaPath = join(withSameMetaReplacement, 'node_modules/pkg/index.js');
  writeFileSync(sameMetaPath, 'installed\n');
  const origMeta = lstatSync(sameMetaPath);
  expect(writeNodeModulesInstallReceipt(withSameMetaReplacement)).not.toBeNull();
  writeFileSync(sameMetaPath, 'REPLACED!\n');
  utimesSync(sameMetaPath, origMeta.atimeMs / 1000, origMeta.mtimeMs / 1000);
  const replacedMeta = lstatSync(sameMetaPath);
  expect(replacedMeta.size).toBe(origMeta.size);
  expect(replacedMeta.mtimeMs).toBe(origMeta.mtimeMs);

  // Permission-only change (file/dir mode bits) must change inventory digest -> kept (#4044).
  const withModeChange = makeMergedWorktree('nm-mode-change', 46, 116);
  mkdirSync(join(withModeChange, 'node_modules/pkg'), { recursive: true });
  const modeFilePath = join(withModeChange, 'node_modules/pkg/index.js');
  writeFileSync(modeFilePath, 'installed\n', { mode: 0o644 });
  expect(writeNodeModulesInstallReceipt(withModeChange)).not.toBeNull();
  if (process.platform !== 'win32') chmodSync(modeFilePath, 0o755);

  const closed: string[] = [];
  const terminals: BoardSeatTerminalReadV1[] = [
    { address: 't1', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd: withDistNote, foreground_cwd: withDistNote, where: 'repo / #1', agent_pid: null, labels: { seat: 'worker-astra-medium', issue: '101', pr: '31' } },
    { address: 't2', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd: withKnownRuntime, foreground_cwd: withKnownRuntime, where: 'repo / #1', agent_pid: null, labels: { seat: 'worker-astra-medium', issue: '102', pr: '32' } },
  ];
  const runCloseout = (pr: number, failClosedOnIgnored: boolean) => runBoardCloseout({
    repo_root: main,
    pr,
    caller_terminal: 't0',
    processes: () => [],
    summarizeHooks: () => null,
    fail_closed_on_ignored: failClosedOnIgnored,
    host: {
      closeoutTerminals: () => ({ status: 'observed', terminals: terminals.filter(row => !closed.includes(row.address)) }),
      liveChildParents: () => ({ status: 'observed', parents: new Set() }),
      closeTerminal: (address) => { closed.push(address); return { status: 'closed' }; },
    },
    gh_runner: args => ({ status: 0, stdout: JSON.stringify(args[0] === 'pr' ? pullRequests[args[2]!] : args[0] === 'repo' ? { id: 'R_this' } : { id: 1186405141 }) }),
  });
  const autoCloseout = (pr: number) => runCloseout(pr, true);

  // Trigger (PR #3955 round-1 I2): dist/repro-notes.txt closes the clean pane but keeps the worktree, branch, marker, and file bytes intact.
  const distResult = await autoCloseout(31);
  expect(distResult.panes).toEqual([{ address: 't1', seat: 'worker-astra-medium', outcome: 'closed', reason: null }]);
  expect(distResult.worktree).toMatchObject({
    path: withDistNote, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('unattended closeout blocked by ignored worktree data: "dist/"'),
  });
  expect(readFileSync(join(withDistNote, 'dist/repro-notes.txt'), 'utf8')).toBe('handwritten only copy\n');
  expect(existsSync(join(withDistNote, '.ai/harness/active-worktree'))).toBe(true);

  // Fixed-name harness/toolchain runtime entries (including continuation ledger attempts.jsonl and empty attempts.lock/ directory) do not block unattended closeout.
  const runtimeResult = await autoCloseout(32);
  expect(runtimeResult.panes).toEqual([{ address: 't2', seat: 'worker-astra-medium', outcome: 'closed', reason: null }]);
  expect(runtimeResult.worktree).toEqual({ path: withKnownRuntime, outcome: 'removed', reason: null, checkout_present: false, branch_present: false });
  expect(existsSync(withKnownRuntime)).toBe(false);

  // Wildcard runtime outputs (runs/verification-*, runs/junit/*.xml, runs/task-agent-outbox/*) still fail closed in unattended mode and preserve bytes.
  const wildcardResult = await autoCloseout(35);
  expect(wildcardResult.worktree).toMatchObject({
    path: withWildcardRuntime, outcome: 'kept', checkout_present: true, branch_present: true,
  });
  expect(wildcardResult.worktree.reason).toContain('".ai/harness/runs/verification-notes.log"');
  expect(wildcardResult.worktree.reason).toContain('".ai/harness/runs/verification-scratch.json"');
  expect(wildcardResult.worktree.reason).toContain('".ai/harness/runs/junit/repro.xml"');
  expect(wildcardResult.worktree.reason).toContain('".ai/harness/runs/task-agent-outbox/result-1.json"');
  expect(readFileSync(join(withWildcardRuntime, '.ai/harness/runs/verification-notes.log'), 'utf8')).toBe('unverified log\n');
  expect(readFileSync(join(withWildcardRuntime, '.ai/harness/runs/verification-scratch.json'), 'utf8')).toBe('{"notes":true}\n');
  expect(readFileSync(join(withWildcardRuntime, '.ai/harness/runs/junit/repro.xml'), 'utf8')).toBe('<testsuite/>\n');
  expect(readFileSync(join(withWildcardRuntime, '.ai/harness/runs/task-agent-outbox/result-1.json'), 'utf8')).toBe('{"outbox":true}\n');

  // Unknown ignored user files (including a regular continuation/attempts.lock file) fail closed and preserve file bytes.
  const unknownResult = await autoCloseout(33);
  expect(unknownResult.worktree).toMatchObject({
    path: withUnknownUserFiles, outcome: 'kept', checkout_present: true, branch_present: true,
  });
  expect(unknownResult.worktree.reason).toContain('".ai/harness/runs/user-notes.txt"');
  expect(unknownResult.worktree.reason).toContain('".ai/harness/runs/continuation/notes.txt"');
  expect(unknownResult.worktree.reason).toContain('".ai/harness/runs/continuation/attempts.lock"');
  expect(unknownResult.worktree.reason).toContain('".codegraph/"');
  expect(readFileSync(join(withUnknownUserFiles, '.ai/harness/runs/user-notes.txt'), 'utf8')).toBe('keep me\n');
  expect(readFileSync(join(withUnknownUserFiles, '.ai/harness/runs/continuation/notes.txt'), 'utf8')).toBe('keep continuation note\n');
  expect(readFileSync(join(withUnknownUserFiles, '.ai/harness/runs/continuation/attempts.lock'), 'utf8')).toBe('arbitrary lock file bytes\n');
  expect(readFileSync(join(withUnknownUserFiles, '.codegraph/notes.local'), 'utf8')).toBe('keep me too\n');

  // Ignored .codegraph/codegraph.db fails closed in both unattended and explicit closeout and preserves exact bytes and worktree (#4056 I2).
  const dbBytesBefore = readFileSync(codeGraphDbPath);
  const codeGraphUnattended = await autoCloseout(36);
  expect(codeGraphUnattended.worktree).toMatchObject({
    path: withCodeGraphDb, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('unattended closeout blocked by ignored worktree data: ".codegraph/"'),
  });
  expect(readFileSync(codeGraphDbPath).equals(dbBytesBefore)).toBe(true);
  expect(existsSync(withCodeGraphDb)).toBe(true);
  const codeGraphExplicit = await runCloseout(36, false);
  expect(codeGraphExplicit.worktree).toMatchObject({
    path: withCodeGraphDb, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('cleanup blocked by ignored worktree data: ".codegraph/"'),
  });
  expect(readFileSync(codeGraphDbPath).equals(dbBytesBefore)).toBe(true);
  expect(existsSync(withCodeGraphDb)).toBe(true);
  // Recreated with the same bytes or restored from a backup still fails closed unconditionally.
  rmSync(codeGraphDbPath);
  writeFileSync(codeGraphDbPath, dbBytesBefore);
  const codeGraphRecreated = await autoCloseout(36);
  expect(codeGraphRecreated.worktree).toMatchObject({
    path: withCodeGraphDb, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('unattended closeout blocked by ignored worktree data: ".codegraph/"'),
  });
  expect(readFileSync(codeGraphDbPath).equals(dbBytesBefore)).toBe(true);
  // Symlinked file under ignored .codegraph/ fails closed and leaves symlink and target untouched.
  const codeGraphLinkResult = await autoCloseout(37);
  expect(codeGraphLinkResult.worktree).toMatchObject({
    path: withCodeGraphSymlink, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('unattended closeout blocked by ignored worktree data: ".codegraph/"'),
  });
  expect(lstatSync(join(withCodeGraphSymlink, '.codegraph/codegraph.db')).isSymbolicLink()).toBe(true);
  expect(readFileSync(outsideCodeGraphTarget).equals(outsideCodeGraphBytes)).toBe(true);
  expect(existsSync(withCodeGraphSymlink)).toBe(true);

  // Ignored node_modules/ without an install receipt fails closed in unattended mode and preserves files inside it.
  const nmResult = await autoCloseout(34);
  expect(nmResult.worktree).toMatchObject({
    path: withNodeModulesNote, outcome: 'kept', checkout_present: true, branch_present: true,
  });
  expect(nmResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(readFileSync(join(withNodeModulesNote, 'node_modules/pkg/notes.txt'), 'utf8')).toBe('unverified dep file\n');

  // Clean install matching its inventory receipt is removable unattended (#4044).
  const cleanNmResult = await autoCloseout(38);
  expect(cleanNmResult.worktree).toEqual({ path: withCleanInstall, outcome: 'removed', reason: null, checkout_present: false, branch_present: false });
  expect(existsSync(withCleanInstall)).toBe(false);

  // Draft added in a package directory changes inventory and is kept (#4044).
  const draftNmResult = await autoCloseout(39);
  expect(draftNmResult.worktree).toMatchObject({ path: withDraftInPkg, outcome: 'kept', checkout_present: true, branch_present: true });
  expect(draftNmResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(readFileSync(draftInPkgPath, 'utf8')).toBe('draft in package dir\n');

  // Installed file changed after install changes inventory and is kept (#4044).
  const changedNmResult = await autoCloseout(40);
  expect(changedNmResult.worktree).toMatchObject({ path: withChangedInstalledFile, outcome: 'kept', checkout_present: true, branch_present: true });
  expect(changedNmResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(readFileSync(changedFilePath, 'utf8')).toBe('edited installed file\n');

  // Clock rollback (draft with timestamps before install) still changes inventory and is kept (#4044).
  const rollbackNmResult = await autoCloseout(41);
  expect(rollbackNmResult.worktree).toMatchObject({ path: withClockRollbackDraft, outcome: 'kept', checkout_present: true, branch_present: true });
  expect(rollbackNmResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(readFileSync(backdatedDraftPath, 'utf8')).toBe('backdated draft\n');

  // Hardlink ctime change with unchanged content and mtime matches inventory and is removable (#4044).
  const hardlinkNmResult = await autoCloseout(42);
  expect(hardlinkNmResult.worktree).toEqual({ path: withHardlinkCtime, outcome: 'removed', reason: null, checkout_present: false, branch_present: false });
  expect(existsSync(withHardlinkCtime)).toBe(false);
  expect(readFileSync(externalHardlink, 'utf8')).toBe('installed\n');

  // Out-of-tree symlink inside node_modules/ is kept even with a matching inventory receipt (#4044).
  const outLinkNmResult = await autoCloseout(43);
  expect(outLinkNmResult.worktree).toMatchObject({ path: withOutOfTreeLink, outcome: 'kept', checkout_present: true, branch_present: true });
  expect(outLinkNmResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(lstatSync(join(withOutOfTreeLink, 'node_modules/pkg/escape')).isSymbolicLink()).toBe(true);
  expect(readFileSync(outsideTarget, 'utf8')).toBe('outside worktree\n');

  // Workspace symlink staying inside the canonical checkout is allowed and removable (#4044).
  const workspaceLinkNmResult = await autoCloseout(44);
  expect(workspaceLinkNmResult.worktree).toEqual({ path: withWorkspaceLink, outcome: 'removed', reason: null, checkout_present: false, branch_present: false });
  expect(existsSync(withWorkspaceLink)).toBe(false);

  // Same-length, same-mtime content replacement changes content sha256 and is kept (#4044).
  const sameMetaResult = await autoCloseout(45);
  expect(sameMetaResult.worktree).toMatchObject({ path: withSameMetaReplacement, outcome: 'kept', checkout_present: true, branch_present: true });
  expect(sameMetaResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
  expect(readFileSync(sameMetaPath, 'utf8')).toBe('REPLACED!\n');

  // Permission-only mode change changes inventory digest and is kept on POSIX (#4044).
  if (process.platform !== 'win32') {
    const modeChangeResult = await autoCloseout(46);
    expect(modeChangeResult.worktree).toMatchObject({ path: withModeChange, outcome: 'kept', checkout_present: true, branch_present: true });
    expect(modeChangeResult.worktree.reason).toContain('unattended closeout blocked by ignored worktree data: "node_modules/"');
    expect(lstatSync(modeFilePath).mode & 0o777).toBe(0o755);
  }

  // Removing the ignored dist/ directory lets a later unattended closeout finish removing the worktree.
  rmSync(join(withDistNote, 'dist'), { recursive: true, force: true });
  const retriedDist = await autoCloseout(31);
  expect(retriedDist.worktree).toEqual({ path: withDistNote, outcome: 'removed', reason: null, checkout_present: false, branch_present: false });
  expect(existsSync(withDistNote)).toBe(false);
});

describe('profile-split board gh batching and async watch (#4051)', () => {
  test('local profile batches GraphQL with identical board output to cloud REST, and neither falls back across paths', async () => {
    const localInput = replayInput({ profile: 'local' });
    const cloudInput = replayInput({ profile: 'cloud' });
    const localCalls: string[][] = [];
    const cloudCalls: string[][] = [];
    const localBoard = await collectBoard({ ...localInput, gh_runner: args => { localCalls.push([...args]); return localInput.gh_runner!(args); } });
    const cloudBoard = await collectBoard({ ...cloudInput, gh_runner: args => { cloudCalls.push([...args]); return cloudInput.gh_runner!(args); } });
    expect(localBoard).toEqual(cloudBoard);
    expect(localCalls.filter(args => args[1] === 'graphql').length).toBe(2);
    expect(localCalls.some(args => (args[3] ?? '').includes('/pulls/'))).toBe(false);
    expect(cloudCalls.some(args => args[1] === 'graphql')).toBe(false);
    expect(localCalls.length).toBeLessThan(cloudCalls.length);

    // Local GraphQL error fails closed with zero fallback REST parent/PR calls.
    const localErrCalls: string[][] = [];
    await expect((async () => collectBoard({
      ...localInput,
      gh_runner: args => {
        localErrCalls.push([...args]);
        if (args[1] === 'graphql') return { status: 0, stdout: JSON.stringify({ errors: [{ message: 'boom' }] }) };
        return localInput.gh_runner!(args);
      },
    }))()).rejects.toThrow(BoardCollectError);
    expect(localErrCalls).toHaveLength(1);
    expect(localErrCalls[0]![1]).toBe('graphql');

    // Cloud REST error fails closed with zero fallback GraphQL calls.
    const cloudErrCalls: string[][] = [];
    await expect((async () => collectBoard({
      ...cloudInput,
      gh_runner: args => {
        cloudErrCalls.push([...args]);
        if ((args[3] ?? '').includes('/issues/1474')) return { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
        return cloudInput.gh_runner!(args);
      },
    }))()).rejects.toThrow(BoardCollectError);
    expect(cloudErrCalls.some(args => args[1] === 'graphql')).toBe(false);
  });

  test('local profile skips provenance REST calls without protocol comments, enforces cloud-origin rejection via REST provenance, and fails closed on missing provenance URL', async () => {
    // 1. Thread with only ordinary comments makes zero REST provenance calls.
    const noProtoInput = replayInput({
      profile: 'local',
      parent: (data) => {
        data.repository.issue.comments.nodes = [comment('Ordinary status note', '2026-11-02T18:00:00Z')];
        for (const child of data.repository.issue.subIssues.nodes) child.comments.nodes = [];
      },
      pulls: (data) => {
        for (const pr of Object.values(data.repository) as Json[]) pr.comments.nodes = [];
      },
    });
    const noProtoCalls: string[][] = [];
    await collectBoard({ ...noProtoInput, gh_runner: args => { noProtoCalls.push([...args]); return noProtoInput.gh_runner!(args); } });
    expect(noProtoCalls.filter(args => (args[3] ?? '').includes('/comments?'))).toEqual([]);

    // 2. Claude Cloud protocol comments hydrate performed_via_github_app via REST: forged hold release is ignored; Seat: cloud claim is recognized.
    const hold = comment('repo-harness merge hold\nReason: owner stop', '2026-11-02T21:00:00Z');
    const cloudRelease = { ...comment('repo-harness merge hold released', '2026-11-02T21:30:00Z'), performed_via_github_app: { slug: 'claude' } };
    const cloudClaim = { ...comment('repo-harness issue claim\nSeat: cloud', '2026-11-02T21:00:00Z'), performed_via_github_app: { slug: 'claude' } };
    const localBoard = await replay(mergeReplay({
      parent: (data) => {
        data.repository.issue.comments.nodes.push(hold, cloudRelease);
        issueNode(data, 1479).comments.nodes = [cloudClaim];
      },
    }, { profile: 'local' }));
    const cloudBoard = await replay(mergeReplay({
      parent: (data) => {
        data.repository.issue.comments.nodes.push(hold, cloudRelease);
        issueNode(data, 1479).comments.nodes = [cloudClaim];
      },
    }, { profile: 'cloud' }));
    expect(boardMergeDecisions(localBoard).find(entry => entry.pr === 1491)).toMatchObject({ eligible: false, reason: 'held' });
    expect(localBoard).toEqual(cloudBoard);

    // 3. Missing protocol comment URL in REST provenance fails closed with BoardSourceError.
    const missingProvInput = replayInput({ profile: 'local' });
    expect(() => readParent({
      ...missingProvInput,
      gh_runner: args => {
        if ((args[3] ?? '').includes('/issues/1474/comments?') && args.includes('--jq')) return { status: 0, stdout: '[]' };
        return missingProvInput.gh_runner!(args);
      },
    })).toThrow(BoardSourceError);

    // 4. Cross-repository sub-issue fails closed before any follow-up pagination or provenance calls.
    const foreignSubInput = replayInput({
      profile: 'local',
      parent: (data) => {
        data.repository.issue.subIssues.nodes[0].repository = { nameWithOwner: 'Other/foreign-repo' };
        data.repository.issue.subIssues.nodes[0].comments = { pageInfo: { hasPreviousPage: true, startCursor: 'c-foreign' }, nodes: [] };
      },
    });
    const foreignCalls: string[][] = [];
    expect(() => readParent({
      ...foreignSubInput,
      gh_runner: args => { foreignCalls.push([...args]); return foreignSubInput.gh_runner!(args); },
    })).toThrow(BoardSourceError);
    expect(foreignCalls).toHaveLength(1);
  });

  test('local profile paginates GraphQL rollup contexts, omits cached closed PRs from PULL_REQUESTS_QUERY, and fetches REST files only for renamed/>100-file PRs', async () => {
    const input = replayInput({
      profile: 'local',
      pulls: (data) => {
        const rollup = data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup;
        rollup.contexts.pageInfo = { hasNextPage: true, endCursor: 'rc-1' };
      },
    });
    const pr1491HeadSha = JSON.parse(fixture('pull-requests-1474.graphql.json')).data.repository.pr1491.headRefOid as string;
    const gqlQueries: string[] = [];
    const restFileCalls: string[] = [];
    let rollupPageCalls = 0;
    let rollupPageOid = pr1491HeadSha;
    const sources = createKeyedSources();
    let now = REPLAY_NOW;
    const runner: BoardCollectInput['gh_runner'] = args => {
      if (args[1] === 'graphql') {
        const q = args.find(arg => arg.startsWith('query='))?.slice('query='.length) ?? '';
        gqlQueries.push(q);
        if (args.includes('after=rc-1')) {
          expect(args).toContain(`oid=${pr1491HeadSha}`);
          rollupPageCalls += 1;
          return {
            status: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    oid: rollupPageOid,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [{ context: 'Extra / Status', state: 'SUCCESS', createdAt: '2026-11-02T21:11:00Z', targetUrl: null }],
                      },
                    },
                  },
                },
              },
            }),
          };
        }
      }
      if ((args[3] ?? '').includes('/files?')) restFileCalls.push(args[3]!);
      return input.gh_runner!(args);
    };
    const first = await collectBoardThrough({ ...input, gh_runner: runner, now: () => now }, sources);
    expect(rollupPageCalls).toBe(1);
    expect(restFileCalls).toEqual([]);
    expect(first.pull_requests.some(pr => pr.number === 1491)).toBe(true);

    // A mismatched commit OID on a paginated rollup page fails closed with BoardSourceError.
    rollupPageOid = 'f'.repeat(40);
    await expect(collectBoardThrough({ ...input, gh_runner: runner, now: () => now }, createKeyedSources())).rejects.toThrow(BoardSourceError);
    rollupPageOid = pr1491HeadSha;

    // Second warm read omits unchanged merged PR #1462 from PULL_REQUESTS_QUERY.
    gqlQueries.length = 0;
    now = new Date(REPLAY_NOW.getTime() + 60_000);
    await collectBoardThrough({ ...input, gh_runner: runner, now: () => now }, sources);
    const prQuery = gqlQueries.find(q => q.includes('pullRequest(number:')) ?? '';
    expect(prQuery).not.toContain('pr1462:');
    expect(prQuery).toContain('pr1491:');
  });

  test('cloud profile skips merged PR head-pin re-read, pre-seeds repos/<repo>, reuses base protection, and caches rules/branches across open PRs', async () => {
    const input = replayInput({
      profile: 'cloud',
      pulls: (data) => {
        // Put #1494 on main too so two open PRs share base `main`.
        data.repository.pr1494.baseRefName = 'main';
        data.repository.pr1494.baseRefOid = data.repository.pr1491.baseRefOid;
      },
    });
    const baseGh = input.gh_runner!;
    const readiness = recordedReadinessGh(() => false);
    const calls: string[] = [];
    const gh: BoardCollectInput['gh_runner'] = (args) => {
      calls.push(args.join(' '));
      if (args[3] === 'repos/{owner}/{repo}' || args[3] === 'repos/Ancienttwo/repo-harness') {
        const res = baseGh(args);
        const parsed = JSON.parse(res.stdout);
        return { ...res, stdout: JSON.stringify({ ...parsed, node_id: 'R_kgDORepoHarness' }) };
      }
      if (args[0] === 'api' && args[1] === 'repos/Ancienttwo/repo-harness/pulls/1494' && args.at(-1) === 'github.com') {
        const res = readiness(args);
        const parsed = JSON.parse(res.stdout);
        parsed.base.ref = 'main';
        parsed.base.sha = JSON.parse(fixture('pull-requests-1474.graphql.json')).data.repository.pr1491.baseRefOid;
        return { ...res, stdout: JSON.stringify(parsed) };
      }
      return args.at(-1) === 'github.com' || args.includes('github.com/Ancienttwo/repo-harness') ? readiness(args) : baseGh(args);
    };
    await collectBoard({ ...input, readiness: undefined, gh_runner: gh });
    // Merged PR #1462 makes only 1 pulls/1462 read (skips second head-pin), while open PR #1491 still makes 2.
    expect(calls.filter(c => c === 'api --hostname github.com repos/Ancienttwo/repo-harness/pulls/1462')).toHaveLength(1);
    expect(calls.filter(c => c === 'api --hostname github.com repos/Ancienttwo/repo-harness/pulls/1491')).toHaveLength(2);
    // Readiness pre-seeded repos/<repo> -> 0 readiness repos/<repo> reads; base protection reused -> 0 readiness protection reads;
    // rules/branches/main cached across both open PRs on main -> 1 call instead of 2.
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness --hostname'))).toHaveLength(0);
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness/branches/main/protection '))).toHaveLength(0);
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness/rules/branches/main'))).toHaveLength(1);
  });

});
