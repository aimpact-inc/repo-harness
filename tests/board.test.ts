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
  collectBoard, collectBoardThrough, collectBoardForReview,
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

/**
 * Keeps the first three recorded files of #1494 (20 changed lines, no hazard path) and drops its recorded FAIL records of an older
 * head, so its Low label holds for a fix within the Low bound: a blocking review keeps the review rule.
 */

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
    // The three-round stop also applies to acceptance of a High head.
    [[['pi', claimUrl(7), 'different-family', 'PASS', undefined, 4], ['claude', claimUrl(8), 'same-family', 'PASS', undefined, 4]], 'not_accepted', 'recorded'],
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
  expect(linkedIssueReads).toHaveLength(0);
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

test('review retains already-read parent and sibling scope comments without another provider read', async () => {
  const change=(issue:number,id:number,body:string)=>({
    url:`https://github.com/Ancienttwo/repo-harness/issues/${issue}#issuecomment-${id}`,
    createdAt:'2026-11-02T21:00:00Z',authorAssociation:'OWNER',body,
  });
  const parentChange=change(1474,89421,'repo-harness scope change\nRe: coordinator decision\nChanged: target change\nWhy: user clarification\nAffects: #1475\nWork intent: refactor');
  const siblingChange=change(1476,89422,'repo-harness scope change\nRe: coordinator decision\nChanged: sibling target change\nWhy: evidence\nAffects: #1475');
  const run=async(forReview:boolean)=>{
    const input=replayInput({parent:data=>{
      data.repository.issue.comments.nodes.push(parentChange);
      issueNode(data,1476).comments.nodes.push(siblingChange);
    }});
    const calls:string[]=[];
    const gh=input.gh_runner!;
    const wrapped={...input,gh_runner:(args:readonly string[])=>{calls.push(args.join(' '));return gh(args);}};
    return {read:forReview?await collectBoardForReview(wrapped):{board:await collectBoard(wrapped),parent:null},calls};
  };
  const standard=await run(false), review=await run(true);
  expect(review.calls.sort()).toEqual(standard.calls.sort());
  expect(review.read.board).toEqual(standard.read.board);
  expect(review.read.parent?.parent.comments.comments.some(comment=>comment.url===parentChange.url && comment.body===parentChange.body)).toBe(true);
  expect(review.read.parent?.sub_issues.find(issue=>issue.number===1476)?.comments.comments.some(comment=>comment.url===siblingChange.url && comment.body===siblingChange.body)).toBe(true);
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
  // Old parent coordinator claims and releases are history, not dispatch inputs.
  const claim = comment('repo-harness issue claim\nStatus: active\nRole: coordinator', '2026-11-01T09:00:00Z');
  const release = comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, '2026-11-02T22:30:00Z');
  const earlier = [claim, ...Array.from({ length: 20 }, (_, index) => comment('Batch progress',
    new Date(Date.parse(claim.createdAt) + (index + 1) * 1_000).toISOString()))];
  const planWithoutCoordinator = async (released: boolean) => {
    const { parent } = await readParent(replayInput(mergeReplay({ parent: (data) => { if (released) data.repository.issue.comments.nodes.push(release); } }, { comments: { older: [earlier] } })));
    const quota = {
      claude: { state: 'normal', remaining: 80, mode: 'normal' },
      chatgpt: { state: 'normal', remaining: 30, mode: 'normal', credits: 'off' },
      agy_gemini: { state: 'unknown', remaining: null },
      agy_other: { state: 'unknown', remaining: null },
      google_ai_ultra: { state: 'unknown', remaining: null },
      gemini_app: { state: 'unknown', remaining: null },
    } as const;
    return planDispatch({ seats: FIXED_SEATS, quota, terminals: [], parent });
  };
  const [active, retired] = await Promise.all([planWithoutCoordinator(false), planWithoutCoordinator(true)]);
  expect(active).toEqual(retired);
  expect(Object.hasOwn(active, 'coordinator')).toBe(false);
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
