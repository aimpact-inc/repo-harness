import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { commitAll, initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';
import { boardGraphqlFixture, boardGraphqlPullFixture, boardRestFixture, boardRestPullFixture, profileEnv } from './helpers/board-rest-fixture';
import { A13_IDLE_MS, A14_RED_MS, A15_FAIL_MS, A16_QUESTION_MS, A17_BLOCKED_MS, A20_STUCK_MS, BOARD_PRIORITY_ORDER, BOARD_RULE_PRIORITY, advanceA22ProbeObservations, evaluateBoardAttention, renderAttentionText, type BoardPriority, type BoardRuleId } from '../src/core/board/attention';
import { A12_NO_PR_MS, STALLED_WORKING_MS } from '../src/core/board/attention-constants';
import { ADVISOR_WAKES_PER_DAY, MAX_SENDS_PER_FINDING, RENUDGE_INTERVAL_MS, WINDOW_WITH_WORKERS_MS, WINDOW_WITHOUT_WORKERS_MS, attentionEscalationKey, attentionFindingKey, planAttentionDeliveries, type AttentionHostPortsV1, type AttentionSentV1 } from '../src/core/board/attention-inbox/attention-delivery';
import { planAttentionEngineTick, renderEngineMergeIntegrationStatus } from '../src/core/board/attention-inbox/attention-engine';
import { ENGINE_DUE_MERGE_RETRY_WAKE_MS, ENGINE_MERGE_REFUSAL_RETRY_MS, createAttentionEngineRunner, type AttentionEnginePortsV1 } from '../src/effects/board/attention-inbox/attention-engine';
import {
  REVIEW_COLLECT_TICK_MS, WATCHER_COLLECT_BACKOFF_MS, AttentionWatchError, AttentionWindowSlots, attentionLogPath,
  attentionQuotaWatcher, attentionReviewCollector, attentionWatchDoctorCheck, collectFinishedReviews,
  runAttentionWindow, serviceTerminalRepository, startAttentionWatch, type ReviewCollectPorts,
} from '../src/effects/board/attention-inbox/attention-watch';
import { sleepUntilHcEventOrDeadline } from '../src/effects/board/attention-inbox/attention-window';
import { startSupervisor } from '../src/effects/board/mailbox-daemon';
import { mailboxClientRequestAsync } from '../src/effects/board/mailbox-client';
import { startMailboxService } from '../src/effects/board/mailbox-service';
import { supervisorComposition, supervisorNoticeRoutes } from '../src/cli/commands/board/supervisor';
import { createBoardSupervisor, supervisorObservationCollector } from '../src/effects/board/supervisor';
import { openBbsCache } from '../src/effects/board/bbs-cache';
import { askQuestionStorePath } from '../src/effects/board/attention-inbox/ask-question';
import { acquireExclusiveDirectoryLock } from '../src/effects/locking/exclusive-directory-lock';
import { admitAttentionWatch } from '../src/effects/board/supervisor-watch';
import { registerRepoHarnessRepo } from '../src/effects/repo-registry';
import { childPidsDigest } from '../src/effects/board/board-snapshot/collect-seat-observations';
import { recordSeatSession } from '../src/effects/board/seats-dispatch/seat-reset-store';
import { advisorTimerDoctorCheck } from '../src/effects/board/attention-inbox/advisor-timer';
import { advisorTimerLogPath, appendAdvisorTimerLog } from '../src/effects/board/attention-inbox/advisor-timer-log';
import { ADVISOR_TIMER_START_COMMAND } from '../src/effects/board/attention-inbox/advisor-timer-shared';
import { busyRepositoryWorkerCount, isBusyWorkerStatus, parentWorkerCounts } from '../src/core/board/seats-dispatch/desk';
import { decodeBoard, projectBoard, seatTerminal } from '../src/core/board/board-snapshot/board';
import { BOARD_PROTOCOL, type BoardHostPortsV1, type BoardItemV1, type BoardPullRequestV1, type BoardSeatTerminalReadV1, type BoardTerminalV1, type BoardV1 } from '../src/core/board/board-contract';
import { BOARD_REAP_KIND, evaluateReapSeat, formatBoardReapText, type BoardReapSeatInputV1 } from '../src/core/board/attention-inbox/reap';
import { runBoardReap } from '../src/effects/board/attention-inbox/reap';
import { decodePlanBlock, PlanBlockError, planOrderIssues, planOrderUnits } from '../src/core/board/plan-block';
import { decodeReviewHazards, pathHazardHits, workflowEditAllowed } from '../src/core/board/acceptance-gate/hazards';
import type { PullRequestReadinessV2 } from '../src/core/publication/merge-readiness';
import { collectPullRequestMergeReadiness } from '../src/effects/publication/merge-readiness';
import {
  collectBoard, collectBoardAsync, collectBoardThrough, collectBoardThroughAsync,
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
import { boardMergeDecisions, classifyOwnerQuestionDefaultAction, expiredOwnerQuestionDefaults, nextOwnerQuestionDefaultDueMs, planRefusal, prHasCommentHold } from '../src/core/board/acceptance-gate/merge';
import { autopilotParkRequirement, autopilotParkRequirements, isAutopilotParkReleased, mergeHoldNeedsFullThread, readMergeHold, renderMergeHoldComment, renderMergeHoldReleaseComment } from '../src/core/board/merge-hold';
import { createOwnerQuestionDefaultRunner, executeExpiredOwnerQuestionDefaults, gitHubOwnerQuestionDefaultPorts } from '../src/effects/board/attention-inbox/owner-question-defaults';
import type { BoardPostPorts } from '../src/effects/board/attention-inbox/post';
import { canAbsorbIntoRunningUnit, clusterIssues, shouldHoldSingleIssueUnit, type ClusterIssue } from '../src/core/board/seats-dispatch/cluster';
import { projectBoardRetro, type RetroRunV1 } from '../src/core/board/acceptance-gate/retro';
import { writeNodeModulesInstallReceipt } from '../src/effects/state/coordination-worktree-topology';
import { AUTOPILOT_LOCAL_AUTHORITY, isAutopilotEnabled } from '../src/core/board/autopilot';
import { readAutopilotState, startAutopilot, stopAutopilot } from '../src/effects/board/seats-dispatch/autopilot-store';
import { runBoardCloseout } from '../src/effects/board/closeout';
import type { RunArchctxProcess } from '../src/core/architecture/contracts';
import { githubRemoteRepository, parseDecisionComment, parseRecordFindingEntries, parseRecordFindings, parseRefs } from '../src/core/board/source';
import { renderDependencyMigrationPlan } from '../src/core/board/board-snapshot/dependency-migration';
import { applyDependencyMigration, planDependencyMigration, runDependencyMigration } from '../src/effects/board/board-snapshot/dependency-migration';
import { advisorTimerHostPorts, attentionHostPorts, boardHostPorts } from '../src/effects/terminal/herdr-board-ports';
import { HerdrCoreError, hcSend, type HcEventStream, type HcStreamItem } from '../src/effects/terminal/herdr-core';
import type { HcLabels } from '../src/effects/terminal/herdr-labels';
import { ADVISOR_TRANSCRIPT_LINE_WITHHELD, AdvisorSeatError, advisorSeatSendFailure, advisorTranscriptLines, decodeAdvisorSeatTranscript, readAdvisorSeat, seatStatusMessage, SEAT_STATUS_MESSAGE_MAX_CHARS, sendToAdvisorSeat } from '../src/core/board/seats-dispatch/advisor-seat';
import { advisorTurnState } from '../src/core/board/seats-dispatch/advisor-turn-state';
import { decodeBoardParents, decodeBoardSeats, projectBoardSeats, joinBoardParents, type BoardParentsV1 } from '../src/core/board/board-snapshot/parents';
import { BoardSourceError } from '../src/core/board/source';
import { planDispatch } from '../src/core/board/seats-dispatch/dispatch';
import { agySeatBrief, buildSeatLaunch } from '../src/core/board/seats-dispatch/seat-launch';
import { DEFAULT_SEATS_CONFIG, defaultSeatsConfig } from '../src/core/board/seats-settings';
import { buildQuotaReport, decodeClaudeQuotaCapture, unknownQuotaReading } from '../src/core/board/seats-dispatch/quota';
import { HC_MIN_VERSION } from '../src/core/terminal/herdr-pin';
import { BoardParentsError, collectBoardParents, collectBoardParentsWithRepository } from '../src/effects/board/board-snapshot/parents';
import { deskState, hasDesk, hcStatusClass, isQueued, ISSUE_FLOW_WORKER_LIMIT, liveSeats, seatItem, seatPullRequest, workerLimit } from '../src/core/board/seats-dispatch/desk';
import { renderAcceptanceClaim, renderAcceptanceRecord, reviewPayloadFromReceipt, type ReviewPublishReceipt } from '../src/core/review/review-publish';
import { ReviewPublishError } from '../src/effects/review/review-publish';
import { planReview, type ReviewDecisionV1 } from '../src/core/board/acceptance-gate/review';
import { reviewGateSkip } from '../src/core/board/acceptance-gate/review-gate';
import { runReview, withReviewLock, type ReviewLockHold, type ReviewObserver } from '../src/effects/board/acceptance-gate/review';
import { reviewRunner } from '../src/cli/commands/board';
import { GitExecError } from '../src/effects/git/runner';
import type { ModelRelation } from '../src/core/review/acceptance-receipt';
import boardParentsFixture from './fixtures/board/board-parents.json';
import boardSeatsFixture from './fixtures/board/board-seats.json';

// Recorded on 2026-11-03: the two GraphQL reads of parent #1474 with the collector's own queries, the newest
// scheduled ci.yml run (cut to the fields the collector reads), and `hc ls --json` / `hc get --json` of five seat
// terminals on an isolated hc 0.1.17 core. t5 carries the repository label of another repository with the same parent.
const FIXTURES = join(import.meta.dir, 'fixtures/board');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
type Json = Record<string, any>;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// The blocked worker t1 last changed its status at 2026-11-02T23:18:42.936Z; the replay runs 11 minutes later.
const REPLAY_NOW = new Date(1_793_661_522_936 + 11 * 60_000);
// hc-ls.json is the unfiltered list. `ls --label` keeps the rows whose recorded labels match, as the live core did.
const HC = `#!${process.execPath}
const { readFileSync } = require('fs');
const args = process.argv.slice(2);
const gets = readFileSync(process.env.FIXTURES + '/hc-get.jsonl', 'utf8').trim().split('\\n').map(line => JSON.parse(line));
const labels = address => gets.find(get => get.address === address).labels;
if (args[0] === '--version') console.log('hc ' + process.env.HC_VERSION);
else if (args[0] === 'ls') {
  const wanted = args.flatMap((arg, at) => (args[at - 1] === '--label' ? [arg.split('=')] : []));
  const list = JSON.parse(readFileSync(process.env.FIXTURES + '/hc-ls.json', 'utf8'));
  console.log(JSON.stringify({ ...list, terminals: list.terminals.filter(row => wanted.every(([key, value]) => labels(row.address)[key] === value)) }));
} else if (args[0] === 'connect') {
  const req = JSON.parse(readFileSync(0, 'utf8').trim());
  const wanted = Object.entries(req.params?.labels ?? {});
  const terminals = gets.filter(row => wanted.every(([key, value]) => row.labels?.[key] === value));
  console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals } }));
} else if (args[0] === 'get') console.log(JSON.stringify(gets.find(get => get.address === args.at(-1))));
else process.exit(2);
`;

interface Replay {
  readonly parent?: (data: Json) => void;
  /** Splits the edited parent read into REST sub-issue pages. */
  readonly pages?: { readonly size: number };
  /** Older parent comment pages, newer page first. */
  readonly comments?: { readonly older: Json[][] };
  readonly pulls?: (data: Json) => void;
  /** Edits the recorded `archctx resolve` results of the open pull request files. */
  readonly owners?: (results: Json[]) => void;
  /** Replaces the recorded archctx process. */
  readonly archctx?: RunArchctxProcess;
  /** Replaces the hc host that replays the recorded terminals. */
  readonly host?: BoardHostPortsV1;
  /** The answer to the policy file read of the default branch; the default is a 404. */
  readonly policy?: GhAnswer;
  /** The answer to the protection read of one base branch; the default requires the one context `Required / CI` on every base. */
  readonly protection?: (base: string) => GhAnswer;
  /** `renamed` gives a recorded REST file its previous path. */
  readonly renamed?: (path: string) => string | undefined;
  /** The merge base that the compare read answers; the default is the base commit (the base tip has not moved). */
  readonly merge_base?: string;
  /** The full compare answer (`repos/<owner>/<repo>/compare/<base>...<head>` without `per_page=1`). */
  readonly compare?: (base: string, head: string) => GhAnswer;
  /**
   * The text of a file at the merge base, the base or the head commit of its pull request, for the contents read; undefined answers a
   * 404. A stacked head can be another PR's base, so a base commit of any PR reads as `base`.
   */
  readonly contents?: (path: string, side: 'merge_base' | 'base' | 'head') => string | undefined;
  /** The version that the fake hc reports; the recorded core reported 0.1.17. */
  readonly hcVersion?: string;
  readonly now?: Date;
  /** The open pull requests whose readiness is ready; the default is #1491. */
  readonly ready?: readonly number[];
  /** Optional REST answers for closed-issue body reads (`repos/<owner>/<repo>/issues/<n>`). */
  readonly issue_bodies?: Readonly<Record<number, GhAnswer>>;
  readonly autopilot?: { readonly low_tier_skip: boolean };
  /** Recorded host install profile (`local` default -> GraphQL batching; `cloud` -> REST only). */
  readonly profile?: 'local' | 'cloud';
}

function issueNode(data: Json, number: number): Json {
  return data.repository.issue.subIssues.nodes.find((node: Json) => node.number === number);
}

const CROSS_PARENT_REPOSITORY = 'aimpact-inc/byok-sdk';
const FOREIGN_REPOSITORY = 'astrozi-ai/mingli-ui';

/**
 * Moves parent #1474 into another repository and adds a closed sub-issue of a third repository with the number of #1475
 * and no tier label (#4267). The board repository keeps every recorded sub-issue and pull request. The twin's milestone
 * does not decode: the board reads only membership of a sub-issue in another repository.
 */
function crossRepositoryParent(data: Json): void {
  const home = data.repository.nameWithOwner;
  data.repository.nameWithOwner = CROSS_PARENT_REPOSITORY;
  data.repository.databaseId = 4267;
  const nodes = data.repository.issue.subIssues.nodes as Json[];
  for (const node of nodes) node.repository = { nameWithOwner: home };
  const twin = structuredClone(issueNode(data, 1475));
  nodes.push({ ...twin, state: 'CLOSED', labels: { ...twin.labels, nodes: [] }, milestone: {}, url: `https://github.com/${FOREIGN_REPOSITORY}/issues/1475`, repository: { nameWithOwner: FOREIGN_REPOSITORY } });
}

function qualifyParentRefs(data: Json): void {
  for (const pr of Object.values(data.repository) as Json[]) pr.body = pr.body.replaceAll('Refs #1474', `Refs ${CROSS_PARENT_REPOSITORY}#1474`);
}

/**
 * `replayInput` with the parent of `crossRepositoryParent`, named as `aimpact-inc/byok-sdk#1474` from the board repository.
 * The pull requests name the parent as `aimpact-inc/byok-sdk#1474`: a bare `#1474` names an issue of the board repository.
 */
function crossRepositoryInput(options: Replay, calls: string[][] = []): BoardCollectInput {
  const input = replayInput({
    ...options,
    parent: (data) => { crossRepositoryParent(data); options.parent?.(data); },
    pulls: (data) => { qualifyParentRefs(data); options.pulls?.(data); },
  });
  const home = { status: 0, stdout: JSON.stringify({ id: 1186405141, full_name: 'Ancienttwo/repo-harness', default_branch: 'main' }) };
  return {
    ...input,
    parent_repository: CROSS_PARENT_REPOSITORY,
    gh_runner: (args) => { calls.push([...args]); return args[3] === 'repos/{owner}/{repo}' ? home : input.gh_runner!(args); },
  };
}

function subIssuePages(read: Json, size: number): Json[] {
  const { nodes } = read.data.repository.issue.subIssues;
  const count = Math.ceil(nodes.length / size);
  return Array.from({ length: count }, (_, at) => {
    const page = structuredClone(read);
    page.data.repository.issue.subIssues = { pageInfo: { hasNextPage: at < count - 1, endCursor: `c${at + 1}` }, nodes: nodes.slice(at * size, (at + 1) * size) };
    return page;
  });
}

function comment(body: string, createdAt: string): Json {
  return { url: `https://github.com/Ancienttwo/repo-harness/issues/1#issuecomment-${Date.parse(createdAt)}`, createdAt, authorAssociation: 'OWNER', body };
}

// `gh api` of an absent path, as the live CLI answers it: exit 1, the JSON body on stdout, the message on stderr.
const POLICY_ABSENT = { status: 1, stdout: '{"message":"Not Found","status":"404"}', stderr: 'gh: Not Found (HTTP 404)' };
const POLICY_OFF = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"publication":{"acceptance_merge":"off"}}').toString('base64') }) };

function replay(options: Replay = {}): BoardV1 {
  return collectBoard(replayInput(options));
}

function replayInput(options: Replay): BoardCollectInput {
  const root = tmpWorkspace('board'); roots.push(root);
  if (options.autopilot !== undefined) {
    initGitRepo(root);
    const { path, state } = startAutopilot({ repo_root: root, source: AUTOPILOT_LOCAL_AUTHORITY, now: REPLAY_NOW });
    if (!options.autopilot.low_tier_skip) writeFileSync(path, JSON.stringify({ ...state, low_tier_skip: false }));
  }
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/hc'), HC); chmodSync(join(root, 'bin/hc'), 0o755);
  const parent = JSON.parse(fixture('parent-1474.graphql.json')); options.parent?.(parent.data);
  const parentPages = options.pages === undefined ? [parent] : subIssuePages(parent, options.pages.size);
  const pulls = JSON.parse(fixture('pull-requests-1474.graphql.json')); options.pulls?.(pulls.data);
  const resolved = JSON.parse(fixture('archctx-resolve-1474.json')); options.owners?.(resolved.data.results);
  const answer = (value: unknown) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) });
  return {
    repo_root: root,
    parent: 1474,
    env: profileEnv(root, options.profile ?? 'local'),
    now: () => options.now ?? REPLAY_NOW,
    host: options.host ?? boardHostPorts({ env: { PATH: `${join(root, 'bin')}:/bin:/usr/bin`, FIXTURES, HC_VERSION: options.hcVersion ?? HC_MIN_VERSION } }),
    gh_runner: (args) => {
      if (args[0] === 'repo') return answer({ nameWithOwner: 'Ancienttwo/repo-harness' });
      const gqlParentReply = boardGraphqlFixture(args, parentPages, options.comments?.older, pulls.data.repository);
      if (gqlParentReply !== undefined) return gqlParentReply;
      const gqlPullReply = boardGraphqlPullFixture(args, pulls.data.repository, options.renamed);
      if (gqlPullReply !== undefined) return gqlPullReply;
      const parentReply = boardRestFixture(args, parentPages, options.comments?.older, pulls.data.repository);
      if (parentReply !== undefined) return parentReply;
      const pullReply = boardRestPullFixture(args, pulls.data.repository, options.renamed);
      if (pullReply !== undefined) return pullReply;
      if (args.some(arg => arg.includes('actions/workflows/ci.yml/runs'))) return answer(fixture('daily-run.json'));
      if (args.includes('repos/Ancienttwo/repo-harness/contents/.ai/harness/policy.json?ref=main')) return options.policy ?? POLICY_ABSENT;
      const protection = args.find(arg => /^repos\/Ancienttwo\/repo-harness\/branches\/[^/]+\/protection$/u.test(arg));
      if (protection !== undefined) {
        const base = decodeURIComponent(protection.split('/')[4]!);
        return options.protection?.(base) ?? answer({ required_status_checks: { contexts: ['Required / CI'] } });
      }
      const issueRead = args.map(arg => /^repos\/Ancienttwo\/repo-harness\/issues\/(\d+)$/u.exec(arg)).find(match => match !== null);
      if (issueRead) {
        const number = Number(issueRead[1]);
        const override = options.issue_bodies?.[number];
        if (override !== undefined) return override;
        const node = parentPages.flatMap(page => page.data.repository.issue.subIssues.nodes).find((entry: Json) => entry.number === number);
        return answer({
          number,
          body: typeof node?.body === 'string' ? node.body : '',
          labels: (node?.labels?.nodes ?? []).map((entry: Json) => ({ name: entry.name })),
        });
      }
      const compare = args.map(arg => /^repos\/Ancienttwo\/repo-harness\/compare\/([0-9a-f]{40})\.\.\.[0-9a-f]{40}\?per_page=1$/u.exec(arg)).find(match => match !== null);
      if (compare) return answer({ merge_base_commit: { sha: options.merge_base ?? compare[1] } });
      const fullCompare = args.map(arg => /^repos\/Ancienttwo\/repo-harness\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/u.exec(arg)).find(match => match !== null);
      if (fullCompare) return options.compare ? options.compare(fullCompare[1]!, fullCompare[2]!) : answer({ status: 'ahead', behind_by: 0, files: [] });
      const contents = args.map(arg => /^repos\/Ancienttwo\/repo-harness\/contents\/(.+)\?ref=([0-9a-f]{40})$/u.exec(arg)).find(match => match !== null);
      if (contents) {
        const prs = Object.values(pulls.data.repository) as Json[];
        const side = contents[2] === options.merge_base ? 'merge_base' : prs.some(pr => pr?.baseRefOid === contents[2]) ? 'base' : 'head';
        const text = options.contents?.(decodeURIComponent(contents[1]!), side);
        return text === undefined ? POLICY_ABSENT : answer({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    },
    // #1491 is the only PR that the recorded data shows as accepted; the readiness projection has its own suite.
    readiness: (selection) => ({ ...selection, protocol: 2, kind: 'repo-harness-pull-request-readiness', ready: (options.ready ?? [1491]).includes(selection.pr_number), blockers: [] }) as unknown as PullRequestReadinessV2,
    // archctx 0.11.2 at d0f4223f4 on the files of the open PRs. A request gets the recorded result of each of its
    // paths, in its order; exit 2 when one is ambiguous. An unrecorded path fails the test.
    archctx: {
      run: options.archctx ?? ((_binary, args) => {
        if (args[0] !== 'resolve' || args[1] !== '--paths-from') throw new Error(`unexpected archctx call: ${args.join(' ')}`);
        const results = readFileSync(args[2]!, 'utf8').trim().split('\n').map((path) => {
          const result = resolved.data.results.find((entry: Json) => entry.path === path);
          if (result === undefined) throw new Error(`no recorded archctx result for ${path}`);
          return result;
        });
        const status = results.some((result: Json) => result.ambiguous) ? 2 : 0;
        return { status, signal: null, stdout: JSON.stringify({ ...resolved, data: { results } }), stderr: '' };
      }),
    },
  };
}

function rules(board: BoardV1): BoardRuleId[] {
  return evaluateBoardAttention(board).findings.map(finding => finding.rule);
}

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

test('board selection and projection use the same refs outside code and quotes', () => {
  for (const example of ['`Refs #1476`', '```\nRefs #1476\n```', '> Refs #1476']) {
    const board = (body: string) => replay({ pulls: (data) => { data.repository.pr1491.body = body; } });
    expect(board(example).pull_requests.some(pr => pr.number === 1491)).toBe(false);
    expect(board(`${example}\n\nRefs: #1475`).pull_requests.find(pr => pr.number === 1491)!.refs).toEqual([1475]);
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

test('Low acceptance uses the effective tier of every linked issue: a Low closing issue with a High or unobserved ref is not accepted by tier', () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const via = (refs: string) => replay({
    parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:low' }); issueNode(data, 1476).labels.nodes.push({ name: 'tier:high' }); },
    pulls: (data) => {
      const { pr1494 } = data.repository;
      asSmallFix(pr1494);
      pr1494.body += refs;
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(green);
    },
  }).pull_requests.find(pr => pr.number === 1494)!.acceptance.status;
  expect([via(''), via('\nRefs #1476\n'), via('\nRefs #1460\n')]).toEqual(['accepted', 'not_accepted', 'not_accepted']);
});

test('Low tier covers ordinary changes of any size even without tier: labels; High, ADR, High-list, owner-park, blockingReview, and off-board refs hold higher tiers', () => {
  // #1494 closes only #1479.
  const tier = (files: Json[], head = 'feat/1479-notify-relay', label: string | null = 'tier:low', extra: { renamed?: Record<string, string>; comments?: Json[] } = {}) => replay({
    owners: (results) => { results.push(...[...files.map(file => file.path), ...Object.values(extra.renamed ?? {})].map(path => ({ path, matched: false, ambiguous: false, owningCapabilityId: null }))); },
    parent: (data) => { if (label !== null) issueNode(data, 1479).labels.nodes.push({ name: label }); },
    pulls: (data) => {
      Object.assign(data.repository.pr1494, { headRefName: head, files: { totalCount: files.length, nodes: files } });
      // The fixture has unresolved FAIL records of an older head; a review history keeps the review rule, so the cases start without one.
      data.repository.pr1494.comments.nodes = extra.comments ?? [];
    },
    renamed: path => extra.renamed?.[path],
  }).pull_requests.find(pr => pr.number === 1494)!.tier;
  const file = (path: string, additions: number, deletions: number) => ({ path, additions, deletions });
  const fix = [file('src/a.ts', 30, 10), file('tests/a.test.ts', 300, 0)];
  expect([
    tier(fix, undefined, 'tier:medium'),
    tier(fix, undefined, null),
    tier(fix, undefined, 'tier:high'),
    tier([file('src/a.ts', 100, 20)], undefined, 'tier:medium'),
    tier([file('src/a.ts', 600, 250)], undefined, null),
  ]).toEqual(['low', 'low', 'high', 'low', 'low']);
  expect([
    tier([file('src/a.ts', 30, 20)]),
    tier([file('src/a.ts', 30, 21)]),
    tier([{ path: 'src/a.ts', additions: 1 }]),
    tier([file('docs/a.md', 300, 0)]),
    tier([file('README.md', 300, 0)]),
    tier([file('docs/architecture/archimap.html', 300, 0)]),
    tier([file('tests/a.test.ts', 300, 0)]),
    tier([file('src/a.ts', 300, 0)], 'archctx/projection'),
  ]).toEqual(['low', 'low', 'low', 'low', 'low', 'low', 'low', 'low']);
  // Ordinary renames stay Low, while a rename from an owner-park / High-list path holds Medium (or High for I1/I2).
  expect([
    tier([file('tests/moved.ts', 0, 0)], undefined, 'tier:medium', { renamed: { 'tests/moved.ts': 'src/moved.ts' } }),
    tier([file('src/helper.ts', 0, 0)], undefined, 'tier:medium', { renamed: { 'src/helper.ts': 'tests/helper.ts' } }),
    tier([file('scripts/owner-steps.sh', 1, 0)], undefined, 'tier:medium', { renamed: { 'scripts/owner-steps.sh': 'scripts/release-owner-steps.sh' } }),
    tier([file('src/renamed.ts', 1, 0)], undefined, null, { renamed: { 'src/renamed.ts': 'src/core/security/credentials.ts' } }),
  ]).toEqual(['low', 'low', 'medium', 'high']);
  // Product spec (docs/spec.md) and architecture decisions (docs/adr/) hold a Medium floor even when small or unlabeled; tier:high still raises it, and a rename source holds the floor.
  expect([
    tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, 'tier:low'),
    tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, null),
    tier([file('docs/adr/ADR-0008-contract.md', 20, 0)], undefined, 'tier:high'),
    tier([file('docs/notes.md', 5, 0)], undefined, 'tier:low', { renamed: { 'docs/notes.md': 'docs/adr/ADR-0008-contract.md' } }),
    tier([file('docs/spec.md', 12, 4)], undefined, 'tier:low'),
    tier([file('docs/spec.md', 12, 4)], undefined, null),
    tier([file('docs/spec.md', 12, 4)], undefined, 'tier:high'),
    tier([file('docs/notes.md', 5, 0)], undefined, 'tier:low', { renamed: { 'docs/notes.md': 'docs/spec.md' } }),
  ]).toEqual(['medium', 'medium', 'high', 'medium', 'medium', 'medium', 'high', 'medium']);
  // A blocking review keeps the review rule: an unresolved FAIL holds Medium even when labeled tier:low or unlabeled.
  const failReceipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1, subject_sha: 'e'.repeat(40), risk_tier: 'medium',
    reviewer: { harness: 'codex', actual_model: 'gpt-6.2-sol' }, verdict: 'FAIL', model_relation: 'different-family', summary: 'Failed.',
    findings: [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run it.', evidence: 'Broken.', fix: 'Fix it.' }],
  };
  const claimAt = '2026-11-02T20:00:00Z';
  const failed = [
    comment(renderAcceptanceClaim(failReceipt), claimAt),
    comment(renderAcceptanceRecord(failReceipt, `https://github.com/Ancienttwo/repo-harness/pull/1494#issuecomment-${Date.parse(claimAt)}`), '2026-11-02T20:01:00Z'),
  ];
  expect([
    tier(fix, undefined, 'tier:medium', { comments: failed }),
    tier(fix, undefined, 'tier:low', { comments: failed }),
    tier(fix, undefined, null, { comments: failed }),
  ]).toEqual(['medium', 'medium', 'medium']);
});

test('High acceptance: PASS rows of the head from two distinct claims, one recorded different-family; second_review and A10 project the same rule', () => {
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
  const dualPath = (pr: Json) => { pr.files.nodes.push({ path: 'src/core/security/credentials.ts', additions: 1, deletions: 0 }); pr.files.totalCount += 1; };
  const owners = (results: Json[]) => { results.push({ path: 'src/core/security/credentials.ts', matched: false, ambiguous: false, owningCapabilityId: null }); };
  const board = replay({
    owners,
    parent,
    pulls: (data) => {
      const { pr1491, pr1494, pr1499 } = data.repository;
      dualPath(pr1491);
      withoutHazards(pr1494);
      pr1494.body += '\nCloses #1460\n';
      for (const [pr, harness] of [[pr1494, 'pi'], [pr1499, 'claude']] as const) {
        const seat = harness === 'claude' ? 'reviewer' : 'gatekeeper';
        pr.comments.nodes.push(comment(renderAcceptanceClaim(receipt(harness, pr.headRefOid), undefined, seat), claimAt(1)));
        pr.comments.nodes.push(comment(renderAcceptanceRecord(receipt(harness, pr.headRefOid), claimUrl(1, `pull/${pr.number}`), undefined, seat), '2026-11-02T22:00:00Z'));
      }
    },
  });
  // One different-family PASS accepts a head off I1/I2 paths: #1494 (unknown tier) and #1499 (a `.github/**` change, High tier) take the Medium rule.
  expect(board.pull_requests.map(pr => [pr.number, pr.tier, pr.dual_review, pr.second_review, pr.acceptance.status])).toEqual([
    [1491, 'high', true, 'pending', 'not_accepted'], [1494, null, false, 'not_required', 'accepted'], [1499, 'high', false, 'not_required', 'accepted'],
  ]);
  // A Claude writer claim no longer skips the second review: A10 reads the open, non-draft #1491, whose gatekeeper passed the head.
  expect(evaluateBoardAttention(board).findings.filter(finding => finding.rule === 'A10').map(finding => finding.pull_requests)).toEqual([[1491]]);
  // The gatekeeper verdict reads the rows of the head that are not the reviewer's: #1491 and #1494 each hold a Pi Codex PASS row, and #1499 holds only its Claude reviewer row.
  expect(board.pull_requests.map(pr => [pr.number, pr.gatekeeper_review])).toEqual([[1491, 'pass'], [1494, 'pass'], [1499, 'none']]);
  // A10 waits for the gatekeeper PASS (#2910): a pending second review of a head that no other seat reviewed, or that another seat failed, is no finding yet.
  const relay = (gatekeeper_review: BoardPullRequestV1['gatekeeper_review']) => evaluateBoardAttention({
    ...board,
    pull_requests: board.pull_requests.map(pr => pr.number === 1491 ? { ...pr, second_review: 'pending', gatekeeper_review } : pr),
  } as BoardV1).findings.filter(finding => finding.rule === 'A10').map(finding => finding.pull_requests);
  const verdicts: BoardPullRequestV1['gatekeeper_review'][] = ['pass', 'none', 'fail', 'unknown'];
  expect(verdicts.map(relay)).toEqual([[[1491]], [], [], []]);
  // A row: the reviewer, the claim line it cites, its relation (null drops the line), verdict, subject (default the head), round, model and optional Seat:.
  type Row = readonly [harness: 'claude' | 'codex' | 'pi', claimLine: string, relation?: ModelRelation | null, verdict?: 'PASS' | 'FAIL', sha?: string, round?: number, model?: string, seat?: 'gatekeeper' | 'reviewer'];
  const OLD = 'e'.repeat(40);
  const head = (rows: readonly Row[], tier = 'tier:high', compareFiles: readonly Json[] = [{ filename: 'src/a.ts', status: 'modified' }]) => replay({
    owners,
    parent: (data) => { parent(data); const labels = issueNode(data, 1475).labels.nodes; labels[labels.length - 1] = { name: tier }; },
    compare: () => ({ status: 0, stdout: JSON.stringify({ status: 'ahead', behind_by: 0, files: compareFiles }) }),
    pulls: (data) => {
      const { pr1491 } = data.repository;
      if (tier === 'tier:high') dualPath(pr1491);
      // Claims 1-3 are round 1 of the head; claims 4 and 6 are round 1 of an earlier head; claim 5 is round 2 and claims 7-8 round 4 of the head.
      const claims: readonly (readonly [number, string, number])[] = [[1, pr1491.headRefOid, 1], [2, pr1491.headRefOid, 1], [3, pr1491.headRefOid, 1], [4, OLD, 1], [5, pr1491.headRefOid, 2], [6, OLD, 1], [7, pr1491.headRefOid, 4], [8, pr1491.headRefOid, 4]];
      pr1491.comments.nodes.push(...claims.map(([n, sha, round]) => comment(renderAcceptanceClaim(receipt('codex', sha, 'different-family', 'PASS', round)), claimAt(n))));
      pr1491.comments.nodes.push(...rows.map(([harness, claimLine, relation = 'different-family', verdict = 'PASS', sha = pr1491.headRefOid, round = 1, model, seat = harness === 'claude' ? 'reviewer' : 'gatekeeper'], at) => {
        const body = renderAcceptanceRecord(receipt(harness, sha, relation ?? 'unknown', verdict, round, model), claimLine, undefined, seat);
        return comment(relation === null ? body.replace(/^Model relation: .*\n/mu, '') : body, `2026-11-02T22:0${at}:00Z`);
      }));
    },
  });
  const gatekeeper: Row = ['pi', claimUrl(1)];
  const cases: readonly (readonly [readonly Row[], string, string])[] = [
    [[gatekeeper, ['claude', claimUrl(2), 'same-family']], 'accepted', 'recorded'],
    [[gatekeeper, ['codex', claimUrl(2)]], 'accepted', 'not_required'],
    // A High head past round 3 never accepts (#3862 caps acceptance at round 3).
    [[['pi', claimUrl(7), 'different-family', 'PASS', undefined, 4], ['claude', claimUrl(8), 'same-family', 'PASS', undefined, 4]], 'not_accepted', 'recorded'],
    // The Claude writer's gatekeeper alone waits for the Claude reviewer.
    [[gatekeeper], 'not_accepted', 'pending'],
    // One claim cited by its pull and its issues URL is one review.
    [[gatekeeper, ['codex', claimUrl(1, 'issues/1491')]], 'not_accepted', 'pending'],
    // A blank, malformed or unknown claim proves no review; so does a claim of an earlier head or of another round.
    [[gatekeeper, ['codex', '']], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', 'see above']], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', claimUrl(9)]], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', claimUrl(4)]], 'not_accepted', 'pending'],
    [[gatekeeper, ['codex', claimUrl(5)]], 'not_accepted', 'pending'],
    // No row recorded different-family: `unknown` (an unknown writer family) or no relation line.
    [[['pi', claimUrl(1), 'unknown'], ['claude', claimUrl(2), 'same-family']], 'not_accepted', 'recorded'],
    [[['pi', claimUrl(1), null], ['codex', claimUrl(2), null]], 'not_accepted', 'pending'],
    // A FAIL row of the head withholds the rule from both projections.
    [[gatekeeper, ['codex', claimUrl(2)], ['codex', claimUrl(3), 'same-family', 'FAIL']], 'not_accepted', 'pending'],
    // Rows of an earlier head do not count for the head.
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['codex', claimUrl(6), 'different-family', 'PASS', OLD]], 'not_accepted', 'pending'],
    // A fix round (#3187): the gatekeeper PASS of the earlier head carries past the newer reviewer FAIL, so only the reviewer reviews the fix head.
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD]], 'not_accepted', 'pending'],
    [[['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]], 'accepted', 'recorded'],
  ];
  const projected = cases.map(([rows]) => head(rows));
  const pr1491 = (projection: BoardV1) => projection.pull_requests.find(pr => pr.number === 1491)!;
  expect(projected.map(pr1491).map(pr => [pr.acceptance.status, pr.second_review] as string[])).toEqual(cases.map(([, status, claude]) => [status, claude]));
  expect(pr1491(projected[projected.length - 1]!).carried_fix_confined).toBe(true);
  // A fix delta outside the finding files carries (#3884); a fix delta on an I1/I2 path does not.
  expect(pr1491(head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]],
    'tier:high',
    [{ filename: 'src/a.ts', status: 'modified' }, { filename: 'src/other.ts', status: 'modified' }],
  ))).toMatchObject({ acceptance: { status: 'accepted' }, carried_fix_confined: true });
  const unconfinedCompare = [{ filename: 'src/a.ts', status: 'modified' }, { filename: 'src/core/security/credentials.ts', status: 'modified' }];
  const unconfinedPending = pr1491(head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD]],
    'tier:high',
    unconfinedCompare,
  ));
  expect([unconfinedPending.acceptance.status, unconfinedPending.second_review, unconfinedPending.carried_fix_confined]).toEqual(['not_accepted', 'pending', false]);
  const unconfinedWithR2Pass = pr1491(head(
    [['pi', claimUrl(4), 'different-family', 'PASS', OLD], ['claude', claimUrl(6), 'same-family', 'FAIL', OLD], ['claude', claimUrl(5), 'same-family', 'PASS', undefined, 2]],
    'tier:high',
    unconfinedCompare,
  ));
  expect([unconfinedWithR2Pass.acceptance.status, unconfinedWithR2Pass.carried_fix_confined]).toEqual(['not_accepted', false]);
  expect(evaluateBoardAttention(projected[1]!).findings.filter(finding => finding.rule === 'A10')).toEqual([]);
  // Explicit Seat: header attributes a non-Anthropic reviewer without reading local seats config.
  const reviewed = head([gatekeeper, ['pi', claimUrl(2), 'different-family', 'PASS', undefined, 1, 'magpie/cursor/deepseek-v41-flash-1017', 'reviewer']]);
  expect([pr1491(reviewed).acceptance.status, pr1491(reviewed).second_review]).toEqual(['accepted', 'recorded']);
  const waiting = head([gatekeeper]);
  expect(pr1491(waiting).second_review).toBe('pending');
  expect(evaluateBoardAttention(waiting).findings.find(finding => finding.rule === 'A10')?.message).toContain('no review of that head from the reviewer seat; start the reviewer seat');
  // Medium needs one claimed PASS row recorded different-family; a same-family PASS alone, or an unclaimed one, does not accept (#2084).
  expect(([[gatekeeper], [['claude', claimUrl(1), 'same-family']], [['pi', '']]] as const).map(rows => pr1491(head(rows, 'tier:medium')).acceptance.status)).toEqual(['accepted', 'not_accepted', 'not_accepted']);
  // The writer claim bound to the head branch gives the family that the Medium review seat differs from; #1494 links an issue outside the board.
  expect(board.pull_requests.map(pr => pr.writer_family)).toEqual(['anthropic', null, 'openai']);
  // A claim without a Model line names no family (Runtime is not read), a Pi writer takes the family of its model, and linked issues whose claims of the branch disagree give none; agreeing issues keep it.
  const projectWriter = (edit: (data: Json) => void, pulls?: (data: Json) => void) => pr1491(replay({ parent: (data) => { parent(data); edit(data); }, pulls }));
  const family = (edit: (data: Json) => void, pulls?: (data: Json) => void) => projectWriter(edit, pulls).writer_family;
  const refs1479 = (data: Json) => { data.repository.pr1491.body += '\nRefs #1479\n'; };
  const second = (model: string) => (data: Json) => { issueNode(data, 1479).comments.nodes.push(claim(model, 'feat/1475-hc-transport')); };
  expect(projectWriter(second('claude-opus-5-5'), refs1479)).toMatchObject({
    writer_models: ['claude-sonnet-5-5', 'claude-opus-5-5'], writer_family: 'anthropic',
  });
  expect(['gpt-6.1-terra', 'magpie/codex/gpt-6.1-terra'].map(model => family(second(model), data => {
    data.repository.pr1491.body = 'Closes #1479';
  }))).toEqual(['openai', 'openai']);
  expect([
    family((data) => { const node = issueNode(data, 1475).comments.nodes.find((entry: Json) => entry.body.includes('Model: claude')); node.body = node.body.replace(/\nModel: .*/u, ''); }),
    family((data) => { const node = issueNode(data, 1475).comments.nodes.find((entry: Json) => entry.body.includes('Model: claude')); node.body = node.body.replace(/Model: .*/u, 'Model: magpie/deepseek-v4'); }),
    family(second('gpt-5.5'), refs1479),
    family(second('claude-opus-5-5'), refs1479),
    // A bundled issue without its own claim of the branch is ignored; with no claim of the branch at all there is no family.
    family(() => {}, refs1479),
    family((data) => { const nodes = issueNode(data, 1475).comments.nodes; nodes.splice(0, nodes.length, ...nodes.filter((entry: Json) => !entry.body.startsWith('repo-harness issue claim'))); }),
  ]).toEqual([null, 'deepseek', null, 'anthropic', 'anthropic', null]);
});

test('replay: the recorded #1474 reads project to a board, and its findings come from the recorded state', () => {
  const board = replay();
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
  const subjectLine = replay({ pulls: data => data.repository.pr1491.comments.nodes.push(comment(`repo-harness acceptance record\nSubject: ${data.repository.pr1491.headRefOid}. Round 7 (gatekeeper, fresh Claude context, read-only): PASS.\n`, '2026-11-02T22:00:00Z')) });
  expect(subjectLine.pull_requests[0]!.acceptance).toMatchObject({ status: 'unknown', reason: 'acceptance_record_unparsed' });
  expect(board.plan).toMatchObject({ status: 'unavailable', reason: 'plan block invalid: the plan comment has 0 fenced json blocks, expected 1' });
  expect(board.daily_run).toMatchObject({ status: 'observed', conclusion: 'failure', open_repair_issues: [] });
  expect(board.tooling).toEqual({ hc: { status: 'observed', version: HC_MIN_VERSION, min_version: HC_MIN_VERSION }, herdr_app: { status: 'not_pinned' } });
  expect(board.execution.status === 'observed' && board.execution.terminals.map(terminal => terminal.seat_status === 'observed'
    ? [terminal.address, terminal.seat, terminal.issue, terminal.status, terminal.agent] : [terminal.address, terminal.reason, terminal.agent])).toEqual([
    ['t1', 'worker', 1476, 'blocked', 'codex'], ['t2', 'worker', 1475, 'done', 'claude-code'],
    ['t3', 'orchestrator', null, 'idle', null], ['t4', 'seat_label_missing', 'sleep'],
  ]);
  // One hc core holds seats of two repositories with parent #1474; each board reads only its own repository id.
  const foreign = replay({ parent: (data) => { data.repository.databaseId = 987654321; } });
  expect(foreign.execution.status === 'observed' && foreign.execution.terminals.map(terminal => terminal.address)).toEqual(['t5']);
  // No terminal carries both labels: the seats are not labelled, which is not "no stuck seats".
  expect(replay({ parent: (data) => { data.repository.databaseId = 1; } }).execution).toEqual({ status: 'unavailable', reason: 'no_seat_terminals' });

  const attention = evaluateBoardAttention(board);
  expect(attention.findings.map(finding => [finding.rule, finding.route, finding.pull_requests, finding.terminals])).toEqual([
    ['A3', 'orchestrator', [], ['t1']],
    ['A7', 'orchestrator', [], []],
    // #1491 links an issue without a tier label: the Medium rule takes one review, so A10 has no second review to start (#3885).
    // #1475 and #1479 hold boundary questions whose `Re:` answer is in another thread or missing.
    ['A16', 'orchestrator', [], []],
    ['A16', 'orchestrator', [], []],
    ['A16', 'orchestrator', [], []],
    // The recorded seats carry no Herdr.app `where` label, so no pane shows them.
    ['A21', 'orchestrator', [1499], ['t1']],
    ['A21', 'orchestrator', [1491], ['t2']],
    ['A21', 'orchestrator', [], ['t3']],
    ['R2', 'advisor', [1494, 1499], []],
  ]);
  // t4 has no seat label: the board does not guess its seat. The plan comment has no block, so R1 and R4 wait.
  // #1494 and #1499 change `.github/` and their items carry no tier label, so R3 waits.
  // No open pull request changes a path on the High list, so R5 has no entry.
  expect(attention.unevaluated.map(entry => [entry.rule, entry.reason, entry.subject])).toEqual([
    ['A3', 'seat_label_missing', 't4'],
    ['A4', 'seat_label_missing', 't4'],
    ['A13', 'seat_label_missing', 't4'],
    ['A19', 'seat_label_missing', 't4'],
    ['R1', 'plan_unavailable', 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-6588782468'],
    ['R3', 'tier_label_missing', '#1494 #1479'],
    ['R3', 'tier_label_missing', '#1499 #1476'],
    ['R4', 'plan_unavailable', null],
    ['R7', 'plan_unavailable', null],
    ['R8', 'plan_unavailable', null],
  ]);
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
      return json({ path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: pr(1491).headRefOid, status: 'completed', conclusion: 'success',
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

test('board read: the readiness reads of one board share one answer for the repository identity and each base-commit fact; the identity and stack fences and a failed read run again', () => {
  const run = (failRepository: () => boolean) => {
    const input = replayInput({});
    const board = input.gh_runner!;
    const readiness = recordedReadinessGh(failRepository);
    const calls: string[] = [];
    // A readiness read names the repository or ends with the host; the board reads do neither.
    const gh: BoardCollectInput['gh_runner'] = (args) => {
      calls.push(args.join(' '));
      return args.at(-1) === 'github.com' || args.includes('github.com/Ancienttwo/repo-harness') ? readiness(args) : board(args);
    };
    return { board: collectBoard({ ...input, readiness: undefined, gh_runner: gh }), calls, readiness };
  };
  const count = (calls: readonly string[], prefix: string) => calls.filter(call => call.startsWith(prefix)).length;
  const { board, calls, readiness } = run(() => false);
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
  const failed = run(() => repositoryReads++ === 0);
  expect(failed.board.pull_requests[0]!.merge_readiness).toMatchObject({ ready: false, blockers: [{ code: 'provider_unavailable' }] });
  expect(count(failed.calls, 'api repos/Ancienttwo/repo-harness --hostname')).toBe(2);
});

test('keyed sources: an unchanged REST board runs readiness once; a new review, thread reply, check conclusion or max age reads that pull request again', () => {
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
  const first = read();
  const observed = (board: BoardV1) => board.pull_requests.filter(pr => pr.state === 'open').map(pr => [pr.number, pr.merge_readiness_observed_at]);
  expect(observed(first)).toEqual([1491, 1494, 1499].map(number => [number, REPLAY_NOW.toISOString()]));
  for (const pr of first.pull_requests.filter(entry => entry.state === 'open')) {
    expect(pr.merge_readiness).toEqual(collectPullRequestMergeReadiness({ provider_repository_id: '1186405141', repository: 'Ancienttwo/repo-harness', pr_number: pr.number,
      expected_head_sha: pr.head_sha, expected_base_sha: pr.base_sha, repo_root: '/nonexistent', gh_runner: readiness }));
  }

  // Second read with no PR change reuses every open PR readiness answer.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 60_000);
  const second = read();
  expect(calls).toEqual([]);
  expect(second.pull_requests).toEqual(first.pull_requests);

  // A new review updates PR updated_at on #1499 and re-reads only #1499.
  const tReview = now;
  editPull1499 = pr => { pr.updated_at = '2026-11-02T21:30:00Z'; };
  const third = read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1499 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1491|1494) --hostname/u.test(call))).toEqual([]);
  expect(observed(third)).toEqual([[1491, REPLAY_NOW.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tReview.toISOString()]]);

  // A review thread reply or resolved-with-reply increments review_comments even at the same updated_at.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 120_000);
  const tThread = now;
  editPull1499 = pr => { pr.updated_at = '2026-11-02T21:30:00Z'; pr.review_comments = 1; };
  const fourth = read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1499 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1491|1494) --hostname/u.test(call))).toEqual([]);
  expect(observed(fourth)).toEqual([[1491, REPLAY_NOW.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tThread.toISOString()]]);

  // A new check conclusion on #1491 changes its key even when updated_at and review_comments do not move.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + 180_000);
  const tCheck = now;
  editChecks1491 = pages => { pages[0].check_runs.find((run: Json) => run.name === 'Required / CI').conclusion = 'failure'; };
  const fifth = read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1491 --hostname'))).toHaveLength(2);
  expect(calls.filter(call => /^api repos\/Ancienttwo\/repo-harness\/pulls\/(1494|1499) --hostname/u.test(call))).toEqual([]);
  expect(observed(fifth)).toEqual([[1491, tCheck.toISOString()], [1494, REPLAY_NOW.toISOString()], [1499, tThread.toISOString()]]);

  // Stored entries expire at KEYED_SOURCE_MAX_AGE_MS.
  calls = [];
  now = new Date(REPLAY_NOW.getTime() + KEYED_SOURCE_MAX_AGE_MS);
  read();
  expect(calls.filter(call => call.startsWith('api repos/Ancienttwo/repo-harness/pulls/1494 --hostname'))).toHaveLength(2);
});

test('keyed sources reuse an observed key until it changes or ages out, skip thread-resolution blockers, and fail closed on missing inputs', () => {
  const input = replayInput({});
  const sources = createKeyedSources();
  let reads = 0;
  let blockers: PullRequestReadinessV2['blockers'] = [];
  const observe = () => {
    reads++;
    return {
      ...input.readiness!({ provider_repository_id: '1186405141', repository: 'Ancienttwo/repo-harness', pr_number: 1491,
        expected_head_sha: 'a'.repeat(40), expected_base_sha: 'b'.repeat(40) }),
      ready: blockers.length === 0,
      blockers,
    };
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
    runMissing(REPLAY_NOW);
    runMissing(next);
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
  const readAsync = () => collectBoardThroughAsync({ ...input, gh_runner: gh, now: () => now }, sources);

  // Pass 1 reads merged #1462 and closed #1492 and stores both in KeyedSources.
  const first = await readAsync();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492')).length).toBeGreaterThan(0);

  // Pass 2 through the same store issues no pulls/{n} call for unchanged merged #1462 or closed #1492.
  pullCalls = [];
  now = new Date(REPLAY_NOW.getTime() + 60_000);
  const second = await readAsync();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1491')).length).toBeGreaterThan(0);
  expect(second.pull_requests).toEqual(first.pull_requests);

  // Sync collectBoardThrough shares the exact same store entries.
  pullCalls = [];
  const syncSecond = collectBoardThrough({ ...input, gh_runner: gh, now: () => now }, sources);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);
  expect(syncSecond.pull_requests).toEqual(first.pull_requests);

  // Bumping updated_at on merged #1462 re-reads #1462 while keeping closed #1492 cached.
  pullCalls = [];
  pr1462UpdatedAt = '2026-11-02T20:30:00Z';
  await readAsync();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492'))).toEqual([]);

  // Reopening closed #1492 in the timeline bypasses the closed PR cache even at the same updated_at.
  pullCalls = [];
  pr1492State = 'OPEN';
  await readAsync();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1492')).length).toBeGreaterThan(0);
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462'))).toEqual([]);

  // Missing timeline updated_at fails closed and re-reads #1462.
  pullCalls = [];
  timeline1462UpdatedAt = null;
  await readAsync();
  expect(pullCalls.filter(call => call.endsWith('/pulls/1462')).length).toBeGreaterThan(0);
  timeline1462UpdatedAt = undefined;

  // Expiry at KEYED_SOURCE_MAX_AGE_MS re-reads #1462.
  pullCalls = [];
  now = new Date(REPLAY_NOW.getTime() + KEYED_SOURCE_MAX_AGE_MS + 60_000);
  await readAsync();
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
  await collectBoardThroughAsync({ ...conflictInput, gh_runner: conflictGh }, conflictStore);
  const afterFirst = conflict1462Calls;
  await collectBoardThroughAsync({ ...conflictInput, gh_runner: conflictGh }, conflictStore);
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
    await collectBoardThroughAsync({ ...input, gh_runner: incompleteGh }, incompleteStore);
    const firstCalls = calls1462;
    await collectBoardThroughAsync({ ...input, gh_runner: incompleteGh }, incompleteStore);
    expect(calls1462).toBeGreaterThan(firstCalls);
  }

  expect(closedPullRequestKey({ repository: 'Ancienttwo/repo-harness', number: 1462, updated_at: null, state: 'closed' })).toBeNull();
  expect(closedPullRequestKey({ repository: 'Ancienttwo/repo-harness', number: 1462, updated_at: '2026-11-02T19:40:18Z', state: 'open' })).toBeNull();
});

test('collectBoardAsync runs per-PR reads with bounded concurrency (6), keeps head-pinning, and preserves error classes on parallel failure (#3892)', async () => {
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
  const syncBoard = collectBoard(input);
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
  const asyncBoard = await collectBoardAsync({ ...input, gh_runner: asyncRunner });
  expect(asyncBoard).toEqual(syncBoard);
  expect(barrierReleased).toBe(true);
  expect(maxInFlight).toBe(BOARD_GH_CONCURRENCY);
  expect(inFlight).toBe(0);

  // Head-pinning check (`changed while reading files`) still fails with BoardSourceError under parallel reads.
  let pull1491Count = 0;
  let caughtPinned: unknown;
  try {
    await collectBoardAsync({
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
    await collectBoardAsync({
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
    await collectBoardAsync({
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
    await collectBoardAsync({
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

test('acts read through a fresh keyed source store: each collectBoard and board merge call on the default path reads readiness again', () => {
  let reads = 0;
  const input = replayInput(mergeReplay());
  const counted: BoardCollectInput = { ...input, readiness: (selection) => { reads++; return input.readiness!(selection); } };
  collectBoard(counted);
  collectBoard(counted);
  expect(reads).toBe(6);
  const merge = () => ({ exit_code: 0, document: { ok: true } }) as never;
  expect(runBoardMerge({ ...counted, pr: null, dry_run: false, merge }).target).toBe(1491);
  expect(runBoardMerge({ ...counted, pr: null, dry_run: false, merge }).target).toBe(1491);
  expect(reads).toBe(12);
});

test('the board decoder refuses protocol 4 and a readiness read time that does not match the readiness', () => {
  const recorded = JSON.parse(JSON.stringify(replay()));
  expect(() => decodeBoard({ ...recorded, protocol: 4 })).toThrow('unsupported board protocol: 4');
  const withTime = (at: unknown, readiness = true) => ({ ...recorded, pull_requests: recorded.pull_requests.map((pr: Json) => pr.number === 1491
    ? { ...pr, merge_readiness: readiness ? pr.merge_readiness : null, merge_readiness_observed_at: at } : pr) });
  expect(decodeBoard(withTime(REPLAY_NOW.toISOString())).pull_requests.find(pr => pr.number === 1491)!.merge_readiness_observed_at).toBe(REPLAY_NOW.toISOString());
  for (const invalid of [withTime(null), withTime('not a time'), withTime(REPLAY_NOW.toISOString(), false)]) expect(() => decodeBoard(invalid)).toThrow('invalid board merge_readiness_observed_at on PR #1491');
});

test('attention rules use worker seats and delivery windows also count review seats', () => {
  const board = replay();
  if (board.execution.status !== 'observed') throw new Error('the replay observes the seats');
  const [blocked, done] = board.execution.terminals;
  for (const seat of ['worker', 'worker-deep', 'worker-opus', 'worker-neon', 'worker-neon-deep', 'worker-light', 'worker-custom', 'gatekeeper', 'gatekeeper-fallback', 'reviewer', 'orchestrator', 'council', 'worker_invalid']) {
    const terminals = [{ ...blocked!, seat }, { ...done!, seat }] as BoardTerminalV1[];
    const candidate: BoardV1 = { ...board, items: board.items.map(item => item.number === 1475 ? { ...item, claim_status: { status_kind: 'none' } } : item), execution: { status: 'observed', terminals } };
    const attention = evaluateBoardAttention(candidate);
    const worker = seat.startsWith('worker') && seat !== 'worker_invalid';
    const review = ['gatekeeper', 'gatekeeper-fallback', 'reviewer'].includes(seat);
    expect(attention.findings.filter(finding => finding.rule === 'A3' || finding.rule === 'A4').map(finding => finding.rule)).toEqual(worker ? ['A3', 'A4'] : review ? ['A3'] : []);
    expect(planAttentionDeliveries(candidate, attention, 0).window_ms).toBe(worker || review ? WINDOW_WITH_WORKERS_MS : WINDOW_WITHOUT_WORKERS_MS);
  }
});

test('worker and council briefs batch read-only probes across runtimes', () => {
  const native = DEFAULT_SEATS_CONFIG;
  const magpie = defaultSeatsConfig('magpie');
  const instructions = 'Batch independent read-only shell probes into one compound command and avoid re-reading outputs already in context.';
  for (const brief of [
    buildSeatLaunch('worker-opus', native['worker-opus'], 'defaults', []).brief,
    buildSeatLaunch('worker', native.worker, 'defaults', []).brief,
    agySeatBrief('worker-neon', native['worker-neon']),
    buildSeatLaunch('worker-light', magpie['worker-light']!, 'defaults', []).brief,
    buildSeatLaunch('council', { ...native.reviewer, model: 'fable' }, 'seats', []).brief,
  ]) expect(brief).toContain(instructions);
});

test('the room counts follow the recorded PRs and the plan: queue and worker limit', () => {
  const board = replay();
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

test('each live seat outside the stage takes the desk state of the room rules', () => {
  const board = replay();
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
    expect(desks(one, [terminal])).toEqual([{ seat: 'worker', agent: 'codex', issue: 'issue' in labels ? null : 1476, pr: 'pr' in labels ? null : 1499, state }]);
  }
  const finished = { ...seat, state: 'finished' } as BoardTerminalV1, advisor = { ...seat, seat: 'advisor' } as BoardTerminalV1;
  expect(desks(board, [finished, advisor])).toEqual([]);
});

test('one classifier reads the hc status word for the desk rules and the advisor turn', () => {
  for (const [word, reading, turn] of [
    ['working', 'working', 'running'], ['blocked', 'blocked', 'running'], ['error', 'error', 'unknown'], ['done', 'done', 'over'], ['idle', 'idle', 'over'],
    [null, 'unreported', 'unknown'], ['thinking', 'other', 'unknown'],
  ] as const) expect([word, hcStatusClass(word), advisorTurnState(word)]).toEqual([word, reading, turn]);
});

test('the seat status message is one redacted line of at most 200 characters', () => {
  const token = `ghp_${'a'.repeat(30)}`;
  for (const [message, line] of [
    [null, null], [' \n ', null], ['waits for\n  review\t#12', 'waits for review #12'],
    [`push failed: ${token}`, 'push failed: ghp_[REDACTED]'],
    ['b'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS + 1), 'b'.repeat(SEAT_STATUS_MESSAGE_MAX_CHARS)],
    // The redaction runs before the cut, so a token over the cut is replaced and not cut in half.
    [`${'b'.repeat(190)} ${token}`, `${'b'.repeat(190)} ghp_[REDA`],
    ['b'.repeat(1001), ADVISOR_TRANSCRIPT_LINE_WITHHELD],
    // The join makes an assignment, and the cut turns the safe value `none` into `no`.
    ['TOKEN\n=abc', ADVISOR_TRANSCRIPT_LINE_WITHHELD],
    [`${'b'.repeat(191)} TOKEN=none`, ADVISOR_TRANSCRIPT_LINE_WITHHELD],
    ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', Array(3).fill(ADVISOR_TRANSCRIPT_LINE_WITHHELD).join(' ')],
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
  expect(() => decodePlanBlock(block({ ...valid, protocol: 1, batches: [] }))).toThrow(new PlanBlockError('unsupported protocol 1; repost plan with rh board post plan'));
  expect(() => decodePlanBlock(block({ ...valid, protocol: 2 }))).toThrow(new PlanBlockError('unsupported protocol 2; repost plan with rh board post plan'));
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

test('decoders refuse a missing or invalid plan revision, merge policy or seat branch; null is the explicit unknown', () => {
  const recorded = JSON.parse(JSON.stringify(replay()));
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

  const advisorBlock = {
    protocol: 1,
    kind: 'repo-harness.advisor-plan',
    ready_to_dispatch: ['[#1475, #1479]'],
    blocked: [],
    ready_to_review_or_merge: ['#1491'],
    needs_owner: [],
  };
  const validAdvisorPlan = {
    status: 'observed',
    comment_url: 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-10',
    created_at: '2026-11-02T21:00:00Z',
    baseline: 'main@abc1234',
    summary: 'Dispatch bundle #1475+#1479; merge #1491',
    bundle_audit: 'Checked #1475 and #1479 disjointness',
    merge_strategy: 'batch/* when >= 2 accepted',
    source_verified: 'Read src/core/board/board.ts directly',
    supersedes: null,
    block: advisorBlock,
  };
  const validDecision = {
    url: 'https://github.com/Ancienttwo/repo-harness/issues/1474#issuecomment-11',
    created_at: '2026-11-02T21:05:00Z',
    re: 'parent',
    decision: 'Hold #1476 pending owner clarification',
    why: 'Avoids dual authority edits',
    applies_to: [1476],
  };
  expect(decodeBoard({ ...recorded, advisor_plan: validAdvisorPlan, decisions: [validDecision] })).toMatchObject({
    advisor_plan: validAdvisorPlan,
    decisions: [validDecision],
  });
  expect(decodeBoard({ ...recorded, advisor_plan: { status: 'unavailable', comment_url: validAdvisorPlan.comment_url, reason: 'invalid advisor-plan comment' } })).toMatchObject({
    advisor_plan: { status: 'unavailable', comment_url: validAdvisorPlan.comment_url },
  });
  for (const invalidAdvisorPlan of [
    { status: 'absent' },
    { status: 'unavailable', comment_url: validAdvisorPlan.comment_url, reason: ' ' },
    { ...validAdvisorPlan, created_at: 'not a time' },
    { ...validAdvisorPlan, baseline: '' },
    { ...validAdvisorPlan, supersedes: '' },
    { ...validAdvisorPlan, block: { ...advisorBlock, protocol: 2 } },
  ]) {
    expect(() => decodeBoard({ ...recorded, advisor_plan: invalidAdvisorPlan })).toThrow('invalid board advisor_plan');
  }
  for (const invalidDecisions of [
    [],
    [{ ...validDecision, re: 'not-an-id' }],
    [{ ...validDecision, applies_to: [1476, 1476] }],
    [{ ...validDecision, decision: ' ' }],
  ]) {
    expect(() => decodeBoard({ ...recorded, decisions: invalidDecisions })).toThrow('invalid board decisions');
  }
});

test('board JSON projects dispatch and review substitutions from write-access comments', () => {
  const reason = 'seat_provider_unavailable';
  const observed = replay({
    parent: data => issueNode(data, 1475).comments.nodes.push(comment(
      `repo-harness issue claim\nStatus: active\nSeat substitution: worker | pi magpie/codex/gpt-6.2-sol high | codex gpt-6.2-sol | ${reason}`, '2026-11-02T21:50:00Z')),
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
  expect(result.items.find(entry => entry.number === 1475)?.seat_substitutions).toEqual([
    { seat: 'worker', configured: 'pi magpie/codex/gpt-6.2-sol high', used: 'codex gpt-6.2-sol', reason },
  ]);
  expect(result.pull_requests.find(entry => entry.number === 1491)?.seat_substitutions).toEqual([
    { seat: 'gatekeeper', configured: 'pi google-ai-ultra/gemini-4-neon high', used: 'codex gpt-6.2-sol', reason },
  ]);
});

test('projectBoard projects optional advisor_plan and decisions from parent comments while keeping plan for orchestrator plan comments (#3797)', () => {
  const advisorBlock = {
    protocol: 1,
    kind: 'repo-harness.advisor-plan',
    ready_to_dispatch: ['[#1475]'],
    blocked: [],
    ready_to_review_or_merge: [],
    needs_owner: [],
  } as const;
  const validAdvisorComment = comment([
    'repo-harness advisor-plan',
    'Baseline: main@abc1234',
    'Summary: Dispatch #1475 next',
    'Bundle audit: #1475 standalone',
    'Merge strategy: single PR fast-path',
    'Source verified: inspected src/core/board/board.ts',
    '',
    '```json',
    JSON.stringify(advisorBlock),
    '```',
  ].join('\n'), '2026-11-02T22:00:00Z');
  const decisionComment = comment([
    'repo-harness decision',
    'Re: parent',
    'Decision: Keep #1476 held',
    'Why: avoids write overlap with #1475',
    'Applies to: #1476',
  ].join('\n'), '2026-11-02T22:05:00Z');

  const withoutExtras = replay();
  expect('advisor_plan' in withoutExtras).toBe(false);
  expect('decisions' in withoutExtras).toBe(false);

  const populated = replay({
    parent: (data) => { data.repository.issue.comments.nodes.push(validAdvisorComment, decisionComment); },
  });
  expect(decodeBoard(JSON.parse(JSON.stringify(populated)))).toEqual(populated);
  expect(populated.plan).toMatchObject({ status: 'unavailable' });
  expect(populated.advisor_plan).toEqual({
    status: 'observed',
    comment_url: validAdvisorComment.url,
    created_at: validAdvisorComment.createdAt,
    baseline: 'main@abc1234',
    summary: 'Dispatch #1475 next',
    bundle_audit: '#1475 standalone',
    merge_strategy: 'single PR fast-path',
    source_verified: 'inspected src/core/board/board.ts',
    supersedes: null,
    block: advisorBlock,
  });
  expect(populated.decisions).toEqual([{
    url: decisionComment.url,
    created_at: decisionComment.createdAt,
    re: 'parent',
    decision: 'Keep #1476 held',
    why: 'avoids write overlap with #1475',
    applies_to: [1476],
  }]);

  const malformed = comment('repo-harness advisor-plan\nBaseline: main@abc1234\nSummary: bad\n', '2026-11-02T22:10:00Z');
  const invalid = replay({
    parent: (data) => { data.repository.issue.comments.nodes.push(malformed); },
  });
  expect(decodeBoard(JSON.parse(JSON.stringify(invalid)))).toEqual(invalid);
  expect(invalid.advisor_plan).toEqual({
    status: 'unavailable',
    comment_url: malformed.url,
    reason: 'invalid advisor-plan comment',
  });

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
  const withUnsafeDecision = replay({
    parent: (data) => { data.repository.issue.comments.nodes.push(unsafeDecisionComment); },
  });
  expect('decisions' in withUnsafeDecision).toBe(false);
  expect(decodeBoard(JSON.parse(JSON.stringify(withUnsafeDecision)))).toEqual(withUnsafeDecision);
});

test('plan revision: the ordinal of the newest plan comment among the write-access plan comments of every parent comment page', () => {
  const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [], holds: [], seat_limits: { worker: 3 } };
  const plan = (at: string, body = `repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\`\n`) => comment(body, at);
  const revision = (nodes: Json[], older?: Json[][]) => {
    const board = replay({ parent: (data) => { data.repository.issue.comments = { pageInfo: { hasPreviousPage: false }, nodes }; }, comments: older && { older } });
    return board.plan.status === 'observed' ? board.plan.revision : board.plan.status;
  };
  const [first, second, third] = [plan('2026-11-01T00:00:00Z'), plan('2026-11-02T00:00:00Z'), plan('2026-11-03T00:00:00Z')];
  const invalid = plan('2026-11-01T12:00:00Z', 'repo-harness plan\n\nno block');
  const request = { ...plan('2026-11-04T00:00:00Z'), authorAssociation: 'NONE' };
  expect([
    revision([first]), revision([first, second, third]), revision([first, invalid, third]), revision([first, second, request]),
    revision([third], [[second], [first]]), revision([], [[first]]), revision([first, invalid]), revision([]),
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
      const claimAt = '2026-11-02T21:01:00Z';
      pr1491.comments.nodes.push(comment(renderAcceptanceClaim(receipt), claimAt));
      pr1491.comments.nodes.push(comment(renderAcceptanceRecord(receipt, `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(claimAt)}`), '2026-11-02T21:02:00Z'));
      if (edit.dual === true) {
        pr1491.files.nodes.push({ path: DUAL_PATH, additions: 1, deletions: 0 });
        pr1491.files.totalCount += 1;
      }
      edit.pulls?.(data);
    },
  };
}

function mergeReason(edit: Parameters<typeof mergeReplay>[0] = {}, options: Replay = {}, pr = 1491): string {
  const decision = boardMergeDecisions(replay(mergeReplay(edit, options))).find(entry => entry.pr === pr)!;
  return decision.eligible ? 'eligible' : decision.reason;
}

test('board merge: an accepted, green, ready PR first in plan order is eligible, A11 wakes the orchestrator, and the merge pins its head and base', () => {
  const board = replay(mergeReplay());
  expect(evaluateBoardAttention(board).findings.filter(finding => finding.rule === 'A11').map(finding => [finding.pull_requests, finding.message]))
    .toEqual([[[1491], 'eligible: run rh board merge --parent 1474 --pr 1491']]);
  const pr = board.pull_requests.find(entry => entry.number === 1491)!;
  const calls: Json[] = [];
  const merge = (input: Json) => { calls.push(input); return { exit_code: 0, document: { ok: true } } as never; };
  const merged = runBoardMerge({ ...replayInput(mergeReplay()), pr: null, dry_run: false, merge });
  expect([merged.target, merged.exit_code]).toEqual([1491, 0]);
  expect(calls.map(call => [call.pr_number, call.expected_head_sha, call.expected_base_sha, call.provider_repository_id, call.repository]))
    .toEqual([[1491, pr.head_sha, pr.base_sha, '1186405141', 'Ancienttwo/repo-harness']]);
  const dry = runBoardMerge({ ...replayInput(mergeReplay()), pr: 1491, dry_run: true, merge });
  const refused = runBoardMerge({ ...replayInput(mergeReplay()), pr: 1494, dry_run: false, merge });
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
  expect(read(accepted, 1491)).toEqual({ pr: 1491, eligible: true });
  expect(read(accepted, 1494)).toEqual(boardMergeDecisions(collectBoard(accepted)).find(entry => entry.pr === 1494));
  expect(read(evidence(mergeReplay({}, { policy: POLICY_OFF })), 1491)).toMatchObject({ eligible: false, reason: 'acceptance_merge_off' });
  expect(read(accepted, 1500)).toBeUndefined();
  // The recorded commits do not exist in the disposable directory. Both reads must report the same artifact blocker.
  const generated = evidence(mergeReplay(), true);
  const dry = runBoardMerge({ ...generated, pr: 1491, dry_run: true });
  const verdict = read(generated, 1491);
  expect(verdict).toEqual(dry.decisions.find(entry => entry.pr === 1491));
  expect(verdict).toMatchObject({ eligible: false, reason: 'not_ready', detail: expect.stringContaining('generated_artifacts_unavailable') });

  const held = mergeReplay({ holds: [{ issue: 1475, reason: '界'.repeat(4096) }] });
  const readSpy = spyOn(boardMergeModule, 'readBoardMergeDecision').mockImplementation(({ parent }, pr) => {
    expect(parent).toBe(1474);
    return read(evidence(held), pr);
  });
  let stdout = '';
  let stderr = '';
  const out = spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
  const err = spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  const previous = process.exitCode;
  try {
    const run = (...args: string[]) => buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts())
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
    pr.comments.nodes.push(comment(renderAcceptanceClaim(receipt), claimAt));
    pr.comments.nodes.push(comment(renderAcceptanceRecord(receipt, `https://github.com/Ancienttwo/repo-harness/pull/${prNumber}#issuecomment-${Date.parse(claimAt)}`), recordAt));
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

test('board merge --all: merges three eligible disjoint PRs in plan order after one board read and refreshes head/base pins before later merges', () => {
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
  const result = runBoardMerge({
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
  const dry = runBoardMerge({ ...replayInput(threeDisjointMergeReplay()), pr: null, all: true, dry_run: true, merge });
  expect([dry.exit_code, dry.target, dry.remaining, calls.length]).toEqual([0, 1491, [1491, 1494, 1499], 3]);
  expect(() => runBoardMerge({ ...replayInput(threeDisjointMergeReplay()), pr: 1491, all: true, dry_run: true })).toThrow('--all cannot be combined with --pr');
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
  const result = runBoardMerge({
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
  const mergeSpy = spyOn(boardMergeModule, 'runBoardMerge').mockReturnValue(result);
  const outSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const errSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr += String(chunk); return true; });
  const prevExit = process.exitCode;
  try {
    const cli = new Command().name('rh');
    cli.addCommand(buildBoardCommand(boardHostPorts(), attentionHostPorts(), advisorTimerHostPorts()));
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
  const headMovedResult = runBoardMerge({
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

const AUTOPILOT_ON = { autopilot: { low_tier_skip: true } };
const PARK = renderMergeHoldComment({ issues: null, park: 'owner_question', reason: 'Approve the next step?' });

function secondPass(data: Json): void {
  const { pr1491 } = data.repository;
  const receipt: ReviewPublishReceipt = {
    protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
    subject_sha: pr1491.headRefOid, risk_tier: 'high', reviewer: { harness: 'claude', actual_model: null },
    verdict: 'PASS', model_relation: 'same-family', summary: 'Reviewed.', findings: [],
  };
  const claimAt = '2026-11-02T21:03:00Z';
  const claim = comment(renderAcceptanceClaim(receipt), claimAt);
  pr1491.comments.nodes.push(claim, comment(renderAcceptanceRecord(receipt, claim.url), '2026-11-02T21:04:00Z'));
}

test.each([
  { dependency: false, enabled: false, result: 'merge_order' },
  { dependency: false, enabled: true, result: 'eligible' },
  { dependency: true, enabled: true, result: 'merge_order' },
])('parked earlier unit: dependency=$dependency autopilot=$enabled yields $result', ({ dependency, enabled, result }) => {
  const edit = {
    order: [1479, 1475],
    parent: (data: Json) => {
      issueNode(data, 1479).comments.nodes.push(comment(PARK, '2026-11-02T21:00:00Z'));
      if (dependency) issueNode(data, 1475).blockedBy.nodes.push({ number: 1479, state: 'OPEN' });
    },
    pulls: secondPass,
  };
  const board = replay(mergeReplay(edit, enabled ? AUTOPILOT_ON : {}));
  const decisions = boardMergeDecisions(board);
  expect(decisions.find(entry => entry.pr === 1491)).toMatchObject(result === 'eligible' ? { eligible: true } : { eligible: false, reason: result });
});

test('parked dependency of an earlier unit lets an independent PR merge', () => {
  const edit = {
    order: [1477, 1479, 1475],
    parent: (data: Json) => {
      issueNode(data, 1477).comments.nodes.push(comment(PARK, '2026-11-02T21:00:00Z'));
      issueNode(data, 1479).blockedBy.nodes.push({ number: 1477, state: 'OPEN' });
    },
    pulls: (data: Json) => {
      secondPass(data);
      data.repository.pr1494.isDraft = false;
    },
  };
  const result = runBoardMerge({ ...replayInput(mergeReplay(edit, AUTOPILOT_ON)), pr: 1491, dry_run: true });
  expect(result.decisions.find(entry => entry.pr === 1491)).toMatchObject({ eligible: true });
  expect(result.target).toBe(1491);
  expect(result.decisions.find(entry => entry.pr === 1494)).toMatchObject({
    eligible: false, reason: 'merge_order', detail: 'blocked by parked issue #1477',
  });
});

test('auto-pilot accepts Medium and a High head off I1/I2 paths on one claimed cross-family PASS (with round-1 carry) while a dual head requires two current-head claims', () => {
  expect(mergeReason()).toBe('eligible');
  expect(mergeReason({}, AUTOPILOT_ON)).toBe('eligible');
  const setTier = (tierLabel: 'tier:medium' | 'tier:high') => (data: Json) => {
    const labels = issueNode(data, 1475).labels.nodes;
    labels[labels.length - 1] = { name: tierLabel };
  };
  const highParent = setTier('tier:high');
  // A `tier:high` label off I1/I2 paths takes one cross-family review (#3885); an I1/I2 path takes two.
  expect(mergeReason({ parent: highParent }, AUTOPILOT_ON)).toBe('eligible');
  expect(mergeReason({ parent: highParent, dual: true }, AUTOPILOT_ON)).toBe('not_accepted');
  expect(mergeReason({ parent: highParent, dual: true, pulls: secondPass }, AUTOPILOT_ON)).toBe('eligible');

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
      const claimUrl = (at: string) => `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(at)}`;
      pr1491.comments.nodes = [
        comment(`repo-harness review start\nSubject: ${OLD}\nSeat: gatekeeper`, '2026-11-02T19:58:00Z'),
        comment(`repo-harness review start\nSubject: ${OLD}\nSeat: reviewer`, '2026-11-02T19:59:00Z'),
        ...(options.includeR1Pass === false ? [] : [
          comment(renderAcceptanceClaim(passReceipt, undefined, passSeat), '2026-11-02T20:00:00Z'),
          comment(renderAcceptanceRecord(passReceipt, claimUrl('2026-11-02T20:00:00Z'), undefined, passSeat), '2026-11-02T20:01:00Z'),
        ]),
        comment(renderAcceptanceClaim(failReceipt, undefined, failSeat), '2026-11-02T20:02:00Z'),
        comment(renderAcceptanceRecord(failReceipt, claimUrl('2026-11-02T20:02:00Z'), undefined, failSeat), '2026-11-02T20:03:00Z'),
        ...(options.includeR2Pass === false ? [] : [
          comment(renderAcceptanceClaim(r2PassReceipt, undefined, failSeat), '2026-11-02T20:04:00Z'),
          comment(renderAcceptanceRecord(r2PassReceipt, claimUrl('2026-11-02T20:04:00Z'), undefined, failSeat), '2026-11-02T20:05:00Z'),
        ]),
      ];
    },
  });
  const mediumBoard = replay(mergeReplay(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: insideCompare }));
  expect(decodeBoard(JSON.parse(JSON.stringify(mediumBoard)))).toEqual(mediumBoard);
  expect(mediumBoard.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    tier: 'medium',
    second_review: 'not_required',
    gatekeeper_review: 'pass',
    carried_fix_confined: true,
    acceptance: { status: 'accepted', via: 'record' },
  });
  expect(boardMergeDecisions(mediumBoard).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
  expect(mergeReason(carryFix('tier:medium', { orientation: 'reviewer_pass' }), { ...AUTOPILOT_ON, compare: insideCompare })).toBe('eligible');

  expect(mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: outsideCompare })).toBe('eligible');
  // A fix delta on an I1/I2 path blocks same-family R2 PASS from accepting Medium in both seat orientations.
  for (const orientation of ['gatekeeper_pass', 'reviewer_pass'] as const) {
    const unconfinedBoard = replay(mergeReplay(carryFix('tier:medium', { orientation }), { ...AUTOPILOT_ON, compare: i2Compare }));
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
    const board = replay(mergeReplay(carryFix('tier:medium', { includeR2Pass: false, includeR1Pass }), { ...AUTOPILOT_ON, compare: i2Compare }));
    expect(board.pull_requests.find(pr => pr.number === 1491)).toMatchObject({ dual_review: true, acceptance: { status: 'not_accepted' } });
  }
  // Diverged history, failed compare API, or a rename onto an I1/I2 path also fail closed.
  expect(mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/a.ts', status: 'modified' }], 'diverged', 1) })).toBe('not_accepted');
  expect(mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => ({ status: 1, stdout: '', stderr: 'not found' }) })).toBe('not_accepted');
  expect(mergeReason(carryFix('tier:medium'), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: DUAL_PATH, status: 'renamed', previous_filename: 'src/a.ts' }]) })).toBe('not_accepted');

  // Pending Medium fix-head planning through collectBoard -> planReview routes carried fixes to the failing seat and I1/I2 fixes to both seats (the delta makes the head dual).
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const deepseekReviewer = { ...DEFAULT_SEATS_CONFIG.reviewer, runtime: 'pi' as const, model: 'magpie/group/deepseek-v4.1-flash', effort: null };
  const planFor = (edit: ReturnType<typeof carryFix>, compare: Replay['compare'], reviewerSeat = DEFAULT_SEATS_CONFIG.reviewer) => {
    const input = replayInput(mergeReplay(edit, { ...AUTOPILOT_ON, compare }));
    const collected = collectBoard(input);
    const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    edit.pulls(pullsData.data);
    const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
    return planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: reviewerSeat }).find(entry => entry.pr === 1491);
  };
  expect(planFor(carryFix('tier:medium', { orientation: 'gatekeeper_pass', includeR2Pass: false }), insideCompare)).toMatchObject({ action: 'start', seats: [{ seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD }] });
  expect(planFor(carryFix('tier:medium', { orientation: 'gatekeeper_pass', includeR2Pass: false }), i2Compare)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }, { seat: 'reviewer', reviewer_family: 'anthropic', delta_from: OLD }] });
  expect(planFor(carryFix('tier:medium', { orientation: 'reviewer_pass', includeR2Pass: false }), insideCompare, deepseekReviewer)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }] });
  expect(planFor(carryFix('tier:medium', { orientation: 'reviewer_pass', includeR2Pass: false }), i2Compare, deepseekReviewer)).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper', reviewer_family: 'openai', delta_from: OLD }, { seat: 'reviewer', reviewer_family: 'deepseek', delta_from: OLD }] });

  // A dual head (`carryFix('tier:high')` adds an I2 path) carries over an observed delta off I1/I2 paths, with or without auto-pilot (#3884).
  for (const options of [{}, AUTOPILOT_ON]) {
    expect(mergeReason(carryFix('tier:high'), { ...options, compare: insideCompare })).toBe('eligible');
    expect(mergeReason(carryFix('tier:high'), { ...options, compare: outsideCompare })).toBe('eligible');
    expect(mergeReason(carryFix('tier:high'), { ...options, compare: i2Compare })).toBe('not_accepted');
    expect(mergeReason(carryFix('tier:high'), { ...options, compare: () => ({ status: 1, stdout: '', stderr: 'not found' }) })).toBe('not_accepted');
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
        const claimUrl = (at: string) => `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(at)}`;
        const r1Pass = mkReceipt(1, SHA1, passReviewer, 'PASS');
        const r1Fail = mkReceipt(1, SHA1, failReviewer, 'FAIL', [{ id: 'R1-1', severity: 'P1', path: 'src/a.ts', line: 1, trigger: 'Run a.', evidence: 'Bug a.', fix: 'Fix a.' }]);
        const r2Pass = mkReceipt(2, SHA2, passReviewer, 'PASS');
        const r2Fail = mkReceipt(2, SHA2, failReviewer, 'FAIL', [{ id: 'R2-1', severity: 'P1', path: 'src/b.ts', line: 2, trigger: 'Run b.', evidence: 'Bug b.', fix: 'Fix b.' }]);
        const r3Pass = mkReceipt(3, SHA3, failReviewer, 'PASS');
        pr1491.comments.nodes = [
          comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: gatekeeper\nRound: 1`, '2026-11-02T19:58:00Z'),
          comment(`repo-harness review start\nSubject: ${SHA1}\nSeat: reviewer\nRound: 1`, '2026-11-02T19:59:00Z'),
          comment(renderAcceptanceClaim(r1Pass, undefined, passSeat), '2026-11-02T20:00:00Z'),
          comment(renderAcceptanceRecord(r1Pass, claimUrl('2026-11-02T20:00:00Z'), undefined, passSeat), '2026-11-02T20:01:00Z'),
          comment(renderAcceptanceClaim(r1Fail, undefined, failSeat), '2026-11-02T20:02:00Z'),
          comment(renderAcceptanceRecord(r1Fail, claimUrl('2026-11-02T20:02:00Z'), undefined, failSeat), '2026-11-02T20:03:00Z'),
          ...(stage === 'r2_pending' ? [] : [
            comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: gatekeeper\nRound: 2`, '2026-11-02T20:04:00Z'),
            comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: reviewer\nRound: 2`, '2026-11-02T20:05:00Z'),
            comment(renderAcceptanceClaim(r2Pass, undefined, passSeat), '2026-11-02T20:06:00Z'),
            comment(renderAcceptanceRecord(r2Pass, claimUrl('2026-11-02T20:06:00Z'), undefined, passSeat), '2026-11-02T20:07:00Z'),
            comment(renderAcceptanceClaim(r2Fail, undefined, failSeat), '2026-11-02T20:08:00Z'),
            comment(renderAcceptanceRecord(r2Fail, claimUrl('2026-11-02T20:08:00Z'), undefined, failSeat), '2026-11-02T20:09:00Z'),
          ]),
          ...(stage === 'r3_passed' ? [
            comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: ${failSeat}\nRound: 3`, '2026-11-02T20:10:00Z'),
            comment(renderAcceptanceClaim(r3Pass, undefined, failSeat), '2026-11-02T20:11:00Z'),
            comment(renderAcceptanceRecord(r3Pass, claimUrl('2026-11-02T20:11:00Z'), undefined, failSeat), '2026-11-02T20:12:00Z'),
          ] : []),
        ];
      },
    });
    const t6ktCompare = (base: string) => base === SHA1
      ? compareAnswer([{ filename: 'src/a.ts', status: 'modified' }, { filename: DUAL_PATH, status: 'modified' }])
      : compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]);
    const runPlan = (stage: 'r2_pending' | 'r3_pending' | 'r3_passed') => {
      const edit = t6ktEdit(stage);
      const input = replayInput(mergeReplay(edit, { compare: t6ktCompare }));
      const collected = collectBoard(input);
      const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
      edit.pulls(pullsData.data);
      const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
      return {
        pr: collected.pull_requests.find(entry => entry.number === 1491)!,
        decision: planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: deepseekReviewer }).find(entry => entry.pr === 1491)!,
      };
    };

    const r2 = runPlan('r2_pending');
    expect(r2.pr).toMatchObject({ carried_fix_confined: false, acceptance: { status: 'not_accepted' } });
    expect(r2.decision).toMatchObject({ action: 'start', round: 2 });
    expect((r2.decision as Extract<ReviewDecisionV1, { action: 'start' }>).seats.map(s => s.seat)).toEqual(['gatekeeper', 'reviewer']);

    const r3 = runPlan('r3_pending');
    expect(r3.pr).toMatchObject({ carried_fix_confined: true, round3_fix_confined: true });
    const expectedSeat = orientation === 'gatekeeper_pass' ? 'reviewer' : 'gatekeeper';
    expect(r3.decision).toMatchObject({ action: 'start', round: 3, seats: [{ seat: expectedSeat, delta_from: SHA2 }] });

    const r3Done = runPlan('r3_passed');
    expect(r3Done.pr.acceptance.status).toBe('accepted');
  }
});

test('collectBoard collects per-hop fix deltas for multi-hop R1->R2->R3 carry under rule === dual and skips round 4 with review_round_cap (#3862)', () => {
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
      const claimUrl = (at: string) => `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(at)}`;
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
        comment(renderAcceptanceClaim(r1Pass, undefined, 'gatekeeper'), '2026-11-02T20:00:00Z'),
        comment(renderAcceptanceRecord(r1Pass, claimUrl('2026-11-02T20:00:00Z'), undefined, 'gatekeeper'), '2026-11-02T20:01:00Z'),
        comment(renderAcceptanceClaim(r1Fail, undefined, 'reviewer'), '2026-11-02T20:02:00Z'),
        comment(renderAcceptanceRecord(r1Fail, claimUrl('2026-11-02T20:02:00Z'), undefined, 'reviewer'), '2026-11-02T20:03:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: reviewer`, '2026-11-02T20:04:00Z'),
        comment(renderAcceptanceClaim(r2Fail, undefined, 'reviewer'), '2026-11-02T20:05:00Z'),
        comment(renderAcceptanceRecord(r2Fail, claimUrl('2026-11-02T20:05:00Z'), undefined, 'reviewer'), '2026-11-02T20:06:00Z'),
        ...(options.includeR3Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: reviewer`, '2026-11-02T20:07:00Z'),
          comment(renderAcceptanceClaim(r3Pass, undefined, 'reviewer'), '2026-11-02T20:08:00Z'),
          comment(renderAcceptanceRecord(r3Pass, claimUrl('2026-11-02T20:08:00Z'), undefined, 'reviewer'), '2026-11-02T20:09:00Z'),
        ] : []),
      ];
    },
  });
  const goodCompare = (base: string, head: string) => {
    if (base === SHA1 && head === SHA2) return compareAnswer([{ filename: 'src/a.ts', status: 'modified' }]);
    return compareAnswer([{ filename: 'src/b.ts', status: 'modified' }, { filename: 'tests/b.test.ts', status: 'modified' }]);
  };
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const planBoard = (edit: ReturnType<typeof multiHop>, compare: Replay['compare']) => {
    const input = replayInput(mergeReplay(edit, { ...AUTOPILOT_ON, compare }));
    const collected = collectBoard(input);
    const pullsData = JSON.parse(fixture('pull-requests-1474.graphql.json'));
    edit.pulls(pullsData.data);
    const commentsMap = new Map([[1491, { truncated: false, comments: pullsData.data.repository.pr1491.comments.nodes.map((n: Json) => ({ url: n.url, created_at: n.createdAt, author_association: n.authorAssociation, body: n.body })) }]]);
    return { collected, decision: planReview({ board: collected, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer }).find(e => e.pr === 1491) };
  };

  // Pending R3: confined hop 1 & hop 2 schedule ONLY failing reviewer on round 3 with delta_from: SHA2.
  const pending = planBoard(multiHop({ includeR3Pass: false }), goodCompare);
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
  const passed = replay(mergeReplay(multiHop({ includeR3Pass: true }), { ...AUTOPILOT_ON, compare: goodCompare }));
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
  const badPending = planBoard(multiHop({ includeR3Pass: false }), badHop1);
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
  const missingDeltaPending = planBoard(multiHop({ includeR3Pass: false }), () => ({ status: 1, stdout: '', stderr: 'compare failed' }));
  expect(missingDeltaPending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: false,
    round3_dual_eligible: false,
  });
  expect(missingDeltaPending.decision).toMatchObject({ action: 'skip', reason: 'review_round_cap' });
  const i1Hop2 = (base: string) => base === SHA1
    ? compareAnswer([{ filename: 'src/a.ts', status: 'modified' }])
    : compareAnswer([{ filename: 'src/core/security/secret-patterns.ts', status: 'modified' }]);
  expect(planBoard(multiHop({ includeR3Pass: false }), i1Hop2).decision).toMatchObject({
    action: 'start',
    round: 3,
    seats: [
      { seat: 'gatekeeper', delta_from: SHA1 },
      { seat: 'reviewer', delta_from: SHA2 },
    ],
  });
  expect(mergeReason(multiHop({ includeR3Pass: true }), { ...AUTOPILOT_ON, compare: i1Hop2 })).toBe('not_accepted');

  // Round 4 head after Round 3 never carries and skips with review_round_cap.
  const afterR3 = planBoard(multiHop({ includeR3Pass: true, headOverride: SHA4 }), goodCompare);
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
      const claimUrl = (at: string) => `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(at)}`;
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
        comment(renderAcceptanceClaim(r1Fail, undefined, 'gatekeeper'), '2026-11-02T20:01:00Z'),
        comment(renderAcceptanceRecord(r1Fail, claimUrl('2026-11-02T20:01:00Z'), undefined, 'gatekeeper'), '2026-11-02T20:02:00Z'),
        comment(`repo-harness review start\nSubject: ${SHA2}\nSeat: gatekeeper\nRound: 2`, '2026-11-02T20:03:00Z'),
        comment(renderAcceptanceClaim(r2Fail, undefined, 'gatekeeper'), '2026-11-02T20:04:00Z'),
        comment(renderAcceptanceRecord(r2Fail, claimUrl('2026-11-02T20:04:00Z'), undefined, 'gatekeeper'), '2026-11-02T20:05:00Z'),
        ...(includeR3Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA3}\nSeat: gatekeeper\nRound: 3`, '2026-11-02T20:06:00Z'),
          comment(renderAcceptanceClaim(r3Pass, undefined, 'gatekeeper'), '2026-11-02T20:07:00Z'),
          comment(renderAcceptanceRecord(r3Pass, claimUrl('2026-11-02T20:07:00Z'), undefined, 'gatekeeper'), '2026-11-02T20:08:00Z'),
        ] : []),
      ];
    },
  });
  const medPending = planBoard(mediumR2R3(false), () => compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]));
  expect(medPending.collected.pull_requests.find(pr => pr.number === 1491)?.round3_fix_confined).toBe(true);
  expect(medPending.decision).toMatchObject({ action: 'start', tier: 'medium', round: 3, seats: [{ seat: 'gatekeeper', delta_from: SHA2 }] });
  const medPassed = replay(mergeReplay(mediumR2R3(true), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/b.ts', status: 'modified' }]) }));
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
      const claimUrl = (at: string) => `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(at)}`;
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
        comment(renderAcceptanceClaim(r1Pass, undefined, 'gatekeeper'), '2026-11-02T20:00:00Z'),
        comment(renderAcceptanceRecord(r1Pass, claimUrl('2026-11-02T20:00:00Z'), undefined, 'gatekeeper'), '2026-11-02T20:01:00Z'),
        comment(renderAcceptanceClaim(r1Fail, undefined, 'reviewer'), '2026-11-02T20:02:00Z'),
        comment(renderAcceptanceRecord(r1Fail, claimUrl('2026-11-02T20:02:00Z'), undefined, 'reviewer'), '2026-11-02T20:03:00Z'),
        comment(renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Owner review' }), '2026-11-02T21:05:00Z'),
        comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: SHA_HEAD, reason: 'Owner released auth helper fix' }), '2026-11-02T21:06:00Z'),
        ...(includeR2Pass ? [
          comment(`repo-harness review start\nSubject: ${SHA_HEAD}\nSeat: reviewer`, '2026-11-02T20:05:00Z'),
          comment(renderAcceptanceClaim(r2Pass, undefined, 'reviewer'), '2026-11-02T20:06:00Z'),
          comment(renderAcceptanceRecord(r2Pass, claimUrl('2026-11-02T20:06:00Z'), undefined, 'reviewer'), '2026-11-02T20:07:00Z'),
        ] : []),
      ];
    },
  });
  const credPending = planBoard(credCarryBlocked(false), () => compareAnswer([{ filename: 'src/effects/terminal/herdr-core.ts', status: 'modified' }]));
  expect(credPending.collected.pull_requests.find(pr => pr.number === 1491)).toMatchObject({
    carried_fix_confined: false,
    gatekeeper_review: 'none',
    second_review: 'pending',
  });
  expect(credPending.decision).toMatchObject({ action: 'start', seats: [{ seat: 'gatekeeper' }, { seat: 'reviewer' }] });
  expect(mergeReason(credCarryBlocked(true), { ...AUTOPILOT_ON, compare: () => compareAnswer([{ filename: 'src/effects/terminal/herdr-core.ts', status: 'modified' }]) })).toBe('not_accepted');
});

test('drafts wait for ready and full CI before review or merge', () => {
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
    makeCheck('LedgerEnforcement', 'COMPLETED', 'SUCCESS'),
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
        const claimUrl = `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse('2026-11-02T20:10:00Z')}`;
        pr1491.comments.nodes = [
          comment(`repo-harness review start\nSubject: ${headSha}\nSeat: gatekeeper`, '2026-11-02T20:05:00Z'),
          comment(renderAcceptanceClaim(receipt, undefined, 'gatekeeper'), '2026-11-02T20:10:00Z'),
          comment(renderAcceptanceRecord(receipt, claimUrl, undefined, 'gatekeeper'), '2026-11-02T20:11:00Z'),
        ];
      } else {
        pr1491.comments.nodes = [];
      }
    },
  });
  const evaluate = (isDraft: boolean, requiredStatus: 'COMPLETED' | 'IN_PROGRESS', requiredConclusion: string | null, passed: boolean) => {
    const scenario = prData(isDraft, requiredStatus, requiredConclusion, passed);
    const board = replay(mergeReplay(scenario, {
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

  const step1 = evaluate(true, 'COMPLETED', 'FAILURE', false);
  expect(step1.pr).not.toHaveProperty('draft_fast_check');
  expect(step1.pr.required_check.status).toBe('failure');
  expect(reviewGateSkip(step1.board, step1.pr)?.reason).toBe('draft');
  expect(step1.reviewDecision).toMatchObject({ action: 'skip', reason: 'draft' });
  expect(evaluate(false, 'COMPLETED', 'SUCCESS', false).reviewDecision).toMatchObject({
    action: 'start', tier: 'medium', round: 1, seats: [{ seat: 'gatekeeper', delta_from: null }],
  });
  expect(step1.mergeDecision).toMatchObject({ eligible: false, reason: 'draft' });

  // Draft head accepted by gatekeeper: still blocked from merge until marked ready.
  const step2 = evaluate(true, 'COMPLETED', 'FAILURE', true);
  expect(step2.pr.acceptance.status).toBe('accepted');
  expect(step2.reviewDecision).toMatchObject({ action: 'skip', reason: 'accepted' });
  expect(step2.mergeDecision).toMatchObject({ eligible: false, reason: 'draft' });

  // Same head marked ready while full Required / CI is pending: no re-review, merge waits for Required / CI.
  const step3 = evaluate(false, 'IN_PROGRESS', null, true);
  expect(step3.pr.is_draft).toBe(false);
  expect(step3.pr.acceptance.status).toBe('accepted');
  expect(step3.pr.required_check.status).toBe('pending');
  expect(step3.reviewDecision).toMatchObject({ action: 'skip', reason: 'accepted' });
  expect(step3.mergeDecision).toMatchObject({ eligible: false, reason: 'required_check' });

  // Full Required / CI passes on that exact reviewed head: eligible to merge without a second review.
  const step4 = evaluate(false, 'COMPLETED', 'SUCCESS', true);
  expect(step4.pr.required_check.status).toBe('success');
  expect(step4.pr.acceptance.status).toBe('accepted');
  expect(step4.mergeDecision).toEqual({ pr: 1491, eligible: true });

  // Negative: Low PR opens ready with no acceptance record and merges directly via tier_low without draft review.
  const lowBoard = replay(mergeReplay({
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

test('Low skip merges directly inside and outside auto-pilot without Rollback/Verification prose or tier:low label, while low_tier_skip=false, dual_review, and review_fail still refuse', () => {
  const run = (options: {
    readonly verification?: boolean;
    readonly rollback?: boolean;
    readonly labeledLow?: boolean;
    readonly autopilot?: { readonly low_tier_skip: boolean };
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
  }, { ready: [1494], ...(options.autopilot === undefined ? {} : { autopilot: options.autopilot }) }, 1494);
  expect([
    run({ verification: false, rollback: false, labeledLow: false, autopilot: { low_tier_skip: true } }),
    run({ verification: false, rollback: false, labeledLow: false, autopilot: undefined }),
    run({ verification: true, rollback: true, labeledLow: true, autopilot: { low_tier_skip: false } }),
    run({ verification: true, rollback: true, labeledLow: true, autopilot: { low_tier_skip: true } }),
  ]).toEqual(['eligible', 'eligible', 'not_accepted', 'eligible']);

  // Single-authority negative guard: a tier_low snapshot with dual_review=true or unresolved review_fail refuses merge AND triggers review.
  const baseLowBoard = replay(mergeReplay({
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

test.each([
  ['src/core/security/credentials.ts', 'high_security_uncertain'],
  ['src/effects/host-config/gate.ts', 'high_security_uncertain'],
  ['src/effects/host-config/gate/host-paths.ts', 'high_security_uncertain'],
  ['src/cli/installer/uninstall.ts', 'high_security_uncertain'],
  ['deploy/sql/0001.sql', 'deployment_request'],
])('auto-pilot requires parking for %s even after dual sign-off', (previousPath, category) => {
  const board = replay(mergeReplay({ pulls: secondPass }, { ...AUTOPILOT_ON,
    renamed: path => path.startsWith('.archcontext/model/') ? previousPath : undefined,
    owners: (results) => { if (!results.some(entry => entry.path === previousPath)) results.push({ path: previousPath, matched: false, ambiguous: false, owningCapabilityId: null }); },
  }));
  expect(board.pull_requests.find(pr => pr.number === 1491)?.acceptance).toMatchObject({ status: 'accepted', via: 'record' });
  expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject({
    eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining(`[${category}]`),
  });
});

test('auto-pilot does not owner-park non-I1/I2 review-high-list paths while preserving review tiering', () => {
  expect(autopilotParkRequirement(['src/effects/board/closeout.ts', 'src/core/release/version.ts', 'src/core/release/publish.ts',
    'src/effects/release/publish.ts', 'scripts/check-npm-release.sh'], false)).toBeNull();
  expect(autopilotParkRequirement([], true)?.category).toBe('high_security_uncertain');
  expect(autopilotParkRequirement(null, false)?.category).toBe('high_security_uncertain');
  for (const [path, expectedTier] of [
    ['src/effects/board/closeout.ts', 'high'],
    ['src/core/release/version.ts', 'medium'],
  ] as const) {
    const board = replay(mergeReplay({ pulls: (data) => {
      secondPass(data);
      const { pr1491 } = data.repository;
      pr1491.changedFiles = 1;
      pr1491.files = { totalCount: 1, nodes: [{ path, additions: 1, deletions: 1 }] };
    } }, { ...AUTOPILOT_ON, owners: results => { results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); } }));
    expect(board.pull_requests.find(pr => pr.number === 1491)).toMatchObject({ tier: expectedTier, acceptance: { status: 'accepted', via: 'record' } });
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
  }
});

test('auto-pilot requires high_security_uncertain parking for I2 worktree removal helpers (#3813)', () => {
  for (const path of ['scripts/ship-worktrees.sh', 'src/effects/state/coordination-worktree-topology.ts']) {
    expect(autopilotParkRequirements([path], false)).toEqual([
      { category: 'high_security_uncertain', reason: `Decide the I1/I2 scope for ${path}.` },
    ]);
  }
});

test('isAutopilotParkReleased requires non-truncated write-access park + strictly newer category/SHA release', () => {
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  const c = (body: string, created_at: string, author_association = 'OWNER') => ({
    url: `https://github.com/o/r/pull/1#issuecomment-${Date.parse(created_at)}`, created_at, author_association, body,
  });
  const park = renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Decide I1' });
  const release = (fields: Parameters<typeof renderMergeHoldReleaseComment>[0]) => renderMergeHoldReleaseComment(fields);
  const validRelease = release({ category: 'high_security_uncertain', subject: sha, reason: 'Owner approved' });

  expect(isAutopilotParkReleased({ truncated: false, comments: [
    c(park, '2026-11-02T21:00:00Z', 'MEMBER'),
    c(release({ category: 'high_security_uncertain', subject: sha.toUpperCase(), reason: 'Owner approved' }), '2026-11-02T21:00:01Z', 'COLLABORATOR'),
  ] }, 'high_security_uncertain', sha)).toBe(true);
  // Negative matrix: no prior park, plain release, half-bound, Subject: none, mismatched category, stale SHA, same-second, re-parked, non-write, truncated.
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(validRelease, '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(release({ reason: 'go' }), '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c('repo-harness merge hold released\nCategory: high_security_uncertain\nReason: no sha', '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c('repo-harness merge hold released\nCategory: high_security_uncertain\nSubject: none\nReason: bad sha', '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(release({ category: 'deployment_request', subject: sha, reason: 'wrong cat' }), '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(release({ category: 'high_security_uncertain', subject: oldSha, reason: 'stale sha' }), '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(validRelease, '2026-11-02T21:00:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(validRelease, '2026-11-02T21:00:00.500Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [
    c(park, '2026-11-02T21:00:00Z'), c(validRelease, '2026-11-02T21:01:00Z'),
    c(park, '2026-11-02T21:02:00Z'), c(release({ reason: 'plain' }), '2026-11-02T21:03:00Z'),
  ] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z', 'CONTRIBUTOR'), c(validRelease, '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: false, comments: [c(park, '2026-11-02T21:00:00Z'), c(validRelease, '2026-11-02T21:01:00Z', 'NONE')] }, 'high_security_uncertain', sha)).toBe(false);
  expect(isAutopilotParkReleased({ truncated: true, comments: [c(park, '2026-11-02T21:00:00Z'), c(validRelease, '2026-11-02T21:01:00Z')] }, 'high_security_uncertain', sha)).toBe(false);
});

test('auto-pilot owner-park clears only on strictly newer write-access category+head_sha release', () => {
  for (const [path, category] of [
    ['src/core/security/credentials.ts', 'high_security_uncertain'],
    ['deploy/sql/0001.sql', 'deployment_request'],
  ] as const) {
    const decisionWith = (releaseEdit: (head: string) => readonly Json[]) => {
      const board = replay(mergeReplay({ pulls: (data) => {
        secondPass(data);
        const { pr1491 } = data.repository;
        const head = pr1491.headRefOid as string;
        pr1491.comments.nodes.push(
          comment(renderMergeHoldComment({ issues: null, park: category, reason: 'Owner review' }), '2026-11-02T21:05:00Z'),
          ...releaseEdit(head),
        );
      } }, {
        ...AUTOPILOT_ON,
        renamed: file => file.startsWith('.archcontext/model/') ? path : undefined,
        owners: (results) => { if (!results.some(entry => entry.path === path)) results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); },
      }));
      return boardMergeDecisions(board).find(entry => entry.pr === 1491);
    };
    expect(decisionWith(head => [comment(renderMergeHoldReleaseComment({ category, subject: head, reason: 'Owner approved' }), '2026-11-02T21:06:00Z')]))
      .toEqual({ pr: 1491, eligible: true });
    expect(decisionWith(() => [comment(renderMergeHoldReleaseComment({ reason: 'Plain release' }), '2026-11-02T21:06:00Z')]))
      .toMatchObject({ eligible: false, reason: 'autopilot_park_required' });
    expect(decisionWith(() => [comment(renderMergeHoldReleaseComment({ category, subject: 'f'.repeat(40), reason: 'Stale head' }), '2026-11-02T21:06:00Z')]))
      .toMatchObject({ eligible: false, reason: 'held' });
    expect(decisionWith(head => [comment(renderMergeHoldReleaseComment({ category: category === 'deployment_request' ? 'high_security_uncertain' : 'deployment_request', subject: head, reason: 'Wrong category' }), '2026-11-02T21:06:00Z')]))
      .toMatchObject({ eligible: false, reason: 'held' });
    expect(decisionWith(head => [{ ...comment(renderMergeHoldReleaseComment({ category, subject: head, reason: 'Non-write' }), '2026-11-02T21:06:00Z'), authorAssociation: 'NONE' }]))
      .toMatchObject({ eligible: false, reason: 'held' });
    expect(decisionWith(head => [comment(renderMergeHoldReleaseComment({ category, subject: head, reason: 'Same second' }), '2026-11-02T21:05:00Z')]))
      .toMatchObject({ eligible: false, reason: 'held' });
  }
  // Dual-category PR: releasing only high_security_uncertain keeps deployment_request parked until both are released.
  const dualDecision = (releaseDeploy: boolean) => {
    const board = replay(mergeReplay({ pulls: (data) => {
      secondPass(data);
      const { pr1491 } = data.repository;
      const head = pr1491.headRefOid as string;
      pr1491.changedFiles = 2;
      pr1491.files = { totalCount: 2, nodes: [{ path: 'src/core/security/credentials.ts', additions: 1, deletions: 1 }, { path: 'deploy/sql/0001.sql', additions: 1, deletions: 0 }] };
      pr1491.comments.nodes.push(
        comment(renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'I1' }), '2026-11-02T21:05:00Z'),
        comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: head, reason: 'I1 ok' }), '2026-11-02T21:06:00Z'),
        ...(releaseDeploy ? [
          comment(renderMergeHoldComment({ issues: null, park: 'deployment_request', reason: 'SQL' }), '2026-11-02T21:07:00Z'),
          comment(renderMergeHoldReleaseComment({ category: 'deployment_request', subject: head, reason: 'SQL ok' }), '2026-11-02T21:08:00Z'),
        ] : []),
      );
    } }, { ...AUTOPILOT_ON, owners: results => {
      results.push({ path: 'src/core/security/credentials.ts', matched: false, ambiguous: false, owningCapabilityId: null });
      results.push({ path: 'deploy/sql/0001.sql', matched: false, ambiguous: false, owningCapabilityId: null });
    } }));
    return boardMergeDecisions(board).find(entry => entry.pr === 1491);
  };
  expect(dualDecision(false)).toMatchObject({ eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining('[deployment_request]') });
  expect(dualDecision(true)).toEqual({ pr: 1491, eligible: true });
});

test('bound release clears only its matching current-head PR park and never unrelated stops, other categories, issue/parent holds, or truncated threads', () => {
  const sha = 'a'.repeat(40);
  const oldSha = 'b'.repeat(40);
  const c = (body: string, created_at: string) => ({
    url: `https://github.com/o/r/pull/1#issuecomment-${Date.parse(created_at)}`, created_at, author_association: 'OWNER', body,
  });
  const secPark = renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'I1' });
  const qPark = renderMergeHoldComment({ issues: null, park: 'owner_question', reason: 'Question' });
  const stop = renderMergeHoldComment({ issues: null, reason: 'Independent stop' });
  const secRelease = renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: sha, reason: 'I1 ok' });
  const staleRelease = renderMergeHoldReleaseComment({ category: 'owner_question', subject: oldSha, reason: 'Old head' });

  // Unit cases: ordinary stop, other park category, stale SHA, issue/parent (headless), and truncated thread.
  expect(readMergeHold({ truncated: false, comments: [c(secPark, '2026-11-02T21:00:00Z'), c(stop, '2026-11-02T21:01:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] }, false, sha))
    .toMatchObject({ status: 'held', holds: [{ issues: null }] });
  expect(readMergeHold({ truncated: false, comments: [c(secPark, '2026-11-02T21:00:00Z'), c(qPark, '2026-11-02T21:01:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] }, false, sha))
    .toMatchObject({ status: 'held', holds: [{ park: { category: 'owner_question' } }] });
  expect(readMergeHold({ truncated: false, comments: [c(qPark, '2026-11-02T21:00:00Z'), c(staleRelease, '2026-11-02T21:02:00Z')] }, false, sha))
    .toMatchObject({ status: 'held', holds: [{ park: { category: 'owner_question' } }] });
  expect(readMergeHold({ truncated: false, comments: [c(secPark, '2026-11-02T21:00:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] }, false))
    .toMatchObject({ status: 'held' });
  expect(readMergeHold({ truncated: false, comments: [c(secPark, '2026-11-02T21:00:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] }, true, sha))
    .toMatchObject({ status: 'held' });
  expect(readMergeHold({ truncated: true, comments: [c('older', '2026-11-02T21:00:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] }, false, sha))
    .toEqual({ status: 'unknown', reason: 'comments_truncated' });
  expect(mergeHoldNeedsFullThread({ truncated: true, comments: [c(secPark, '2026-11-02T21:00:00Z'), c(secRelease, '2026-11-02T21:02:00Z')] })).toBe(true);

  // Replay trigger: security park + ordinary stop + valid current-head security release stays refused on the stop.
  const board = replay(mergeReplay({ pulls: (data) => {
    secondPass(data);
    const { pr1491 } = data.repository;
    pr1491.comments.nodes.push(
      comment(secPark, '2026-11-02T21:05:00Z'),
      comment(stop, '2026-11-02T21:05:30Z'),
      comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: pr1491.headRefOid, reason: 'I1 ok' }), '2026-11-02T21:06:00Z'),
    );
  } }, AUTOPILOT_ON));
  expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject({ eligible: false, reason: 'held' });
});

test('incomplete file evidence blocks merge independent of category releases and >100-file PRs page REST files', () => {
  const securityPath = 'src/core/security/secret-patterns.ts';
  const deployPath = 'scripts/release-owner-steps.sh';
  const secPark = renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'I1' });
  const depPark = renderMergeHoldComment({ issues: null, park: 'deployment_request', reason: 'Deploy' });

  // Trigger A: HTTP 500 on REST file-list read yields null rename_sources; existing security release cannot waive it.
  const http500Input = replayInput(mergeReplay({ pulls: (data) => {
    secondPass(data);
    const { pr1491 } = data.repository;
    pr1491.changedFiles = 2;
    pr1491.files = { totalCount: 2, nodes: [{ path: securityPath, additions: 1, deletions: 1 }, { path: deployPath, additions: 1, deletions: 0 }] };
    pr1491.comments.nodes.push(
      comment(secPark, '2026-11-02T21:05:00Z'),
      comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: pr1491.headRefOid, reason: 'I1 ok' }), '2026-11-02T21:06:00Z'),
    );
  } }, { ...AUTOPILOT_ON, profile: 'cloud', owners: results => {
    results.push({ path: securityPath, matched: false, ambiguous: false, owningCapabilityId: null });
    results.push({ path: deployPath, matched: false, ambiguous: false, owningCapabilityId: null });
  } }));
  const http500Board = collectBoard({
    ...http500Input,
    gh_runner: args => ((args.at(-1) ?? '').includes('/pulls/1491/files?') ? { status: 1, stdout: '', stderr: 'gh: HTTP 500' } : http500Input.gh_runner!(args)),
  });
  expect(boardMergeDecisions(http500Board).find(entry => entry.pr === 1491)).toMatchObject({
    eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining('Confirm the changed paths'),
  });

  // Trigger B: >100-file PR pages REST files so page-2 deployment path still requires deployment_request approval;
  // once both categories are released it becomes eligible, and if REST paging fails it stays blocked even with both releases.
  const fillerPaths = Array.from({ length: 103 }, (_, index) => `filler/${index + 1}.ts`);
  const all105 = [securityPath, ...fillerPaths, deployPath];
  const makeLargeInput = (releaseDeploy: boolean) => replayInput(mergeReplay({ pulls: (data) => {
    secondPass(data);
    const { pr1491 } = data.repository;
    pr1491.changedFiles = all105.length;
    pr1491.files = { totalCount: all105.length, nodes: all105.slice(0, 100).map(path => ({ path, additions: 1, deletions: 0 })) };
    pr1491.comments.nodes.push(
      comment(secPark, '2026-11-02T21:05:00Z'),
      comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: pr1491.headRefOid, reason: 'I1 ok' }), '2026-11-02T21:06:00Z'),
      ...(releaseDeploy ? [
        comment(depPark, '2026-11-02T21:07:00Z'),
        comment(renderMergeHoldReleaseComment({ category: 'deployment_request', subject: pr1491.headRefOid, reason: 'Deploy ok' }), '2026-11-02T21:08:00Z'),
      ] : []),
    );
  } }, { ...AUTOPILOT_ON, owners: results => {
    for (const path of all105) results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null });
  } }));
  const pagedRunner = (base: BoardCollectInput, failPage2 = false): BoardCollectInput['gh_runner'] => (args) => {
    const match = /\/pulls\/1491\/files\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
    if (match === null) return base.gh_runner!(args);
    const size = Number(match[1]), page = Number(match[2]);
    if (failPage2 && page === 2) return { status: 1, stdout: '', stderr: 'gh: HTTP 500' };
    return { status: 0, stdout: JSON.stringify(all105.slice((page - 1) * size, page * size).map(filename => ({ filename, status: 'modified' }))) };
  };
  const largePending = makeLargeInput(false);
  expect(boardMergeDecisions(collectBoard({ ...largePending, gh_runner: pagedRunner(largePending) })).find(entry => entry.pr === 1491))
    .toMatchObject({ eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining('[deployment_request]') });
  const largeApproved = makeLargeInput(true);
  expect(boardMergeDecisions(collectBoard({ ...largeApproved, gh_runner: pagedRunner(largeApproved) })).find(entry => entry.pr === 1491))
    .toEqual({ pr: 1491, eligible: true });
  expect(boardMergeDecisions(collectBoard({ ...largeApproved, gh_runner: pagedRunner(largeApproved, true) })).find(entry => entry.pr === 1491))
    .toMatchObject({ eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining('Confirm the changed paths') });
});

test('auto-pilot paginates truncated PR comments for owner-park releases and fails closed when unavailable', () => {
  const parkAt = '2026-11-02T21:00:00Z';
  const releaseAt = '2026-11-02T21:10:00Z';
  const parkComment = comment(renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Decide I1' }), parkAt);
  const filler = Array.from({ length: 24 }, (_, index) => comment(`update ${index}`, new Date(Date.parse(parkAt) + (index + 1) * 1000).toISOString()));
  let fullThread: Json[] = [];
  const input = replayInput(mergeReplay({
    pulls: (data) => {
      secondPass(data);
      const { pr1491 } = data.repository;
      const existing = [...pr1491.comments.nodes];
      const releaseComment = comment(renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: pr1491.headRefOid, reason: 'Owner approved' }), releaseAt);
      fullThread = [parkComment, ...filler, ...existing, releaseComment];
      // Truncated GraphQL window hides page-1 park comment while showing the newer release after the boundary.
      pr1491.comments = { pageInfo: { hasPreviousPage: true }, nodes: [...filler.slice(5), ...existing, releaseComment] };
    },
  }, {
    ...AUTOPILOT_ON,
    profile: 'cloud',
    renamed: file => file.startsWith('.archcontext/model/') ? 'src/core/security/credentials.ts' : undefined,
    owners: (results) => { if (!results.some(entry => entry.path === 'src/core/security/credentials.ts')) results.push({ path: 'src/core/security/credentials.ts', matched: false, ambiguous: false, owningCapabilityId: null }); },
  }));

  const pagesRead: number[] = [];
  const paginated = collectBoard({
    ...input,
    gh_runner: (args) => {
      const match = /\/issues\/1491\/comments\?per_page=(\d+)&page=(\d+)$/u.exec(args.at(-1) ?? '');
      if (match === null) return input.gh_runner!(args);
      const size = Number(match[1]), page = Number(match[2]);
      pagesRead.push(page);
      const slice = fullThread.slice((page - 1) * size, page * size)
        .map(({ url, createdAt, authorAssociation, body }) => ({ html_url: url, created_at: createdAt, author_association: authorAssociation, body }));
      return { status: 0, stdout: JSON.stringify(slice) };
    },
  });
  expect(pagesRead.length).toBeGreaterThan(1);
  expect(pagesRead).toEqual(Array.from({ length: Math.floor(fullThread.length / 20) + 1 }, (_, index) => index + 1));
  expect(boardMergeDecisions(paginated).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });

  const unavailable = collectBoard({
    ...input,
    gh_runner: (args) => {
      if ((args.at(-1) ?? '').includes('/issues/1491/comments?')) return { status: 1, stdout: '', stderr: 'gh: HTTP 500' };
      return input.gh_runner!(args);
    },
  });
  expect(decodeBoard(paginated).pull_requests.find(pr => pr.number === 1491)?.autopilot_merge).toEqual({ required_park: null });
  expect(unavailable.pull_requests.find(pr => pr.number === 1491)?.autopilot_merge?.required_park?.category).toBe('high_security_uncertain');
  expect(boardMergeDecisions(unavailable).find(entry => entry.pr === 1491)).toMatchObject({ eligible: false, reason: 'hold_unknown' });
});

test('round 1 owner-boundary paths stop a signed PR', () => {
  for (const [path, category] of [
    ['src/effects/evidence/secret-env.ts', 'high_security_uncertain'],
    ['src/effects/state/coordination-worktree-topology.ts', 'high_security_uncertain'],
    ['scripts/release-owner-steps.sh', 'deployment_request'],
  ]) {
    const board = replay(mergeReplay({ pulls: secondPass }, { ...AUTOPILOT_ON,
      renamed: file => file.startsWith('.archcontext/model/') ? path : undefined,
      owners: (results) => { if (!results.some(entry => entry.path === path)) results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); },
    }));
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject({
      eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining(`[${category}]`),
    });
  }
});

test('round 1 planned PR waits for a park reached through an external blocker', () => {
  const edge = (number: number, nameWithOwner = 'Ancienttwo/repo-harness') => ({ number, state: 'OPEN', repository: { nameWithOwner } });
  const input = replayInput(mergeReplay({
    parent: data => { issueNode(data, 1475).blockedBy.nodes.push(edge(1500)); }, pulls: secondPass,
  }, AUTOPILOT_ON));
  const at = '2026-11-02T21:00:00Z';
  const seen: string[] = [];
  const gh_runner: BoardCollectInput['gh_runner'] = args => {
    const path = args[3] ?? '';
    const target = /^repos\/(Ancienttwo\/repo-harness|Other\/project)\/issues\/(1500|1501)(.*)$/u.exec(path);
    if (target === null) return input.gh_runner!(args);
    const [, repository, number, resource] = target;
    expect(repository).toBe(number === '1500' ? 'Ancienttwo/repo-harness' : 'Other/project');
    const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
    if (resource === '') {
      seen.push(`${repository}#${number}`);
      return ok(restBlocker(repository!, Number(number), number === '1500' ? 1 : 0, number === '1501' ? 1 : 0));
    }
    if (resource!.startsWith('/dependencies/blocked_by?')) return ok([number === '1500' ? [restBlocker('Other/project', 1501, 0, 1)] : []]);
    if (resource!.startsWith('/comments?')) return ok(number === '1501' ? [restComment(comment(PARK, at))] : []);
    throw new Error(`unexpected blocker read: ${path}`);
  };
  const result = runBoardMerge({ ...input, gh_runner, pr: 1491, dry_run: true });
  expect(seen).toEqual(['Ancienttwo/repo-harness#1500', 'Other/project#1501']);
  expect(result.decisions.find(entry => entry.pr === 1491)).toMatchObject({ reason: 'merge_order', detail: expect.stringContaining('Other/project#1501') });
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

test('an external blocker with a regular hold and a park keeps the earlier unit in merge order', () => {
  const repository = { nameWithOwner: 'Ancienttwo/repo-harness' };
  const edge = { number: 1500, state: 'OPEN', repository };
  const input = replayInput(mergeReplay({
    order: [1479, 1475],
    parent: data => { issueNode(data, 1479).blockedBy.nodes.push(edge); },
    pulls: secondPass,
  }, AUTOPILOT_ON));
  const gh_runner: BoardCollectInput['gh_runner'] = args => {
    const path = args[3] ?? '';
    const subject = 'repos/Ancienttwo/repo-harness/issues/1500';
    const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
    if (path === subject) return ok(restBlocker(repository.nameWithOwner, 1500, 0, 2));
    if (path.startsWith(`${subject}/dependencies/blocked_by?`)) return ok([[]]);
    if (path.startsWith(`${subject}/comments?`)) return ok([
        comment(renderMergeHoldComment({ issues: null, reason: 'Wait for a decision' }), '2026-11-02T20:59:00Z'),
        comment(PARK, '2026-11-02T21:00:00Z'),
      ].map(restComment));
    return input.gh_runner!(args);
  };
  const result = runBoardMerge({ ...input, gh_runner, pr: 1491, dry_run: true });
  expect(result.decisions.find(entry => entry.pr === 1491)).toMatchObject({
    eligible: false, reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1479',
  });
});

test('round 1 completes truncated holds for both merge order and attention', () => {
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
  const board = collectBoard({ ...input, gh_runner });
  expect(seen.sort()).toEqual([1479, 1494]);
  expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
  expect(board.pull_requests.find(entry => entry.number === 1494)?.merge_hold.status).toBe('held');
  const failed: BoardV1 = { ...board, pull_requests: board.pull_requests.map(pr => pr.number === 1494
    ? { ...pr, required_check: { status: 'failure', completed_at: at, contexts: [] } } : pr) };
  expect(evaluateBoardAttention(failed).findings.some(finding => finding.rule === 'A14' && finding.pull_requests.includes(1494))).toBe(false);
});

test('round 3 a large hold history uses bounded requests and leaves the unrelated PR eligible', () => {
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
  const result = runBoardMerge({ ...input, gh_runner, pr: 1491, dry_run: true });
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThan(GH_MAX_BUFFER_BYTES);
  expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThan(GH_MAX_BUFFER_BYTES);
  expect(timelinePages).toEqual(pages);
  expect(result.target).toBe(1491);
});

test('round 3 auto-pilot off keeps the standard tier for parking-only paths; the I1/I2 park paths take two reviews and a deployment path takes one (#3885)', () => {
  const paths = [['src/effects/evidence/secret-env.ts', true], ['src/effects/host-config/gate.ts', true], ['scripts/release-owner-steps.sh', false]] as const;
  for (const [path, dual] of paths) {
    const board = replay(mergeReplay({ pulls: data => {
      const { pr1491 } = data.repository;
      pr1491.changedFiles = 1;
      pr1491.files = { totalCount: 1, nodes: [{ path, additions: 1, deletions: 1 }] };
    } }, { owners: results => { results.push({ path, matched: false, ambiguous: false, owningCapabilityId: null }); } }));
    expect(board.pull_requests.find(pr => pr.number === 1491)).toMatchObject({ tier: 'medium', dual_review: dual, acceptance: { status: dual ? 'not_accepted' : 'accepted' } });
    expect(boardMergeDecisions(board).find(entry => entry.pr === 1491)).toMatchObject(dual ? { eligible: false, reason: 'not_accepted' } : { eligible: true });
  }
});

test('round 1 a parent park applies as a batch hold when auto-pilot is off', () => {
  const edit = { parent: (data: Json) => { data.repository.issue.comments.nodes.push(comment(PARK, '2026-11-02T21:00:00Z')); }, pulls: secondPass };
  expect(mergeReason(edit)).toBe('held');
  expect(mergeReason(edit, AUTOPILOT_ON)).toBe('eligible');
});

test.each(['A1', 'A14', 'A15', 'A20'] as const)('a comment hold silences %s on the linked pull request', (rule) => {
  const board = replay(mergeReplay({}, { now: new Date('2026-11-05T02:00:00Z') }));
  const at = '2026-11-02T21:00:00Z';
  const patch: Partial<BoardPullRequestV1> = rule === 'A14' ? { required_check: { status: 'failure', completed_at: at, contexts: [] } }
    : rule === 'A15' ? { review_fail: { url: 'https://github.com/review', recorded_at: at } }
    : rule === 'A20' ? { required_check: { status: 'pending', contexts: [] } } : {};
  const observed = { ...board, pull_requests: board.pull_requests.map(pr => pr.number === 1491 ? { ...pr, ...patch } : pr) };
  const notices = (snapshot: BoardV1) => evaluateBoardAttention(snapshot).findings.filter(finding => finding.rule === rule && finding.pull_requests.includes(1491));
  expect(notices(observed)).toHaveLength(1);
  const held: BoardV1 = { ...observed, items: observed.items.map(item => item.number === 1475 ? {
    ...item, merge_hold: { status: 'held', holds: [{ comment_url: 'https://github.com/hold', issues: null }] },
  } : item) };
  expect(notices(held)).toEqual([]);
});

test('board read keeps large pull request bodies in separate REST responses', () => {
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
  const read = collectBoard({ ...input, gh_runner: gh });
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
  expect(() => collectBoard({ ...input, gh_runner: args => args.some(arg => arg.includes('actions/workflows/ci.yml/runs')) ? enobufs : gh(args) }))
    .toThrow(`gh api --hostname printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
});

test('board read: an optional readiness read over the gh stdout limit fails the board read; another error of that read keeps its result', () => {
  const input = replayInput({});
  const board = input.gh_runner!;
  const repository = 'Ancienttwo/repo-harness';
  const readiness = recordedReadinessGh(() => false);
  const failedJob = { id: 42, name: 'Required / CI', status: 'completed', conclusion: 'failure',
    steps: [{ name: 'Run the shard tests', number: 1, status: 'completed', conclusion: 'failure' }],
    check_run_url: `https://api.github.com/repos/${repository}/check-runs/77` };
  // A failed required check reaches the optional annotations read; `annotations` answers that one read.
  const readWith = (annotations: { status: number | null; stdout: string; stderr?: string; error?: Error }) => {
    const runner: BoardCollectInput['gh_runner'] = (args) => {
      const path = args[0] === 'api' ? args[1]! : '';
      if (args[1]?.includes('/check-runs?')) return { status: 0, stdout: JSON.stringify([{ total_count: 1, check_runs: [{
        name: 'Required / CI', head_sha: args[1].split('/')[4], status: 'completed', conclusion: 'failure',
        app: { id: 15368, slug: 'github-actions' }, details_url: `https://github.com/${repository}/actions/runs/41/job/42`,
      }] }]) };
      if (path === `repos/${repository}/actions/runs/41/attempts/1/jobs?per_page=100`) return { status: 0, stdout: JSON.stringify({ total_count: 1, jobs: [failedJob] }) };
      if (path === `repos/${repository}/check-runs/77/annotations?per_page=100`) return annotations;
      return args.at(-1) === 'github.com' || args.includes(`github.com/${repository}`) ? readiness(args) : board(args);
    };
    return collectBoard({ ...input, readiness: undefined, gh_runner: runner });
  };
  // An output that the product cannot take in full is not an absent annotation feed.
  const enobufs = { status: null, stdout: '', error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) };
  expect(() => readWith(enobufs)).toThrow(`printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
  // Every other error of that optional read keeps its current result: the read continues without annotations.
  expect(readWith({ status: 2, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' }).pull_requests[0]!.merge_readiness)
    .toMatchObject({ ready: false, blockers: [{ code: 'checks_failed' }] });
});

test('each attention finding names its priority, and a delivery sorts the entries by it', () => {
  // The merge fixture: #1491 is accepted, ready and unmerged (A1, P2), t1 is blocked for 11 min (A3, P0) and #1491 is eligible (A11, P2).
  const board = replay(mergeReplay());
  const attention = evaluateBoardAttention(board);
  expect(attention.protocol).toBe(2);
  // The priority has one source, and the record names every rule of the protocol.
  expect(BOARD_RULE_PRIORITY).toEqual({
    A1: 'P2', A3: 'P0', A4: 'P1', A5: 'P1', A6: 'P1', A7: 'P2', A8: 'P3', A9: 'P3', A10: 'P2', A11: 'P2',
    A12: 'P1', A13: 'P1', A14: 'P2', A15: 'P2', A16: 'P1', A17: 'P1', A18: 'P2', A19: 'P1', A20: 'P2', A21: 'P1', A22: 'P1', A23: 'P1',
    R1: 'P2', R2: 'P2', R3: 'P1', R4: 'P2', R5: 'P1', R7: 'P2', R8: 'P2', R9: 'P2',
  });
  expect(attention.findings.map(finding => [finding.rule, finding.priority])).toContainEqual(['A3', 'P0']);
  expect(attention.findings.map(finding => [finding.rule, finding.priority])).toContainEqual(['A11', 'P2']);
  expect(attention.findings.map(finding => finding.priority)).toEqual(attention.findings.map(finding => BOARD_RULE_PRIORITY[finding.rule]));

  const delivery = planAttentionDeliveries(board, attention, 0).deliveries.find(entry => entry.route === 'orchestrator')!;
  const entries = delivery.text.slice('[rh-attention] #1474 '.length).split('; ');
  // `evaluateBoardAttention` lists A1 before A3: the delivery puts P0 first.
  expect(entries[0]).toBe('P0 A3: worker t1 is blocked for 11 min');
  expect(entries.some(entry => entry.startsWith('P2 A1: #1491 is accepted and ready, unmerged for'))).toBe(true);
  expect(entries.some(entry => entry.startsWith('P2 A11: eligible: run rh board merge --parent 1474 --pr 1491'))).toBe(true);
  const ranks = entries.map(entry => BOARD_PRIORITY_ORDER.indexOf(entry.slice(0, 2) as BoardPriority));
  expect(ranks).toEqual([...ranks].sort((left, right) => left - right));

  // No entry and no `board attention` finding line is without a priority.
  expect(delivery.text).toMatch(/^\[rh-attention\] #1474 (P[0-3] [AR][0-9]+: .+)(; P[0-3] [AR][0-9]+: .+)*$/u);
  const lines = renderAttentionText(attention).split('\n').filter(Boolean);
  for (const line of lines.slice(0, attention.findings.length)) expect(line).toMatch(/^P[0-3] [AR][0-9]+ (orchestrator|advisor): /u);
  // The unevaluated rules keep their own line: an unread rule has no priority.
  for (const line of lines.slice(attention.findings.length)) expect(line).toMatch(/^[AR][0-9]+ not evaluated: /u);
});

test('board read observes every REST parent page and refuses an incomplete parent source', () => {
  const single = replay({ profile: 'cloud' });
  const paged = replay({ profile: 'cloud', pages: { size: 4 } });
  expect(paged.items.map(item => [item.number, item.pull_requests])).toEqual(single.items.map(item => [item.number, item.pull_requests]));
  // #1482 is on the third page: the gate sees it closed, as it sees a closed sub-issue on the first page.
  const closedOnLastPage = mergeReplay({ order: [1482, 1475], parent: (data) => { issueNode(data, 1482).state = 'CLOSED'; } }, { profile: 'cloud', pages: { size: 4 } });
  expect(boardMergeDecisions(replay(closedOnLastPage)).find(entry => entry.pr === 1491)).toEqual({ pr: 1491, eligible: true });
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
  const coordinator = (released: boolean) => {
    const { parent } = readParent(replayInput(mergeReplay({ parent: (data) => { if (released) data.repository.issue.comments.nodes.push(release); } }, { comments: { older: [earlier] } })));
    const quota = {
      claude: { state: 'normal', remaining: 80, mode: 'normal' },
      chatgpt: { state: 'normal', remaining: 30, mode: 'normal', credits: 'off' },
      agy_gemini: { state: 'unknown', remaining: null },
      agy_other: { state: 'unknown', remaining: null },
      google_ai_ultra: { state: 'unknown', remaining: null },
      gemini_app: { state: 'unknown', remaining: null },
    } as const;
    return planDispatch({ seats: DEFAULT_SEATS_CONFIG, quota, terminals: [], parent }).coordinator;
  };
  expect([coordinator(false), coordinator(true)]).toEqual([claim.url, null]);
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
  const { parent } = readParent(input);
  const parentReadCalls = calls.length;
  expect(parent.repository.name_with_owner).toBe('Ancienttwo/repo-harness');
  expect(parent.parent_repository).toBe(CROSS_PARENT_REPOSITORY);
  // The board sub-issues, #1475 included, are those of the single-repository read: the closed twin does not replace it.
  expect(parent.sub_issues).toEqual(readParent(replayInput({ profile })).parent.sub_issues);
  expect(parent.foreign_sub_issues).toEqual([{
    repository: FOREIGN_REPOSITORY, number: 1475, title: parent.sub_issues[0]!.title, url: `https://github.com/${FOREIGN_REPOSITORY}/issues/1475`, state: 'closed',
  }]);
  // Pull requests, checks, policy and readiness come from the board repository: the board is the single-repository board
  // with the parent repository and the sub-issue of the other repository.
  const same = replay({ profile, pulls: qualifyParentRefs });
  const expected = { ...same, parent: { ...same.parent, repository: CROSS_PARENT_REPOSITORY }, foreign_items: parent.foreign_sub_issues };
  expect(collectBoard(input)).toEqual(expected);
  expect(await collectBoardAsync({ ...input, gh_runner: async args => input.gh_runner!(args) })).toEqual(expected);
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

test('a parent in another repository excludes no board link by number: a sub-issue and a bare ref with the parent number stay (#4267)', () => {
  const sameNumber = collectBoard(crossRepositoryInput({ parent: (data) => { issueNode(data, 1483).number = 1474; } }));
  expect(sameNumber.items.map(item => item.number)).toContain(1474);
  // `Refs #1474` names Ancienttwo/repo-harness#1474, which is off the board, so the tier of #1491 is unknown.
  const tiered = (data: Json) => { issueNode(data, 1475).labels.nodes.push({ name: 'tier:low' }); };
  const tier = (board: BoardV1) => board.pull_requests.find(pr => pr.number === 1491)!.tier;
  expect(tier(collectBoard(crossRepositoryInput({ parent: tiered })))).not.toBeNull();
  expect(tier(collectBoard(crossRepositoryInput({ parent: tiered, pulls: (data) => { data.repository.pr1491.body += '\n\nRefs #1474'; } })))).toBeNull();
});

test('the plan gate of a parent in another repository treats an absent plan as optional and applies holds of the board repository only (#4267)', () => {
  const board = collectBoard(crossRepositoryInput({}));
  const pr = board.pull_requests.find(entry => entry.number === 1491)!;
  const twoItems: BoardV1 = { ...board, plan: { status: 'absent', truncated: false }, items: board.items.slice(0, 2) };
  expect(planRefusal(twoItems, pr)).toBeNull();
  expect(planRefusal({ ...twoItems, foreign_items: undefined }, pr)).toBeNull();
  expect(planRefusal({ ...twoItems, plan: { status: 'unavailable', comment_url: 'https://example.test/p', reason: 'bad plan' } }, pr))
    .toEqual({ reason: 'plan_unavailable', detail: 'the plan is unavailable: bad plan' });
  const planned = (holds: Json[]) => {
    const held = collectBoard(crossRepositoryInput({ parent: (data) => {
      const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1479], holds, seat_limits: { worker: 4 } };
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``, '2026-11-02T22:00:00Z'));
    } }));
    return planRefusal(held, held.pull_requests.find(entry => entry.number === 1491)!);
  };
  // A hold without a repository names aimpact-inc/byok-sdk#1475, not the board sub-issue #1475 that #1491 closes.
  expect(planned([{ issue: 1475, reason: 'held upstream' }])).toBeNull();
  expect(planned([{ issue: 1475, repository: 'Ancienttwo/repo-harness', reason: 'held here' }])).toEqual({ reason: 'plan_hold', detail: 'the plan holds #1475: held here' });
});

test('scoped merge hold on a cross-repo parent keys issues by repository + number and fails closed on bare refs (#4288)', () => {
  const parentRepo = CROSS_PARENT_REPOSITORY; // aimpact-inc/byok-sdk
  const genUiRepo = 'aimpact-inc/gen-ui';
  const mingliRepo = FOREIGN_REPOSITORY; // astrozi-ai/mingli-ui
  const holdUrl = `https://github.com/${parentRepo}/issues/2968#issuecomment-4288`;
  const makeCrossBoard = (boardRepo: string, otherRepo: string, holdBody: string): BoardV1 => {
    const template = replay(mergeReplay());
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
  const holdGenUiBody = renderMergeHoldComment({ issues: [{ repository: genUiRepo, number: 2 }], reason: 'hold gen-ui only' });
  expect(holdGenUiBody).toBe(`repo-harness merge hold\nIssues: ${genUiRepo}#2\nReason: hold gen-ui only`);
  const genUiBoard = makeCrossBoard(genUiRepo, mingliRepo, holdGenUiBody);
  const mingliBoard = makeCrossBoard(mingliRepo, genUiRepo, holdGenUiBody);
  expect(decodeBoard(JSON.parse(JSON.stringify(genUiBoard)))).toEqual(genUiBoard);
  expect(prHasCommentHold(genUiBoard, genUiBoard.pull_requests[0]!)).toBe(true);
  expect(reviewGateSkip(genUiBoard, genUiBoard.pull_requests[0]!)).toMatchObject({ reason: 'merge_hold' });
  expect(boardMergeDecisions(genUiBoard)[0]).toMatchObject({ pr: 29, eligible: false, reason: 'held', detail: `merge hold on parent ${parentRepo}#2968: ${holdUrl}` });
  expect(prHasCommentHold(mingliBoard, mingliBoard.pull_requests[0]!)).toBe(false);
  expect(reviewGateSkip(mingliBoard, mingliBoard.pull_requests[0]!)).toMatchObject({ reason: 'accepted' });
  expect(boardMergeDecisions(mingliBoard)[0]).toEqual({ pr: 31, eligible: true });

  // Qualified hold for astrozi-ai/mingli-ui#2 (matched case-insensitively) holds only mingli-ui#2.
  const holdMingliBody = renderMergeHoldComment({ issues: [{ repository: 'Astrozi-AI/Mingli-UI', number: 2 }], reason: 'hold mingli-ui only' });
  const genUiUnhold = makeCrossBoard(genUiRepo, mingliRepo, holdMingliBody);
  const mingliHeld = makeCrossBoard(mingliRepo, genUiRepo, holdMingliBody);
  expect(prHasCommentHold(genUiUnhold, genUiUnhold.pull_requests[0]!)).toBe(false);
  expect(prHasCommentHold(mingliHeld, mingliHeld.pull_requests[0]!)).toBe(true);

  // Fail closed: bare #<n> on a cross-repository parent throws BoardSourceError during projection, collectBoard, matching, and decodeBoard.
  const bareHoldBody = renderMergeHoldComment({ issues: [{ repository: null, number: 2 }], reason: 'unqualified ref' });
  expect(() => makeCrossBoard(genUiRepo, mingliRepo, bareHoldBody)).toThrow(BoardSourceError);
  expect(() => makeCrossBoard(genUiRepo, mingliRepo, bareHoldBody)).toThrow(/cross-repository parent aimpact-inc\/byok-sdk.*#2.*aimpact-inc\/gen-ui/);
  expect(() => collectBoard(crossRepositoryInput({
    parent: (data) => { data.repository.issue.comments.nodes.push(comment('repo-harness merge hold\nIssues: #1475\nReason: bare ref', '2026-11-02T22:00:00Z')); },
  }))).toThrow(BoardSourceError);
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

test('board merge: every hold stays in force until a strictly newer release on its own thread; Issues: scopes only a parent hold', () => {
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
    mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'])),
    mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['pr', RELEASE, '2026-11-02T21:30:00Z'])),
    mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['pr', RELEASE, '2026-11-02T21:00:00Z'])),
    mergeReason(on(['pr', HOLD, '2026-11-02T21:00:00Z'], ['issue', RELEASE, '2026-11-02T21:30:00Z'])),
    mergeReason(on(['issue', `${HOLD}\nIssues: #999`, '2026-11-02T21:00:00Z'])),
    mergeReason(on(['parent', `${HOLD}\nIssues: #1479`, '2026-11-02T21:00:00Z'])),
    mergeReason(on(['parent', HOLD, '2026-11-02T21:00:00Z'])),
    mergeReason(on(['parent', HOLD, '2026-11-02T21:00:00Z'], ['parent', `${HOLD}\nIssues: #1479`, '2026-11-02T21:10:00Z'])),
    // The parent thread is read to its oldest page: a hold there stays in force until a newer release.
    mergeReason({}, { comments: { older: [[comment(HOLD, '2026-11-01T10:00:00Z')]] } }),
    mergeReason(on(['parent', RELEASE, '2026-11-02T21:00:00Z']), { comments: { older: [[comment(HOLD, '2026-11-01T10:00:00Z')]] } }),
    mergeReason(on(['issue', HOLD, '2026-11-02T18:34:59Z'])),
    ...['2026-11-02T18:34:59Z', '2026-11-02T21:00:00Z'].map(at =>
      mergeReason(on(['issue', HOLD, '2026-11-02T18:34:59Z'], ['issue', RELEASE, at]))),
  ]).toEqual(['held', 'eligible', 'held', 'held', 'held', 'eligible', 'held', 'held', 'held', 'eligible', 'held', 'held', 'eligible']);
});

test('board merge: corrupt plan, a draft, plan holds, plan order for every linked item, disabled Low skip, a missing Claude review, a red Required / CI, readiness and the policy switch each refuse; absent plan and Low tier merge directly', () => {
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
    mergeReason({ parent: (data) => { data.repository.issue.comments.nodes.pop(); } }),
    mergeReason({}, {}, 1499),
    mergeReason({ holds: [{ issue: 1475, reason: 'owner item' }] }),
    mergeReason({ order: [1479, 1475] }),
    mergeReason({ order: [1475, 1479, 1476], pulls: (data) => { data.repository.pr1491.body += '\nRefs #1476\n'; } }),
    mergeReason({ order: [1476, 1475], pulls: (data) => { data.repository.pr1491.body += '\nRefs #1476\n'; } }),
    mergeReason({ order: [1479] }),
    mergeReason({ ...lowGreen, order: [1479, 1475] }, { ready: [1494], autopilot: { low_tier_skip: false } }, 1494),
    mergeReason({ dual: true }),
    mergeReason({ pulls: (data) => { for (const check of data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) if (check.name === 'Required / CI') check.conclusion = 'FAILURE'; } }),
    mergeReason({}, { ready: [] }),
    mergeReason({}, { policy: POLICY_OFF }),
  ]).toEqual(['plan_unavailable', 'draft', 'plan_hold', 'merge_order', 'merge_order', 'merge_order', 'not_in_merge_order', 'not_accepted', 'not_accepted', 'required_check', 'not_ready', 'acceptance_merge_off']);
  // A missing policy file means on (2026-12-12): only an explicit off stops board merges.
  expect(mergeReason({}, { policy: POLICY_ABSENT })).toBe('eligible');
  // A Low PR merges directly via tier_low outside auto-pilot too once ready and green.
  expect(mergeReason({ ...lowGreen, order: [1479, 1475] }, { ready: [1494] }, 1494)).toBe('eligible');
  // An absent plan on a >2-child parent merges cleanly in blocked-by order.
  expect(mergeReason({ parent: (data) => { data.repository.issue.comments.nodes = data.repository.issue.comments.nodes.filter((node: Json) => !node.body.startsWith('repo-harness plan')); } })).toBe('eligible');
  // An issue without a tier label takes the Medium rule: one claimed different-family PASS accepts it (#3885).
  expect(mergeReason({ parent: (data) => { issueNode(data, 1475).labels.nodes = []; } })).toBe('eligible');
  // A PR whose items span two plan units can never see the earlier unit closed first; a linked issue outside the board fails closed.
  const decision = (edit: Parameters<typeof mergeReplay>[0]) => boardMergeDecisions(replay(mergeReplay(edit))).find(entry => entry.pr === 1491);
  expect(decision({ order: [1475, 1479], pulls: (data) => { data.repository.pr1491.body += '\nCloses #1479\n'; } }))
    .toMatchObject({ reason: 'merge_order', detail: '#1475 #1479 span 2 plan units; split the PR' });
  // With a plan, the plan unit decides the order; a bundle claim on the head branch does not.
  const bundleClaims = (branch: string) => (data: Json) => {
    for (const number of [1475, 1479]) {
      issueNode(data, number).comments.nodes.push({ url: `https://github.com/Ancienttwo/repo-harness/issues/${number}#issuecomment-9${number}`, createdAt: '2026-11-02T23:00:00Z', authorAssociation: 'OWNER',
        body: `repo-harness issue claim\nStatus: active\nRole: writer\nBranch: ${branch}\nIssues: #1475, #1479` });
    }
  };
  const closesBoth = (data: Json) => { data.repository.pr1491.body += '\nCloses #1479\n'; };
  expect(mergeReason({ order: [[1475, 1479]], parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' }); }, pulls: closesBoth })).toBe('eligible');
  expect(decision({ order: [1475, 1479], parent: bundleClaims('feat/1475-hc-transport'), pulls: closesBoth }))
    .toMatchObject({ reason: 'merge_order', detail: '#1475 #1479 span 2 plan units; split the PR' });
  // A unit merges only after every issue of each earlier unit is closed; an issue of its own unit does not wait.
  const closed = (...numbers: number[]) => (data: Json) => { for (const number of numbers) issueNode(data, number).state = 'CLOSED'; };
  expect(decision({ order: [[1476, 1479], 1475], parent: closed(1476) })).toMatchObject({ reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1479' });
  expect(mergeReason({ order: [[1476, 1479], 1475], parent: closed(1476, 1479) })).toBe('eligible');
  // A closed issue that the PR refs spans no unit, and the earlier units still decide.
  const refsClosed = (data: Json) => { data.repository.pr1491.body += '\nRefs #1476\n'; };
  expect(decision({ order: [[1476, 1479], 1475], parent: closed(1476), pulls: refsClosed })).toMatchObject({ reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1479' });
  expect(mergeReason({ order: [[1476, 1479], 1475], parent: (data) => { closed(1476, 1479)(data); issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); }, pulls: refsClosed })).toBe('eligible');
  // Only open linked issues set the PR's unit: a closed ref in a later unit neither spans nor makes the PR wait for itself.
  const tiered = (data: Json) => { issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); };
  expect(mergeReason({ order: [1475, 1476], parent: (data) => { closed(1476)(data); tiered(data); }, pulls: refsClosed })).toBe('eligible');
  expect(mergeReason({ order: [1475, 1476], parent: (data) => { closed(1475, 1476)(data); tiered(data); }, pulls: refsClosed })).toBe('eligible');
  expect(mergeReason({ order: [[1475, 1479], 1476] })).toBe('eligible');
  expect(decision({ pulls: (data) => { data.repository.pr1491.body += '\nRefs #1460\n'; } })).toMatchObject({ reason: 'item_off_board' });
  // A parent with two children or fewer needs no plan: it merges in blocked-by order.
  const planless = (blocker: string | null) => (data: Json) => {
    const { issue } = data.repository;
    issue.comments.nodes = issue.comments.nodes.filter((node: Json) => !node.body.startsWith('repo-harness plan'));
    issue.subIssues.nodes = issue.subIssues.nodes.filter((node: Json) => [1475, 1479].includes(node.number));
    if (blocker !== null) issueNode(data, 1475).blockedBy.nodes.push({ number: 1479, state: blocker });
  };
  expect([planless(null), planless('CLOSED'), planless('OPEN')].map(parent => mergeReason({ parent }))).toEqual(['eligible', 'eligible', 'merge_order']);
  expect(decision({ parent: planless('OPEN'), pulls: (data) => { data.repository.pr1491.body += '\nCloses #1479\n'; } }))
    .toMatchObject({ reason: 'merge_order', detail: 'blocker #1479 is closed only by this PR; split the PR' });
  // A bundle that closes its own blocker passes the order; #1479 has no tier label, so the Medium rule accepts it on one PASS (#3885).
  expect(decision({ parent: (data) => { planless('OPEN')(data); bundleClaims('feat/1475-hc-transport')(data); }, pulls: closesBoth })).toEqual({ pr: 1491, eligible: true });
  // A Low PR is accepted via tier_low both outside and inside auto-pilot.
  expect(replay(mergeReplay({ ...lowGreen, order: [1479, 1475] })).pull_requests.find(pr => pr.number === 1494)!.acceptance).toMatchObject({ status: 'accepted', via: 'tier_low' });
});

test('merge policy: the policy file of the default branch through the one parser; an absent file or key reads as on', () => {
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
  expect(cases.map(([policy]) => replay({ policy }).acceptance_merge)).toEqual(cases.map(([, expected]) => expected) as BoardV1['acceptance_merge'][]);
});

test('seat branch: git in the terminal directory on both reads; each unreadable directory gives null and no path reaches the payload', () => {
  const branched = tmpWorkspace('board-seat-branch'); roots.push(branched);
  initGitRepo(branched);
  run('git', ['checkout', '-q', '-b', 'feat/1806-seat'], branched);
  const detached = tmpWorkspace('board-seat-detached'); roots.push(detached);
  initGitRepo(detached);
  run('git', ['commit', '-q', '--allow-empty', '-m', 'one'], detached);
  run('git', ['checkout', '-q', '--detach'], detached);
  const plain = tmpWorkspace('board-seat-plain'); roots.push(plain);
  const directories: Readonly<Record<string, string | undefined>> = { t1: branched, t2: detached, t3: plain, t4: join(plain, 'gone'), t5: undefined };
  const terminal = (cwd: string | undefined) => ({ cwd, labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.parent': '1474' } });
  const hc = watchHc({ FAKE_LS: Object.keys(directories).map(address => ({ address, state: 'live' })),
    FAKE_TERMINALS: Object.fromEntries(Object.entries(directories).map(([address, cwd]) => [address, terminal(cwd)])) });
  const expected = [['t1', 'feat/1806-seat'], ['t2', null], ['t3', null], ['t4', null], ['t5', null]];
  const execution = replay({ host: boardHostPorts(hc.options) }).execution;
  expect(execution.status === 'observed' && execution.terminals.map(seat => [seat.address, seat.branch])).toEqual(expected);
  const read = boardHostPorts(hc.options).seatTerminals('1186405141');
  if (read.status !== 'observed') throw new Error(read.reason);
  const list = projectBoardSeats('1186405141', REPLAY_NOW.toISOString(), seatTerminalsWithBranches(read.terminals));
  expect(list.seats.map(seat => [seat.address, seat.branch])).toEqual(expected);
  expect(JSON.stringify([execution, list])).not.toContain(plain);
  expect(JSON.stringify([execution, list])).not.toContain(branched);
});

test('board seats CLI: includes seats without a parent and keeps the repository seat fields and branches', () => {
  const labels = { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '1941', 'repo-harness.pr': '1942' };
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
    .toEqual([['t1', 'worker', 1941, 1942, null, 'main'], ['t2', 'worker', 1941, 1942, '1900', null]]);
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

type GhAnswer = { readonly status: number; readonly stdout: string; readonly stderr?: string };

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
    { ...terminal, state: 'live', labels: { seat: 'worker', parent: '1474', issue: 'invalid' } },
    { ...terminal, state: 'live', address: 't2', labels: { seat: 'worker', parent: '1474', pr: 'invalid' } },
    { ...terminal, state: 'live', address: 't3', labels: { seat: '', parent: '1651' } },
  ]);
  expect(decodeBoardSeats(JSON.parse(JSON.stringify(seats))).seats.map(seat => [seat.seat, seat.seat_status])).toEqual([
    ['worker', 'unavailable'], ['worker', 'unavailable'], ['', 'unavailable'],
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

test('acceptance: round-4 records with bare SHAs, an unparsed record, and a Low closing issue outside the board', () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const board = replay({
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
  expect(evaluateBoardAttention(board).unevaluated.filter(entry => entry.subject === '#1491').map(entry => entry.rule)).toEqual(['A1', 'A15']);
});

// One round is one subject SHA: both reviews of a High round are rows of round 1 on one head (#1538).
test('acceptance: every record on the head counts, and one FAIL withholds acceptance', () => {
  const record = (sha: string, verdict: 'PASS' | 'FAIL') => `repo-harness acceptance record\n\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 1 | acceptor | ${sha} | ${verdict} |\n`;
  const board = replay({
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

test('one hit for each rule that the recorded state does not trigger', () => {
  const later = new Date('2026-11-03T02:00:00Z');
  const plan = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476], holds: [], seat_limits: { worker: 3 } };
  const hook = 'src/cli/installer/uninstall.ts';
  const board = replay({
    now: later,
    hcVersion: '0.1.15',
    owners: (results) => { results.push({ path: hook, matched: false, ambiguous: false, owningCapabilityId: null }); },
    parent: (data) => {
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n`, '2026-11-02T23:00:00Z'));
      issueNode(data, 1475).comments.nodes.push(comment('repo-harness issue claim status\nClaim: x\nStatus: done\nPR: #1491 head 20e2cbd2\n', '2026-11-02T21:50:00Z'));
      issueNode(data, 1477).comments.nodes.push(comment('repo-harness issue claim status\nClaim: x\nStatus: done\nPR: #1460 head 0123abcd\n', '2026-11-02T21:50:00Z'));
      issueNode(data, 1477).blockedBy.nodes.push({ number: 1490, state: 'CLOSED' });
      issueNode(data, 1478).blockedBy.nodes.push({ number: 1480, state: 'OPEN' });
      issueNode(data, 1480).blockedBy.nodes.push({ number: 1478, state: 'OPEN' });
      issueNode(data, 1476).labels.nodes.push({ name: 'tier:low' });
      issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' });
    },
    pulls: (data) => {
      const pr1499 = data.repository.pr1499;
      pr1499.baseRefName = 'main';
      pr1499.isDraft = false;
      pr1499.files = { totalCount: 1, nodes: [{ path: 'src/effects/terminal/task-session.ts', additions: 10, deletions: 2 }] };
      // The recorded FAIL rows of an older head would keep #1499 on its review rule; R4 reads it as a Low PR accepted by tier.
      pr1499.comments.nodes = [];
      pr1499.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({ name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } });
      // #1494 (tier:medium #1479) changes a deletion path: R5.
      data.repository.pr1494.files.nodes.push({ path: hook });
      data.repository.pr1494.files.totalCount += 1;
      // A newer commit than the claim status on #1475, while its worker t13 reports done.
      data.repository.pr1491.commits.nodes[0].commit.committedDate = '2026-11-02T22:00:00Z';
    },
  });
  const hits = rules(board);
  for (const rule of ['A4', 'A5', 'A6', 'A8', 'R1', 'R3', 'R4', 'R5'] as const) expect(hits).toContain(rule);
  const findings = evaluateBoardAttention(board).findings;
  expect(findings.find(finding => finding.rule === 'A8')?.message).toBe(`hc client 0.1.15 is below the repo-harness floor ${HC_MIN_VERSION}; run hc update --version ${HC_MIN_VERSION}`);
  expect(findings.filter(finding => finding.rule === 'A6').map(finding => finding.issues)).toEqual([[1477, 1490], [1478, 1480]]);
  expect(findings.find(finding => finding.rule === 'R1')?.issues).toEqual([1477, 1478, 1479, 1480, 1481, 1482, 1483]);
  // R3: #1494 changes `.github/` for tier:medium #1479. #1499 (tier:low #1476) changes no hazard path. A tier:high item is no hit.
  expect(findings.filter(finding => finding.rule === 'R3').map(finding => [finding.pull_requests, finding.issues])).toEqual([[[1494], [1479]]]);
  const high = { ...board, items: board.items.map(item => (item.number === 1479 ? { ...item, tier: 'high' as const } : item)) };
  expect(rules(high)).not.toContain('R3');
  // A pull request without a complete file list is unevaluated, never a miss.
  const partial = evaluateBoardAttention({ ...board, pull_requests: board.pull_requests.map(pr => (pr.number === 1494 ? { ...pr, files: null } : pr)) });
  expect(partial.findings.map(finding => finding.rule)).not.toContain('R3');
  expect(partial.unevaluated.filter(entry => entry.rule === 'R3').map(entry => [entry.reason, entry.subject])).toEqual([['files_incomplete', '#1494']]);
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

  // A rule that cannot read its input lists the subject: no status time, no issue label, an issue or a claim PR off the board.
  const [blocked, done] = board.execution.status === 'observed' ? board.execution.terminals : [];
  const terminals = [{ ...blocked!, status_ms: null }, { ...done!, issue: 1460 }, { ...done!, address: 't9', issue: null }] as BoardTerminalV1[];
  expect(evaluateBoardAttention({ ...board, execution: { status: 'observed', terminals } }).unevaluated
    .filter(entry => ['A3', 'A4', 'A5'].includes(entry.rule)).map(entry => [entry.rule, entry.reason, entry.subject])).toEqual([
    ['A3', 'status_time_missing', 't1'], ['A4', 'issue_off_board', 't2'], ['A4', 'issue_label_missing', 't9'], ['A5', 'claim_pr_off_board', '#1477'],
  ]);
  // A9: a live seat of a merged pull request is reported; a finished one is not.
  const merged = evaluateBoardAttention({ ...board, pull_requests: board.pull_requests.map(pr => (pr.number === 1494 ? { ...pr, state: 'merged' as const } : pr)),
    execution: { status: 'observed', terminals: [{ ...done!, pr: 1494 }, { ...done!, address: 't9', pr: 1494, state: 'finished' }] as BoardTerminalV1[] } });
  expect(merged.findings.filter(finding => finding.rule === 'A9').map(finding => [finding.terminals, finding.pull_requests])).toEqual([[['t2'], [1494]]]);
});

test('A9 binds an issue-labeled seat to a merged pull request only when its branch or closing link matches', () => {
  const recorded = replay();
  if (recorded.execution.status !== 'observed') throw new Error('the replay observes the seats');
  const baseSeat = recorded.execution.terminals[0]!;
  const worker = (address: string, patch: Partial<Extract<BoardTerminalV1, { readonly seat_status: 'observed' }>>): BoardTerminalV1 =>
    ({ ...baseSeat, address, seat: 'worker', status: 'working', issue: 1479, pr: null, branch: null, ...patch });
  const a9Hits = (board: BoardV1) => evaluateBoardAttention(board).findings
    .filter(finding => finding.rule === 'A9')
    .map(finding => [finding.terminals, finding.pull_requests]);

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
  expect(a9Hits(refsMergedBoard)).toEqual([[['t12'], [1494]], [['t13'], [1494]]]);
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
  expect(a9Hits(closingMergedBoard)).toEqual([[['t15'], [1494]], [['t16'], [1494]]]);
});

test('R5 and the effective tier read the High list: board record-writing code is Medium on one PASS row; a change hazard path is High on one PASS row; an I1/I2 or I3 path or incomplete evidence is High and needs two (#3885)', () => {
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
      pr1499.comments.nodes.push(comment(renderAcceptanceClaim(receipt(pr1499.headRefOid)), claimAt));
      pr1499.comments.nodes.push(comment(renderAcceptanceRecord(receipt(pr1499.headRefOid), `https://github.com/Ancienttwo/repo-harness/pull/1499#issuecomment-${Date.parse(claimAt)}`), '2026-11-02T22:00:00Z'));
    },
  });
  const view = (files: string[], tier = 'tier:medium', incomplete = false, policy?: GhAnswer, renamed?: Replay['renamed'], contents?: Replay['contents']) => {
    const read = board(files, tier, incomplete, policy, renamed, contents);
    const pr = read.pull_requests.find(entry => entry.number === 1499)!;
    const attention = evaluateBoardAttention(read);
    return [pr.tier, pr.acceptance.status,
      ...attention.findings.filter(finding => finding.rule === 'R5' && finding.pull_requests.includes(1499)).map(finding => finding.message),
      ...attention.unevaluated.filter(entry => entry.rule === 'R5' && entry.subject?.startsWith('#1499') === true).map(entry => `${entry.reason}: ${entry.subject}`)];
  };
  expect(view([boardWriter])).toEqual(['medium', 'accepted']);
  expect(view([boardWriter, hook])).toEqual(['high', 'not_accepted', `#1499 changes ${hook} (deletion), a High signal, but #1476 is tier:medium`]);
  expect(view([hook], 'tier:high')).toEqual(['high', 'not_accepted']);
  // A change hazard path sets the High tier whatever the label, but off I1/I2 paths one different-family PASS accepts it; R3 names the label.
  expect(view(['.github/workflows/ci.yml'])).toEqual(['high', 'accepted']);
  // A modified workflow whose YAML changes only allowlisted keys has no hazard hit: its labels set the tier and R3 stays quiet. Another key stays High.
  const job = (extra: string) => (_path: string, side: string) => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n${side === 'head' ? extra : ''}    steps:\n      - run: bun test\n`;
  expect(view(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, job('    timeout-minutes: 5\n'))).toEqual(['medium', 'accepted']);
  expect(rules(board(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, job('    timeout-minutes: 5\n')))).not.toContain('R3');
  expect(view(['.github/workflows/x.yml'], 'tier:low', false, undefined, undefined, job('    timeout-minutes: 5\n'))[0]).toBe('medium');
  expect(view(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, job('    permissions: write-all\n'))).toEqual(['high', 'accepted']);
  // The old side is the merge base: a run change that the base tip shares with a stale head stays High, and R3 names it.
  const stale = (_path: string, side: 'merge_base' | 'base' | 'head') => `on: push\njobs:\n  test:\n${side === 'head' ? '    timeout-minutes: 5\n' : ''}    steps:\n      - run: ${side === 'merge_base' ? 'bun test' : 'bun run test:unit'}\n`;
  const advanced = board(['.github/workflows/x.yml'], 'tier:medium', false, undefined, undefined, stale, 'c'.repeat(40));
  expect(advanced.pull_requests.find(entry => entry.number === 1499)!.tier).toBe('high');
  expect(rules(advanced)).toContain('R3');
  // A release path alone is Medium too, and R5 still names the label.
  expect(view(['src/core/release/notes.ts'])).toEqual(['medium', 'accepted', '#1499 changes src/core/release/notes.ts (release), a High signal, but #1476 is tier:medium']);
  // A repository I3 path sets High; a policy that the board cannot read sets High too.
  const i3 = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"review":{"i3_paths":["src/effects/board/**"]}}').toString('base64') }) };
  expect(view([boardWriter], 'tier:medium', false, i3)).toEqual(['high', 'not_accepted']);
  // A rename out of an I3 glob is High by its source path.
  expect(view(['src/core/moved.ts'], 'tier:medium', false, i3, path => (path === 'src/core/moved.ts' ? boardWriter : undefined))).toEqual(['high', 'not_accepted']);
  expect(view([boardWriter], 'tier:medium', false, { status: 1, stdout: 'HTTP 502' })).toEqual(['high', 'not_accepted']);
  // An incomplete file list can hide a High path: High, and R5 lists it as unevaluated.
  expect(view([boardWriter], 'tier:medium', true)).toEqual(['high', 'not_accepted', 'files_incomplete: #1499']);
});

test('board review plans two seats for a change to the helper runner', () => {
  const path = 'src/effects/runtime/helper-runner.ts';
  const board = replay(mergeReplay({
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
    action: 'start', seats: [{ seat: 'gatekeeper' }, { seat: 'reviewer' }],
  });
});

test('acceptance disposition: a FAIL row is ignored only when every finding of its record is resolved for that record and subject', () => {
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
  const projected = (dispositions: string[], mangleSecond = false, laterPass = true) => {
    const read = replay({
      owners: (results) => { results.push({ path: boardWriter, matched: false, ambiguous: false, owningCapabilityId: null }); },
      parent: (data) => { issueNode(data, 1476).labels.nodes.push({ name: 'tier:medium' }); },
      pulls: (data) => {
        const { pr1499 } = data.repository;
        const head = pr1499.headRefOid;
        pr1499.files = { totalCount: 1, nodes: [{ path: boardWriter }] };
        const claimAt = '2026-11-02T21:01:00Z';
        const claimUrl = `${base}/pull/1499#issuecomment-${Date.parse(claimAt)}`;
        pr1499.comments.nodes.push(comment(renderAcceptanceClaim(receipt(head, 'PASS', 1)), claimAt));
        const failRecord = renderAcceptanceRecord(receipt(head, 'FAIL', 1), claimUrl);
        // A bullet marker outside the record shape makes the finding list unreadable.
        pr1499.comments.nodes.push(comment(mangleSecond ? failRecord.replace('- P2 R1-2', '* P2 R1-2') : failRecord, failAt));
        const passClaimAt = '2026-11-02T22:20:00Z';
        if (laterPass) {
          pr1499.comments.nodes.push(comment(renderAcceptanceClaim(receipt(head, 'PASS', 2)), passClaimAt));
          pr1499.comments.nodes.push(comment(renderAcceptanceRecord(receipt(head, 'PASS', 2), `${base}/pull/1499#issuecomment-${Date.parse(passClaimAt)}`), '2026-11-02T22:30:00Z'));
        }
        dispositions.forEach((body, index) => pr1499.comments.nodes.push(comment(body, `2026-11-02T22:4${index}:00Z`)));
      },
    });
    return read;
  };
  const status = (dispositions: string[], mangleSecond = false) => projected(dispositions, mangleSecond).pull_requests.find(entry => entry.number === 1499)!.acceptance.status;
  const disposition = (findings: string, record = failUrl, subject = replay().pull_requests.find(entry => entry.number === 1499)!.head_sha) =>
    `repo-harness acceptance disposition\nRecord: ${record}\nSubject: ${subject}\nFindings: ${findings}\nDecision: ${base}/issues/2202#issuecomment-1\n`;
  expect(status([])).toBe('not_accepted');
  // The newest record of each seat, any subject: the pre-#3353 seatless records on #1499 belong to no seat, while the two added gatekeeper records update gatekeeper.
  expect(projected([]).pull_requests.find(entry => entry.number === 1499)!.review_records)
    .toEqual({ status: 'observed', reviewer: null, gatekeeper: '2026-11-02T22:30:00Z', head: { gatekeeper: true, reviewer: false } });
  expect(status([disposition('R1-1')])).toBe('not_accepted');
  expect(status([disposition('R1-1'), disposition('R1-2')])).toBe('accepted');
  expect(status([disposition('R1-1, R1-2')])).toBe('accepted');
  expect(status([disposition('R1-1')], true)).toBe('not_accepted');
  expect(status([disposition('R1-1, R1-2')], true)).toBe('not_accepted');
  expect(status([disposition('R1-1, R1-2', `${base}/pull/1499#issuecomment-7`)])).toBe('not_accepted');
  expect(status([disposition('R1-1, R1-2', failUrl, 'd'.repeat(40))])).toBe('not_accepted');
  // review_fail and A15 read the same test: the unresolved FAIL record of 22:00 is 89 min old, and a full disposition clears it.
  const a15 = (board: BoardV1) => [board.pull_requests.find(entry => entry.number === 1499)!.review_fail?.recorded_at ?? null,
    evaluateBoardAttention(board).findings.filter(finding => finding.rule === 'A15').map(finding => finding.message.replace(/\(.*\)$/u, ''))];
  expect(a15(projected([disposition('R1-1')]))).toEqual([failAt, ['#1499 has a FAIL record on 23627c4f5 for 89 min and no new head ']]);
  expect(a15(projected([disposition('R1-1, R1-2')]))).toEqual([null, []]);
  // The relay (#2910) opens on a real `PASS` row only: a disposition clears a failure, it does not supply the review. The rendered records carry `Seat: gatekeeper`.
  const verdict = (board: BoardV1) => board.pull_requests.find(entry => entry.number === 1499)!.gatekeeper_review;
  expect([verdict(projected([])), verdict(projected([disposition('R1-1, R1-2')]))]).toEqual(['fail', 'pass']);
  expect([verdict(projected([], false, false)), verdict(projected([disposition('R1-1, R1-2')], false, false))]).toEqual(['fail', 'none']);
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
  const body = renderAcceptanceRecord(receipt, 'x');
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
  const complexComment = { url: 'u2', created_at: '2026-11-02T22:00:00Z', author_association: 'OWNER', body: renderAcceptanceRecord(complexIdReceipt, 'x2') };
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

test('a plan hold removes a PR from A1 and R4', () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const findings = (holds: number[]) => evaluateBoardAttention(replay({
    now: new Date('2026-11-03T02:00:00Z'),
    owners: (results) => { results.push(...['a', 'b'].map(path => ({ path, matched: false, ambiguous: false, owningCapabilityId: null }))); },
    parent: (data) => {
      const plan = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: holds.map(issue => ({ issue, reason: 'held' })), seat_limits: { worker: 3 } };
      data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n`, '2026-11-02T23:00:00Z'));
      for (const number of [1476, 1479]) issueNode(data, number).labels.nodes.push({ name: 'tier:low' });
    },
    pulls: (data) => {
      for (const [pr, paths] of [[data.repository.pr1491, ['a', 'b']], [data.repository.pr1494, ['a']], [data.repository.pr1499, ['b']]] as const) {
        pr.files = { totalCount: paths.length, nodes: paths.map(path => ({ path, additions: 1, deletions: 0 })) };
        if (pr.number === 1491) continue;
        Object.assign(pr, { baseRefName: 'main', isDraft: false });
        // Recorded FAIL rows of an older head would keep the PR on its review rule; these Low PRs are accepted by tier.
        pr.comments.nodes = [];
        pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(green);
      }
    },
  })).findings.filter(finding => ['A1', 'R4'].includes(finding.rule)).map(finding => [finding.rule, finding.pull_requests]);
  expect(findings([])).toEqual([['R4', [1494]], ['R4', [1499]]]);
  expect(findings([1475, 1479])).toEqual([['R4', [1499]]]);
});

test('rules A12 to A18 fire past their threshold with their message, not at it, and skip a held pull request or an unread input', () => {
  const recorded = replay();
  const now = Date.parse(recorded.observed_at);
  const at = (ms: number) => new Date(now - ms).toISOString();
  const MIN = 60_000;
  const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [], holds: [], seat_limits: { worker: 3 } } as const;
  const plan = { status: 'observed', comment_url: 'https://github.com/plan', created_at: recorded.observed_at, revision: 1, block } as const;
  // The recorded questions of #1475 and #1479 are cleared, so each case starts from no A12 to A18 finding.
  const base: BoardV1 = { ...recorded, plan, execution: { status: 'observed', terminals: [] },
    items: recorded.items.map(entry => ({ ...entry, open_questions: { status: 'observed', questions: [] } })) };
  const item = (patch: Partial<BoardItemV1>, board = base): BoardV1 => ({ ...board, items: board.items.map(entry => entry.number === 1477 ? { ...entry, ...patch } : entry) });
  // #1494 closes #1479; the recorded draft is made ready for review, which A14 and A18 read.
  const pr = (patch: Partial<BoardPullRequestV1>, board = base): BoardV1 => ({ ...board, pull_requests: board.pull_requests.map(entry => entry.number === 1494 ? { ...entry, is_draft: false, ...patch } : entry) });
  const held = (board: BoardV1): BoardV1 => ({ ...board, plan: { ...plan, block: { ...block, holds: [{ issue: 1479, reason: 'held' }] } } });
  const rule = /^A1[2-8]$/u;
  const messages = (board: BoardV1) => evaluateBoardAttention(board).findings.filter(finding => rule.test(finding.rule)).map(finding => `${finding.rule} ${finding.message}`);
  const skipped = (board: BoardV1) => evaluateBoardAttention(board).unevaluated.filter(entry => rule.test(entry.rule)).map(entry => [entry.rule, entry.reason, entry.subject]);
  const sha = base.pull_requests.find(entry => entry.number === 1494)!.head_sha.slice(0, 9);
  const url = 'https://github.com/Ancienttwo/repo-harness/issues/1477#issuecomment-1';
  const terminal = (status_ms: number | null) => ({ address: 't1', name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms, turn: 1, branch: null,
    seat_status: 'observed', seat: 'worker', issue: 1477, pr: null }) as BoardTerminalV1;
  const readiness = (code: string) => ({ ...base.pull_requests.find(entry => entry.number === 1494)!.merge_readiness!, ready: false, blockers: [{ code, attention_owner: 'agent' }] }) as PullRequestReadinessV2;
  expect(messages(base)).toEqual([]);

  const cases: readonly [string, (age: number) => BoardV1, number, string][] = [
    ['A12', age => item({ claim: { status: 'active', url, created_at: at(age), role: 'writer', bundle: null, branch: null } }), A12_NO_PR_MS, `#1477 has a writer claim for 121 min, no PR and no claim status (${url})`],
    ['A13', age => ({ ...base, execution: { status: 'observed', terminals: [terminal(now - age)] } }), A13_IDLE_MS, 'worker t1 is idle for 11 min and #1477 has no PR'],
    ['A14', age => pr({ required_check: { status: 'failure', completed_at: at(age), contexts: [] } }), A14_RED_MS, `#1494 has a failed required check on ${sha} for 31 min`],
    ['A15', age => pr({ review_fail: { url, recorded_at: at(age) } }), A15_FAIL_MS, `#1494 has a FAIL record on ${sha} for 61 min and no new head (${url})`],
    ['A16', age => item({ open_questions: { status: 'observed', questions: [{ url, created_at: at(age) }] } }), A16_QUESTION_MS, `#1477 has a question to the coordinator with no answer for 16 min (${url})`],
    ['A17', age => item({ claim_status: { status_kind: 'observed', url, created_at: at(age), status: 'blocked: waits for #1476', pr: null, head_sha: null } }), A17_BLOCKED_MS, `#1477 claim status is blocked for 16 min (${url})`],
  ];
  for (const [id, board, threshold, message] of cases) {
    expect([id, messages(board(threshold + MIN))]).toEqual([id, [`${id} ${message}`]]);
    expect([id, messages(board(threshold))]).toEqual([id, []]);
  }
  // Each question on one thread is its own finding key; a finding with no comments keeps the key of rule and subjects.
  const second = 'https://github.com/Ancienttwo/repo-harness/issues/1477#issuecomment-2';
  const asked = item({ open_questions: { status: 'observed', questions: [{ url, created_at: at(A16_QUESTION_MS + MIN) }, { url: second, created_at: at(A16_QUESTION_MS + MIN) }] } });
  expect(evaluateBoardAttention(asked).findings.filter(finding => finding.rule === 'A16').map(attentionFindingKey))
    .toEqual([JSON.stringify(['A16', [1477], [], [], [url]]), JSON.stringify(['A16', [1477], [], [], [second]])]);
  const a17 = evaluateBoardAttention(cases[5]![1](A17_BLOCKED_MS + MIN)).findings.find(finding => finding.rule === 'A17')!;
  expect(attentionFindingKey(a17)).toBe(JSON.stringify(['A17', [1477], [], []]));
  expect(messages(pr({ merge_readiness: readiness('not_mergeable') }))).toEqual(['A18 #1494 does not merge into feat/1475-hc-transport; the head owner merges main into the branch']);
  expect(messages(pr({ merge_readiness: readiness('checks_failed') }))).toEqual([]);

  // A held pull request gives no A14, A15 or A18; a held item gives no A17.
  const red = pr({ required_check: { status: 'failure', completed_at: at(A14_RED_MS + MIN), contexts: [] }, review_fail: { url, recorded_at: at(A15_FAIL_MS + MIN) }, merge_readiness: readiness('not_mergeable') });
  expect(messages(red).map(line => line.slice(0, 3))).toEqual(['A14', 'A15', 'A18']);
  expect(messages(held(red))).toEqual([]);
  const blocked = (board: BoardV1) => item({ claim_status: { status_kind: 'observed', url, created_at: at(A17_BLOCKED_MS + MIN), status: 'blocked', pr: null, head_sha: null } }, board);
  expect(messages(blocked({ ...base, plan: { ...plan, block: { ...block, holds: [{ issue: 1477, reason: 'held' }] } } }))).toEqual([]);
  // An absent non-truncated plan has no holds so A17 still fires (and R1 skips as plan_absent); truncated or unavailable plans stay unevaluated.
  expect(messages(blocked({ ...base, plan: { status: 'absent', truncated: false } }))).toEqual([`A17 #1477 claim status is blocked for 16 min (${url})`]);
  expect(evaluateBoardAttention({ ...base, plan: { status: 'absent', truncated: false } }).unevaluated.filter(entry => entry.rule === 'R1')).toEqual([{ rule: 'R1', reason: 'plan_absent', subject: null }]);
  expect(skipped(blocked({ ...base, plan: { status: 'absent', truncated: true } }))).toEqual([['A17', 'plan_absent', '#1477']]);
  expect(skipped(blocked({ ...base, plan: { status: 'unavailable', comment_url: url, reason: 'bad plan' } }))).toEqual([['A17', 'plan_unavailable', '#1477']]);
  const truncated = item({ claim: { status: 'unknown' }, open_questions: { status: 'unknown' } });
  expect([messages(truncated), skipped(truncated)]).toEqual([[], [['A12', 'comments_truncated', '#1477'], ['A16', 'comments_truncated', '#1477']]]);
  expect(skipped({ ...base, execution: { status: 'observed', terminals: [terminal(null)] } })).toEqual([['A13', 'status_time_missing', 't1']]);
  expect(skipped(pr({ merge_readiness: null, merge_readiness_observed_at: null }))).toEqual([['A18', 'readiness_missing', '#1494']]);

  // A bundle claim of #1477 and #1479: #1494 closes #1479, so A12 and A13 stay silent on #1477, and A4 reads the claim status of either issue.
  const idle = { ...base, execution: { status: 'observed', terminals: [terminal(now - A13_IDLE_MS - MIN)] } } as const;
  const bundled = (board: BoardV1) => item({ claim: { status: 'active', url, created_at: at(A12_NO_PR_MS + MIN), role: 'writer', bundle: [1477, 1479], branch: null } }, board);
  const statusOn1479 = (board: BoardV1, created_at: string): BoardV1 => ({ ...board, items: board.items.map(entry => (entry.number === 1479
    ? { ...entry, claim_status: { status_kind: 'observed', url, created_at, status: 'done', pr: 1494, head_sha: null } } : entry)) });
  const a4 = (board: BoardV1) => evaluateBoardAttention(board).findings.filter(finding => finding.rule === 'A4').map(finding => [finding.issues, finding.pull_requests]);
  const headAt = base.pull_requests.find(entry => entry.number === 1494)!.head_committed_at;
  expect(messages(bundled(idle))).toEqual([]);
  expect(a4(statusOn1479(bundled(idle), '2000-01-01T00:00:00Z'))).toEqual([[[1477], [1494]]]);
  expect(a4(statusOn1479(bundled(idle), new Date(Date.parse(headAt) + MIN).toISOString()))).toEqual([]);
});

test('A22 flags a seat with unchanged progress fingerprint (including stage seats with active children) and suppresses when fingerprint advances', () => {
  const recorded = replay();
  const since = Date.parse(recorded.observed_at) - STALLED_WORKING_MS - 60_000;
  const makeSeat = (address: string, seatName: string, extra: Partial<BoardTerminalV1> = {}) =>
    ({ address, name: null, agent: 'pi', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: since, turn: 3, where: 'repo-harness / 1',
      branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null, ...extra }) as BoardTerminalV1;
  const seat = makeSeat('t7', 'worker', { issue: 1477 });
  const screen = (text: string) => seatScreenHash(text);
  const probe = (patch: Json = {}) => ({
    address: 't7', status_ms: since, turn: 3, children: 0, screen_hash: screen('\u280b Working (5m 12s \u00b7 \u2193 2.1k tokens)'),
    child_pids_digest: childPidsDigest([]), transcript_bytes: null, ...patch,
  });
  const board = (probes: Json[], terminals: BoardTerminalV1[] = [seat], observedAt = recorded.observed_at): BoardV1 =>
    ({ ...recorded, observed_at: observedAt, execution: { status: 'observed', terminals }, seat_liveness: { status: 'observed', probes: probes as never } });
  const priorAt = new Date(Date.parse(recorded.observed_at) - STALLED_WORKING_MS - 60_000).toISOString();
  const oneSecondAgo = new Date(Date.parse(recorded.observed_at) - 1_000).toISOString();
  const prevBoard = (probes: Json[], terminals: BoardTerminalV1[] = [seat], observedAt = priorAt): BoardV1 =>
    board(probes, terminals, observedAt);
  const a22 = (current: BoardV1, previous: BoardV1 | null) => {
    const attention = evaluateBoardAttention(current, previous);
    return [attention.findings.filter(finding => finding.rule === 'A22').map(finding => [finding.route, finding.issues, finding.message]),
      attention.unevaluated.filter(entry => entry.rule === 'A22').map(entry => [entry.reason, entry.subject])];
  };
  // Another spinner frame and elapsed time is the same screen; another token count is progress.
  const later = probe({ screen_hash: screen('\u2819 Working (6m 40s \u00b7 \u2193 2.1k tokens)') });
  // Reported-working probes must stay unchanged for > STALLED_WORKING_MS; observations 1s apart do not fire A22.
  expect(a22(board([probe()]), prevBoard([later], [seat], oneSecondAgo))).toEqual([[], []]);
  expect(a22(board([probe()]), prevBoard([later]))).toEqual([[['orchestrator', [1477], 'worker t7 is working for 6 min with no child process and an unchanged screen since the read before; read the pane, it may be a stalled stream']], []]);
  expect(a22(board([probe()]), prevBoard([probe({ screen_hash: screen('\u2819 Working (6m 40s \u00b7 \u2193 2.3k tokens)') })]))).toEqual([[], []]);
  expect(a22(board([probe({ children: 1, child_pids_digest: childPidsDigest([9001]) })]), prevBoard([probe()]))).toEqual([[], []]);
  expect(a22(board([probe()]), prevBoard([probe({ turn: 2 })]))).toEqual([[], []]);
  expect(a22(board([probe()]), null)).toEqual([[], [['previous_read_missing', 't7']]]);
  expect(a22(board([probe({ screen_hash: null })]), prevBoard([probe()]))).toEqual([[], [['screen_unavailable', 't7']]]);

  // Stalled orchestrator with probe.children === 1 and unchanged (screen_hash, child_pids_digest, transcript_bytes) routes to advisor;
  // stalled advisor routes to orchestrator. Advancing transcript_bytes, screen_hash, or child_pids_digest suppresses A22.
  const orch = makeSeat('t3', 'orchestrator');
  const adv = makeSeat('t9', 'advisor');
  const orchProbe = (patch: Json = {}) => probe({ address: 't3', children: 1, child_pids_digest: childPidsDigest([5001]), transcript_bytes: 8192, ...patch });
  const advProbe = (patch: Json = {}) => probe({ address: 't9', children: 1, child_pids_digest: childPidsDigest([6001]), transcript_bytes: 4096, ...patch });
  expect(a22(board([orchProbe()], [orch]), prevBoard([orchProbe()], [orch], oneSecondAgo))).toEqual([[], []]);
  expect(a22(board([advProbe()], [adv]), prevBoard([advProbe()], [adv], oneSecondAgo))).toEqual([[], []]);
  expect(a22(board([orchProbe()], [orch]), prevBoard([orchProbe()], [orch]))).toEqual([[
    ['advisor', [], 'orchestrator t3 is working for 6 min with 1 unchanged child process and an unchanged screen since the read before; read the pane, it may be a stalled stream'],
  ], []]);
  expect(a22(board([advProbe()], [adv]), prevBoard([advProbe()], [adv]))).toEqual([[
    ['orchestrator', [], 'advisor t9 is working for 6 min with 1 unchanged child process and an unchanged screen since the read before; read the pane, it may be a stalled stream'],
  ], []]);
  // Negative: advancing transcript_bytes, child_pids_digest, or screen_hash suppresses A22.
  expect(a22(board([orchProbe({ transcript_bytes: 8500 })], [orch]), prevBoard([orchProbe()], [orch]))).toEqual([[], []]);
  expect(a22(board([orchProbe({ child_pids_digest: childPidsDigest([5002]) })], [orch]), prevBoard([orchProbe()], [orch]))).toEqual([[], []]);
  expect(a22(board([orchProbe({ screen_hash: screen('Progress: 2.3k tokens') })], [orch]), prevBoard([orchProbe()], [orch]))).toEqual([[], []]);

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
      read('t7', 'worker', since, 4242, { issue: '1477' }),
      read('t3', 'orchestrator', since, 4444),
      read('t8', 'worker', Date.parse(recorded.observed_at) - 60_000, 4343, { issue: '1477' }),
    ] }),
    childProcessCounts: () => ({ status: 'observed', counts: new Map([[4343, 2], [4444, 1]]), child_pids: new Map([[4343, [10, 11]], [4444, [5001]]]) }),
    seatRead: (address) => { screens.push(address); return { status: 'observed', text: '\u280b Working (5m 12s)', complete: false, why: 'working' }; } };
  const firstRead = replay({ host, parent: (data) => { data.repository.databaseId = repoId; } });
  expect([firstRead.seat_liveness, screens]).toEqual([{
    status: 'observed',
    probes: [
      { address: 't7', status_ms: since, turn: 3, children: 0, screen_hash: screen('\u2819 Working (9m 1s)'), child_pids_digest: childPidsDigest([]), transcript_bytes: null },
      { address: 't3', status_ms: since, turn: 3, children: 1, screen_hash: screen('\u2819 Working (9m 1s)'), child_pids_digest: childPidsDigest([5001]), transcript_bytes: 11 },
    ],
  }, ['t7', 't3']]);
  // Appending bytes to the orchestrator transcript advances transcript_bytes and suppresses A22 on the next poll (>5m later), while 1s apart emits no A22.
  writeFileSync(transcriptPath, '{"line":1}\n{"line":2}\n');
  const secondRead = replay({ host, parent: (data) => { data.repository.databaseId = repoId; } });
  expect(evaluateBoardAttention({ ...secondRead, observed_at: new Date(REPLAY_NOW.getTime() + 1_000).toISOString() }, firstRead).findings.filter(finding => finding.rule === 'A22'))
    .toEqual([]);
  expect(evaluateBoardAttention({ ...secondRead, observed_at: new Date(REPLAY_NOW.getTime() + STALLED_WORKING_MS + 60_000).toISOString() }, firstRead).findings.filter(finding => finding.rule === 'A22').map(finding => [finding.route, finding.terminals]))
    .toEqual([['orchestrator', ['t7']]]);
});

describe('A22 task seats with unreported status', () => {
  const minute = 60_000;
  const now = REPLAY_NOW.getTime();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * minute).toISOString();
  const branch = 'feat/a22-replay';
  const head = 'a'.repeat(40);
  const oldHead = 'b'.repeat(40);
  const oldClaim = comment(`repo-harness issue claim\nStatus: active\nRole: writer\nBranch: ${branch}\nIssues: #1477, #1479`, at(30));
  const currentClaim = comment(oldClaim.body, at(12));
  const claimStatus = (claim: Json, status: string, pr = 1494, sha = head, minutesAgo = 8) =>
    comment(`repo-harness issue claim status\nClaim: ${claim.url}\nStatus: ${status}\nPR: #${pr} head ${sha.slice(0, 9)}`, at(minutesAgo));
  const reviewRecord = (role: string, sha: string) =>
    comment(`repo-harness acceptance record\nSeat: ${role}\n\n| Round | Role | Subject | Verdict |\n| 1 | ${role} | ${sha} | PASS |`, at(sha === head ? 7 : 8));
  const setup = (labels: { seat: string; pr?: string; issue?: string }, options: {
    historical?: 'same-branch' | 'sibling';
    mergedAssignment?: boolean;
    statuses?: readonly Json[];
    replacement?: boolean;
    records?: readonly Json[];
  } = {}): BoardV1 => {
    const cwd = tmpWorkspace('a22-seat'); roots.push(cwd);
    initGitRepo(cwd);
    expect(run('git', ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], cwd).status).toBe(0);
    const terminal = { address: 't7', name: null, agent: 'pi', state: 'live', status: null, status_kind: null, status_msg: null,
      status_ms: null, turn: 1, cwd, where: 'repo-harness / 1', agent_pid: 4242, labels: { parent: '1474', ...labels } } as const;
    const host: BoardHostPortsV1 = { ...boardHostPorts({ env: { PATH: '/nonexistent' } }),
      seatTerminals: () => ({ status: 'observed', terminals: [terminal, { ...terminal, address: 't8', agent_pid: 4343, labels: { seat: 'orchestrator' } }] }),
      childProcessCounts: () => ({ status: 'observed', counts: new Map() }),
      seatRead: () => ({ status: 'observed', text: 'Waiting for output', complete: true, why: null }),
    };
    return replay({ host, parent: (data) => {
      // Isolate from any live host `/tmp/repo-harness-seats/1186405141/` session files.
      data.repository.databaseId = 900_000_001;
      issueNode(data, 1479).comments.nodes = [oldClaim, ...(options.replacement ? [currentClaim] : []), ...(options.statuses ?? [])];
    }, pulls: (data) => {
      const { pr1491, pr1494 } = data.repository;
      Object.assign(pr1494, { headRefName: branch, headRefOid: head });
      pr1494.commits.nodes[0].commit.oid = head;
      pr1494.comments.nodes = options.records ?? [];
      if (options.mergedAssignment) Object.assign(pr1494, { state: 'MERGED', mergedAt: at(3) });
      if (options.historical !== undefined) {
        Object.assign(pr1491, { body: 'Closes #1477', state: 'MERGED', mergedAt: at(45) });
        if (options.historical === 'same-branch') pr1491.headRefName = branch;
      }
    } });
  };
  const allFindings = (board: BoardV1, minutesAgo = 6) => evaluateBoardAttention(board, { ...board, observed_at: at(minutesAgo) })
    .findings.filter(finding => finding.rule === 'A22');
  const findings = (board: BoardV1, minutesAgo = 6) => allFindings(board, minutesAgo).filter(finding => finding.terminals.includes('t7'));

  test('resolves a branch without letting an older merge hide an open assignment, and monitors orchestrator too', () => {
    const worker = { seat: 'worker' };
    const workerBoard = setup(worker);
    expect(findings(workerBoard)).toHaveLength(1);
    // Unreported orchestrator t8 is also monitored by A22 and routed to advisor (#3796).
    expect(allFindings(workerBoard).filter(finding => finding.terminals.includes('t8'))).toMatchObject([{ rule: 'A22', route: 'advisor', terminals: ['t8'] }]);
    const reused = setup(worker, { historical: 'same-branch' });
    const probe = (address: string) => ({ address, status_ms: null, turn: 1, children: 0, screen_hash: seatScreenHash('Waiting for output'), child_pids_digest: childPidsDigest([]), transcript_bytes: null });
    expect(decodeBoard(reused).seat_liveness).toEqual({ status: 'observed', probes: [probe('t7'), probe('t8')] });
    expect(findings(reused)).toMatchObject([{ pull_requests: [1494], terminals: ['t7'] }]);
    expect(findings(reused, 5)).toHaveLength(0);
    const labeled = { seat: 'worker', issue: '1479' };
    expect(findings(setup(labeled, { mergedAssignment: true }))).toHaveLength(0);
    expect(findings(setup(labeled, { mergedAssignment: true, historical: 'same-branch' }))).toHaveLength(1);
  });

  test('requires a completion status for the assigned PR, head and current writer claim', () => {
    const worker = { seat: 'worker', issue: '1479' };
    const ready = 'ready for review; claim remains active';
    expect(findings(setup(worker, { statuses: [claimStatus(oldClaim, ready)] }))).toHaveLength(0);
    expect(findings(setup(worker, { statuses: [claimStatus(oldClaim, 'done')] }))).toHaveLength(0);
    const cases = [
      ['status older than the replacement claim', { replacement: true, statuses: [claimStatus(oldClaim, ready, 1494, head, 15)] }],
      ['status naming the replaced claim', { replacement: true, statuses: [claimStatus(oldClaim, ready)] }],
      ['earlier head', { statuses: [claimStatus(oldClaim, ready, 1494, oldHead)] }],
      ['blocked', { statuses: [claimStatus(oldClaim, 'blocked; claim remains active')] }],
      ['merged sibling', { historical: 'sibling' }],
      ['sibling status', { statuses: [claimStatus(oldClaim, ready, 1491)] }],
    ] as const;
    for (const [name, options] of cases) expect([name, findings(setup(worker, options)).length]).toEqual([name, 1]);
    expect(findings(setup(worker, { replacement: true, statuses: [claimStatus(currentClaim, ready)] }))).toHaveLength(0);
  });

  test('requires the review seat’s own acceptance record on the current head', () => {
    for (const role of ['gatekeeper', 'reviewer']) {
      const labels = { seat: role, pr: '1494' };
      const otherRole = role === 'gatekeeper' ? 'reviewer' : 'gatekeeper';
      expect(findings(setup(labels, { records: [reviewRecord(role, oldHead), reviewRecord(otherRole, head)] }))).toHaveLength(1);
      expect(findings(setup(labels, { records: [reviewRecord(role, head)] }))).toHaveLength(0);
    }
  });

  test('preserves first unchanged observation across <5m event-driven polls and resets on fingerprint, turn, or status change', async () => {
    const base = setup({ seat: 'worker' });
    const advisorSeat = {
      address: 't9', name: null, agent: 'claude', state: 'live', status: 'idle', status_kind: null, status_msg: null,
      status_ms: null, turn: 1, where: 'repo-harness / 1', branch: null, seat_status: 'observed', seat: 'advisor', issue: null, pr: null,
    } as const;
    const baseWithAdvisor: BoardV1 = {
      ...base,
      execution: base.execution.status === 'observed'
        ? { status: 'observed', terminals: [...base.execution.terminals, advisorSeat] }
        : base.execution,
    };
    const boardAt = (offsetMinutes: number, patch?: {
      readonly screen?: string;
      readonly turn?: number;
      readonly status?: string | null;
    }): BoardV1 => {
      const observedAt = new Date(now + offsetMinutes * minute).toISOString();
      const execution = baseWithAdvisor.execution.status === 'observed'
        ? {
            status: 'observed' as const,
            terminals: baseWithAdvisor.execution.terminals.map(terminal => terminal.address !== 't8'
              ? terminal
              : {
                  ...terminal,
                  turn: patch?.turn ?? terminal.turn,
                  status: patch?.status !== undefined ? patch.status : terminal.status,
                }),
          }
        : baseWithAdvisor.execution;
      const seat_liveness = baseWithAdvisor.seat_liveness.status === 'observed'
        ? {
            status: 'observed' as const,
            probes: baseWithAdvisor.seat_liveness.probes.map(probe => probe.address !== 't8'
              ? probe
              : {
                  ...probe,
                  turn: patch?.turn ?? probe.turn,
                  screen_hash: patch?.screen === undefined ? probe.screen_hash : seatScreenHash(patch.screen),
                }),
          }
        : baseWithAdvisor.seat_liveness;
      return { ...baseWithAdvisor, observed_at: observedAt, execution, seat_liveness };
    };

    const hc = watchHc({ FAKE_TERMINALS: { t8: {}, t9: {} } });
    const logPath = attentionLogPath(900_000_001, 1474, { REPO_HARNESS_HOME: hc.root });
    let clock = now;
    let previous: BoardV1 | null = null;
    let sent: AttentionSentV1 = new Map();
    const runRead = async (board: BoardV1) => {
      clock = Date.parse(board.observed_at);
      sent = await runAttentionWindow({
        parent: 1474,
        deliver: true,
        log_path: logPath,
        previous,
        sent,
        collect: () => board,
        host: hc.host,
        now: () => new Date(clock),
        sleep: async () => {},
      });
      previous = board;
    };

    const b0 = boardAt(0);
    const b3 = boardAt(3);
    const b6 = boardAt(6);
    const b9 = boardAt(9);
    const a22OrchKey = attentionFindingKey(evaluateBoardAttention(b6, b0).findings.find(finding => finding.rule === 'A22' && finding.terminals.includes('t8'))!);

    // 0m and 3m polls (<5m): no A22 yet, but first_observed_ms stays anchored at 0m.
    await runRead(b0);
    await runRead(b3);
    expect(sent.get('advisor t9')?.has(a22OrchKey)).toBeFalsy();

    // 6m poll (only 3m after b3): crosses >5m from b0 -> emits A22 for t8 (routed to advisor t9) and records sent state.
    await runRead(b6);
    expect(sent.get('advisor t9')?.get(a22OrchKey)).toEqual({ count: 1, last_sent_ms: now + 6 * minute });

    // 9m poll (only 3m after b6): A22 stays open and retains renudge state instead of dropping and resetting count.
    await runRead(b9);
    expect(sent.get('advisor t9')?.get(a22OrchKey)).toEqual({ count: 1, last_sent_ms: now + 6 * minute });

    // Changing screen fingerprint resets first_observed_ms to 12m, clears A22, and prevents re-firing at 15m (3m later).
    await runRead(boardAt(12, { screen: 'New progress output' }));
    expect(sent.get('advisor t9')?.has(a22OrchKey)).toBeFalsy();
    await runRead(boardAt(15, { screen: 'New progress output' }));
    expect(sent.get('advisor t9')?.has(a22OrchKey)).toBeFalsy();

    // Pure tracker resets first_observed_ms on turn or status change as well.
    let obs = advanceA22ProbeObservations(new Map(), b0);
    obs = advanceA22ProbeObservations(obs, b3);
    expect(obs.get('t8')?.first_observed_ms).toBe(now);
    const turnReset = advanceA22ProbeObservations(obs, boardAt(6, { turn: 2 }));
    expect(turnReset.get('t8')?.first_observed_ms).toBe(now + 6 * minute);
    const statusReset = advanceA22ProbeObservations(obs, boardAt(6, { status: 'working' }));
    expect(statusReset.get('t8')?.first_observed_ms).toBe(now + 6 * minute);
  });
});

test('A19 fires for a done review seat whose pull request has no record of that seat after the seat status time', () => {
  const recorded = replay();
  const now = Date.parse(recorded.observed_at);
  const MIN = 60_000;
  const done = now - A13_IDLE_MS - MIN;
  const iso = (ms: number) => new Date(ms).toISOString();
  const seat = (patch: Json = {}) => ({ address: 't9', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null, status_msg: null, status_ms: done, turn: 1, branch: null,
    seat_status: 'observed', seat: 'gatekeeper', issue: null, pr: 1494, ...patch }) as BoardTerminalV1;
  const none = { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } } as const;
  const board = (terminal: BoardTerminalV1, review_records: BoardPullRequestV1['review_records'] = none): BoardV1 => ({ ...recorded, execution: { status: 'observed', terminals: [terminal] },
    pull_requests: recorded.pull_requests.map(entry => (entry.number === 1494 ? { ...entry, review_records } : entry)) });
  const a19 = (value: BoardV1) => {
    const attention = evaluateBoardAttention(value);
    return [attention.findings.filter(finding => finding.rule === 'A19').map(finding => [finding.message, finding.pull_requests, finding.terminals]),
      attention.unevaluated.filter(entry => entry.rule === 'A19').map(entry => [entry.reason, entry.subject])];
  };
  const fired = [['review seat t9 is done for 11 min and #1494 has no record from it; read the pane and publish', [1494], ['t9']]];
  expect(a19(board(seat()))).toEqual([fired, []]);
  // A record of the seat after its status time stops the finding; an older one, or a newer one of the other seat, does not.
  expect(a19(board(seat(), { ...none, gatekeeper: iso(done + MIN) }))).toEqual([[], []]);
  expect(a19(board(seat(), { ...none, gatekeeper: iso(done - MIN) }))).toEqual([fired, []]);
  expect(a19(board(seat(), { ...none, reviewer: iso(done + MIN) }))).toEqual([fired, []]);
  expect(a19(board(seat({ seat: 'reviewer', agent: 'claude-code' }), { ...none, reviewer: iso(done + MIN) }))).toEqual([[], []]);
  // A Pi gatekeeper and a Pi reviewer are the same harness: each publication order leaves the other seat's finding open.
  const pi = (seatId: string) => seat({ seat: seatId, agent: 'pi' });
  expect(a19(board(pi('reviewer'), { ...none, gatekeeper: iso(done + MIN) }))[0]).toEqual([[expect.stringContaining('no record from it'), [1494], ['t9']]]);
  expect(a19(board(pi('gatekeeper'), { ...none, reviewer: iso(done + MIN) }))[0]).toEqual([[expect.stringContaining('no record from it'), [1494], ['t9']]]);
  expect(a19(board(pi('reviewer'), { ...none, gatekeeper: iso(done - MIN), reviewer: iso(done + MIN) }))).toEqual([[], []]);
  // A working seat, or a seat at the threshold, does not fire.
  expect(a19(board(seat({ status: 'working' })))).toEqual([[], []]);
  expect(a19(board(seat({ status_ms: now - A13_IDLE_MS })))).toEqual([[], []]);
  // An unread input is listed as unevaluated and never fires.
  expect(a19(board(seat({ pr: null })))).toEqual([[], [['pr_label_missing', 't9']]]);
  expect(a19(board(seat({ pr: 9999 })))).toEqual([[], [['pr_off_board', 't9']]]);
  expect(a19(board(seat({ status_ms: null })))).toEqual([[], [['status_time_missing', 't9']]]);
  expect(a19(board(seat(), { status: 'unknown', reason: 'comments_truncated' }))).toEqual([[], [['comments_truncated', '#1494']]]);

  const seat_quota_resets_at = new Map([['gatekeeper', iso(now)]]);
  const a23 = (value: BoardV1) => evaluateBoardAttention(value, null, { seat_quota_resets_at }).findings.filter(finding => finding.rule === 'A23');
  expect(a23(board(seat()))).toMatchObject([{ rule: 'A23', priority: 'P1', route: 'orchestrator', terminals: ['t9'], comments: [iso(now)] }]);
  expect(a23(board(seat(), { ...none, gatekeeper: iso(done + MIN) }))).toEqual([]);

  // A3 also fires (P0) when a review seat stays in error/blocked past A3_STUCK_MS, and clears after a newer review record.
  const a3 = (value: BoardV1) => evaluateBoardAttention(value).findings.filter(finding => finding.rule === 'A3');
  expect(a3(board(seat({ status: 'error' })))).toMatchObject([{
    rule: 'A3', priority: 'P0', route: 'orchestrator', pull_requests: [1494], terminals: ['t9'],
    message: 'gatekeeper t9 is error for 11 min',
  }]);
  expect(a3(board(seat({ status: 'error' }), { ...none, gatekeeper: iso(done + MIN) }))).toEqual([]);
});

test('A20 fires for a required check that is pending or missing past the threshold after the head commit', () => {
  const recorded = replay();
  const MIN = 60_000;
  const at = (age: number) => new Date(Date.parse(recorded.observed_at) - age).toISOString();
  const contexts = [{ name: 'Required / CI', status: 'pending' }, { name: 'lint', status: 'success' }, { name: 'build', status: 'missing' }] as const;
  const board = (patch: Partial<BoardPullRequestV1>, held = false): BoardV1 => ({ ...recorded,
    plan: held ? { status: 'observed', comment_url: 'https://github.com/plan', created_at: recorded.observed_at, revision: 1,
      block: { protocol: 3, kind: 'repo-harness.plan', merge_order: [], holds: [{ issue: 1479, reason: 'held' }], seat_limits: { worker: 3 } } } : recorded.plan,
    pull_requests: recorded.pull_requests.map(entry => (entry.number === 1494 ? { ...entry, is_draft: false, ...patch } : entry)) });
  const a20 = (value: BoardV1) => {
    const attention = evaluateBoardAttention(value);
    return [attention.findings.filter(finding => finding.rule === 'A20').map(finding => [finding.message, finding.pull_requests, finding.priority, finding.route]),
      attention.unevaluated.filter(entry => entry.rule === 'A20').map(entry => [entry.reason, entry.subject])];
  };
  for (const status of ['pending', 'missing'] as const) {
    const check = { status, contexts } as const;
    const fired = [[`#1494 required check is ${status} for 61 min after its head commit: Required / CI, build`, [1494], 'P2', 'orchestrator']];
    expect(a20(board({ required_check: check, head_committed_at: at(A20_STUCK_MS + MIN) }))).toEqual([fired, []]);
    expect(a20(board({ required_check: check, head_committed_at: at(A20_STUCK_MS) }))).toEqual([[], []]);
    // A draft and a held pull request do not fire.
    expect(a20(board({ required_check: check, head_committed_at: at(A20_STUCK_MS + MIN), is_draft: true }))).toEqual([[], []]);
    expect(a20(board({ required_check: check, head_committed_at: at(A20_STUCK_MS + MIN) }, true))).toEqual([[], []]);
  }
  expect(a20(board({ required_check: { status: 'success', completed_at: at(MIN), contexts }, head_committed_at: at(A20_STUCK_MS + MIN) }))).toEqual([[], []]);
  expect(a20(board({ required_check: { status: 'unavailable', reason: 'protection_unreadable' }, head_committed_at: at(A20_STUCK_MS + MIN) })))
    .toEqual([[], [['protection_unreadable', '#1494']]]);
});

test('A21 fires for a live seat that no Herdr.app pane shows: the host read maps the where label, and a bound seat does not fire', () => {
  const labels = { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.parent': '1474' };
  const hc = watchHc({ FAKE_LS: ['t1', 't2'].map(address => ({ address, state: 'live' })), FAKE_TERMINALS: {
    t1: { labels: { ...labels, 'repo-harness.issue': '1476', 'herdr.space': 'sp1', where: 'repo-harness / #1474' } },
    t2: { labels: { ...labels, 'repo-harness.issue': '1477' } },
  } });
  const read = boardHostPorts(hc.options).seatTerminals('1186405141');
  expect(read.status === 'observed' && read.terminals.map(terminal => [terminal.address, terminal.where])).toEqual([['t1', 'repo-harness / #1474'], ['t2', null]]);
  const attention = evaluateBoardAttention(replay({ host: boardHostPorts(hc.options) }));
  expect(attention.findings.filter(finding => finding.rule === 'A21').map(finding => [finding.message, finding.issues, finding.terminals, finding.priority, finding.route]))
    .toEqual([[`worker t2 of #1477 has no Herdr.app pane: give it one with herdr-app do terminal.keep '{"terminal":"t2"}'`, [1477], ['t2'], 'P1', 'orchestrator']]);
});

test('R2 counts every shared file, the changelog fragments included', () => {
  const r2 = (first: string[], second: string[]) => evaluateBoardAttention(replay({
    owners: (results) => { results.push(...[...first, ...second].map(path => ({ path, matched: false, ambiguous: false, owningCapabilityId: null }))); },
    pulls: (data) => {
      for (const [pr, paths] of [[data.repository.pr1494, first], [data.repository.pr1499, second]] as const) pr.files = { totalCount: paths.length, nodes: paths.map(path => ({ path })) };
    },
  })).findings.filter(finding => finding.rule === 'R2').map(finding => finding.message);
  // Each PR writes its own fragment path, so one shared fragment path means two PRs for one issue.
  expect(r2(['docs/changelog.d/2660.changed.md'], ['docs/changelog.d/2660.changed.md']))
    .toEqual(['#1494 and #1499 both change docs/changelog.d/2660.changed.md with no dependency edge']);
  expect(r2(['docs/changelog.d/2660.changed.md', 'src/a.ts'], ['docs/changelog.d/2660.changed.md', 'src/a.ts']))
    .toEqual(['#1494 and #1499 both change docs/changelog.d/2660.changed.md, src/a.ts with no dependency edge']);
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
  // The fake hc log records each notice, as the transport that the Supervisor binds would receive it.
  const send: AttentionHostPortsV1['send'] = (terminal, text) => {
    try { hcSend(terminal, text, options); return { status: 'sent' }; } catch (error) {
      if (!(error instanceof HerdrCoreError)) throw error;
      return { status: 'failed', reason: `hc_${error.reason}`, detail: error.message };
    }
  };
  return { root, options, host: attentionHostPorts(options, send), calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) };
}

test('watch window: idle sends at once, blocked waits, working sends at window end, and the advisor cap reads all repository logs', async () => {
  const board = replay();
  const seat = (address: string, seatName: string, status: string | null) =>
    ({ address, name: null, agent: null, state: 'live', status, status_kind: null, status_msg: null, status_ms: null, turn: 1, branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null }) as BoardTerminalV1;
  const terminals = [seat('t1', 'worker', 'working'), seat('t3', 'orchestrator', 'idle'), seat('t6', 'orchestrator', 'blocked'),
    seat('t7', 'orchestrator', 'blocked'), seat('t8', 'orchestrator', 'working'), seat('t9', 'advisor', 'done'), seat('t10', 'orchestrator', 'blocked'),
    seat('t11', 'orchestrator', 'blocked'), seat('t12', 'orchestrator', 'blocked')];
  const watched = { ...board, execution: { status: 'observed', terminals } } as BoardV1;
  const hc = watchHc({
    // `get` at the window end: t6 is still blocked, t10 became idle, t11 is finished (its program exited), and t12 finishes at its third get: the wait's address check, the post-wait check, then the window end.
    FAKE_TERMINALS: { t3: {}, t6: { status: { state: 'blocked' } }, t7: {}, t8: {}, t9: {}, t10: { status: { state: 'idle' } },
      t11: { state: 'finished', status: { state: 'blocked' } }, t12: { status: { state: 'blocked' } } },
    FAKE_FINISH_AT: { t12: 3 },
    // The live hc 0.1.18 wait lines. A live terminal that stopped working ends the wait with reason `status` (t7 idle, t6 and t10 blocked);
    // a program exit ends it with reason `exit` and an exit code (t11).
    FAKE_WAITS: { t6: { ended: true, reason: 'status', status: 'blocked', exit_code: null, signal: null, children: [] },
      t7: { ended: true, reason: 'status', status: 'idle', exit_code: null, signal: null, children: [] },
      t10: { ended: true, reason: 'status', status: 'blocked', exit_code: null, signal: null, children: [] },
      t11: { ended: true, reason: 'exit', status: null, exit_code: 0, signal: null, children: [] },
      t12: { ended: true, reason: 'status', status: 'blocked', exit_code: null, signal: null, children: [] } },
  });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  expect(logPath).toBe(join(hc.root, 'board/attention-1186405141-1474.jsonl'));
  // Seven advisor wakes across two parents in the last 24 hours, one 25 hours ago.
  const start = REPLAY_NOW.getTime();
  mkdirSync(join(hc.root, 'board'));
  const otherLogPath = attentionLogPath(1186405141, 1475, { REPO_HARNESS_HOME: hc.root });
  const history = [...Array.from({ length: 7 }, (_, at) => start - (at % 4 + 1) * 3_600_000), start - 25 * 3_600_000].map((time, at) => ({
    at: new Date(time).toISOString(), window: String(time), parent: at < 4 ? 1474 : 1475,
    kind: 'send', route: 'advisor', terminal: 't9', rules: ['R2'], outcome: 'sent', detail: null,
  }));
  writeFileSync(logPath, history.slice(0, 4).map(record => JSON.stringify(record)).join('\n') + '\n');
  writeFileSync(otherLogPath, history.slice(4).map(record => JSON.stringify(record)).join('\n') + '\n');
  writeFileSync(attentionLogPath(11864051410, 1474, { REPO_HARNESS_HOME: hc.root }), history.map(record => JSON.stringify(record)).join('\n') + '\n');
  let clock = start;
  const slept: number[] = [];
  const window = () => runAttentionWindow({ parent: 1474, deliver: true, log_path: logPath, collect: () => watched, host: hc.host,
    now: () => new Date(clock), sleep: async (ms) => { slept.push(ms); clock += ms; } });

  await window();
  expect(slept).toEqual([WINDOW_WITH_WORKERS_MS]);
  // One line per seat terminal: all findings of its route in this window.
  // Each entry carries the priority of its finding: the three A16 findings are P1, so they come first; A7 is P2.
  const questions = 'P1 A16: #1475 has a question to the coordinator with no answer for 286 min (https://github.com/Ancienttwo/repo-harness/issues/1475#issuecomment-6585298933); '
    + 'P1 A16: #1479 has a question to the coordinator with no answer for 282 min (https://github.com/Ancienttwo/repo-harness/issues/1479#issuecomment-6585387749); '
    + 'P1 A16: #1479 has a question to the coordinator with no answer for 273 min (https://github.com/Ancienttwo/repo-harness/issues/1479#issuecomment-6585624819); ';
  const orchestrator = `[rh-attention] #1474 ${questions}P2 A7: the daily full run is failure (https://github.com/Ancienttwo/repo-harness/actions/runs/41358255043) and no CI repair issue is open`;
  expect(hc.calls().filter(args => args[0] !== 'get')).toEqual([
    ['send', '--json', '--', 't3', orchestrator],
    ['send', '--json', '--', 't9', expect.stringMatching(/^\[rh-attention\] #1474 P2 R2: #1494 and #1499 both change .+ with no dependency edge$/u)],
    ['wait', '--json', '--timeout', '900', '--', 't6'],
    ['wait', '--json', '--timeout', '900', '--', 't7'],
    ['send', '--json', '--', 't7', orchestrator],
    ['wait', '--json', '--timeout', '900', '--', 't10'],
    ['wait', '--json', '--timeout', '900', '--', 't11'],
    ['wait', '--json', '--timeout', '900', '--', 't12'],
    ['send', '--json', '--', 't10', orchestrator],
    ['send', '--json', '--', 't8', orchestrator],
  ]);
  const records = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(4).map(line => JSON.parse(line));
  expect(records().filter(record => record.kind === 'send').map(record => [record.terminal, record.outcome, record.at])).toEqual([
    ['t3', 'sent', REPLAY_NOW.toISOString()], ['t9', 'sent', REPLAY_NOW.toISOString()], ['t7', 'sent', REPLAY_NOW.toISOString()],
    ['t11', 'terminal_ended', REPLAY_NOW.toISOString()],
    ['t6', 'skipped_blocked', new Date(start + WINDOW_WITH_WORKERS_MS).toISOString()], ['t10', 'sent', new Date(start + WINDOW_WITH_WORKERS_MS).toISOString()],
    ['t12', 'terminal_ended', new Date(start + WINDOW_WITH_WORKERS_MS).toISOString()],
    ['t8', 'sent', new Date(start + WINDOW_WITH_WORKERS_MS).toISOString()],
  ]);
  expect(records().filter(record => record.kind === 'finding').map(record => record.rule)).toEqual(['A7', 'A16', 'A16', 'A16', 'R2']);

  await runAttentionWindow({ parent: 1475, deliver: true, log_path: otherLogPath, collect: () => ({ ...watched, parent: { ...watched.parent, number: 1475 } }), host: hc.host,
    now: () => new Date(clock), sleep: async () => {} });
  const otherRecords = readFileSync(otherLogPath, 'utf8').split('\n').filter(Boolean).slice(4).map(line => JSON.parse(line));
  expect(otherRecords.filter(record => record.kind === 'skip').map(record => [record.route, record.reason])).toEqual([['advisor', 'advisor_daily_cap']]);
  expect(otherRecords.filter(record => record.kind === 'send' && record.route === 'orchestrator' && record.outcome === 'sent')).toHaveLength(4);
  expect(hc.calls().filter(args => args[0] === 'send' && args.at(-2) === 't9')).toHaveLength(1);

  // The next window: the advisor has eight wakes in 24 hours, and no worker runs, so the window is 60 minutes.
  terminals[0] = { ...terminals[0]!, state: 'finished' };
  await window();
  expect(slept.at(-1)).toBe(WINDOW_WITHOUT_WORKERS_MS);
  expect(records().filter(record => record.kind === 'skip').map(record => [record.route, record.reason])).toEqual([['advisor', 'advisor_daily_cap']]);
  // Without observed seat terminals, the skip names the board's execution reason.
  expect(planAttentionDeliveries({ ...board, execution: { status: 'unavailable', reason: 'no_seat_terminals' } }, evaluateBoardAttention(watched), 0).skipped)
    .toEqual([{ route: 'orchestrator', reason: 'no_seat_terminals' }, { route: 'advisor', reason: 'no_seat_terminals' }]);
});

test('watch window sends a finding once to each seat terminal until its subject changes, and again when a send failed or it came back', async () => {
  const board = replay();
  const seat = (address: string, seatName: string) =>
    ({ address, name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null, turn: 1, branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null }) as BoardTerminalV1;
  const watched = { ...board, execution: { status: 'observed', terminals: [seat('t3', 'orchestrator'), seat('t4', 'orchestrator'), seat('t9', 'advisor')] } } as BoardV1;
  const hc = watchHc({ FAKE_TERMINALS: { t3: {}, t4: {}, t9: {} } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  let failT4 = true;
  const host: AttentionHostPortsV1 = { ...hc.host, send: (terminal, text, route) =>
    failT4 && terminal === 't4' ? { status: 'failed', reason: 'send_failed', detail: 'blocked' } : hc.host.send(terminal, text, route) };
  let sent: AttentionSentV1 = new Map();
  const window = async (collected: BoardV1) => {
    sent = await runAttentionWindow({ parent: 1474, deliver: true, log_path: logPath, sent, collect: () => collected, host, now: () => REPLAY_NOW, sleep: async () => {} });
    const sends = hc.calls().filter(args => args[0] === 'send').map(args => args.at(-2));
    writeFileSync(join(hc.root, 'hc.log'), '');
    const logged = records().filter(record => record.kind === 'send').slice(logIndex);
    logIndex += logged.length;
    expect(logged.filter(record => record.outcome === 'sent').map(record => record.terminal)).toEqual(sends);
    return logged.map(record => [record.terminal, record.outcome, record.rules]);
  };
  const records = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const findings = () => records().filter(record => record.kind === 'finding');
  let logIndex = 0;

  // Window 1: the send to t4 fails, so only t3 and t9 hold their findings.
  const orchestratorRules = ['A7', 'A16', 'A16', 'A16'];
  expect(await window(watched)).toEqual([['t3', 'sent', orchestratorRules], ['t4', 'send_failed', orchestratorRules], ['t9', 'sent', ['R2']]]);
  failT4 = false;
  expect(await window(watched)).toEqual([['t4', 'sent', orchestratorRules]]);
  // Window 3: no new finding, so no send and no skip; the log still holds each finding of each window.
  expect(await window(watched)).toEqual([]);
  expect(findings().map(record => record.rule)).toEqual(Array(3).fill([...orchestratorRules, 'R2']).flat());
  expect(records().filter(record => record.kind === 'skip')).toEqual([]);
  // An open finding that the advisor holds uses no advisor wake and makes no cap skip.
  expect(planAttentionDeliveries(watched, evaluateBoardAttention(watched), 8, sent).skipped).toEqual([]);
  // A finding with a new subject is new; the finding that stays is not in its message.
  const attention = evaluateBoardAttention(watched);
  const moved = { ...attention, findings: attention.findings.map(finding => finding.rule === 'R2' ? { ...finding, pull_requests: [...finding.pull_requests, 1500] } : finding) };
  expect(planAttentionDeliveries(watched, moved, 0, sent).deliveries.map(delivery => [delivery.terminal, delivery.rules])).toEqual([['t9', ['R2']]]);
  // A7 is gone in window 4 and back in window 5: it is new again.
  expect(await window({ ...watched, daily_run: { ...watched.daily_run, conclusion: 'success' } } as BoardV1)).toEqual([]);
  expect(await window(watched)).toEqual([['t3', 'sent', ['A7']], ['t4', 'sent', ['A7']]]);
  // A slot that keeps no open key leaves the map: t1 holds one key of an earlier window, and no finding is open for it now.
  sent = new Map([...sent, ['orchestrator t1', new Map([[JSON.stringify(['A99', [], [], []]), { count: 1, last_sent_ms: REPLAY_NOW.getTime() }]])]]);
  expect(await window(watched)).toEqual([]);
  expect(sent.has('orchestrator t1')).toBe(false);
  expect([...sent.values()].every(keys => keys.size > 0)).toBe(true);
});

test('watch window: persistent P0/P1 findings re-remind up to MAX_SENDS_PER_FINDING, escalate once on renudge_cap without oscillating, and exempt P0/P1 R* from ADVISOR_WAKES_PER_DAY', async () => {
  const base = replay({ hcVersion: '0.1.15' });
  const start = REPLAY_NOW.getTime();
  const seat = (address: string, seatName: string, status: string | null, extra: Partial<BoardTerminalV1> = {}): BoardTerminalV1 =>
    ({ address, name: null, agent: null, state: 'live', status, status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null, ...extra }) as BoardTerminalV1;
  const workerBlocked = seat('t1', 'worker', 'blocked', { agent: 'codex', status_ms: start - 11 * 60_000, issue: 1476 });
  const orch = seat('t3', 'orchestrator', 'idle');
  const advisor = seat('t9', 'advisor', 'idle');
  const watched: BoardV1 = { ...base, execution: { status: 'observed', terminals: [workerBlocked, orch, advisor] } };
  const hc = watchHc({ FAKE_TERMINALS: { t3: {}, t9: {} } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  let clock = start;
  let sent: AttentionSentV1 = new Map();
  let logCursor = 0;
  const step = async () => {
    sent = await runAttentionWindow({
      parent: 1474, deliver: true, log_path: logPath, sent, collect: () => watched, host: hc.host,
      now: () => new Date(clock), sleep: async (ms) => { clock += ms; },
    });
    const all = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const added = all.slice(logCursor);
    logCursor = all.length;
    return {
      sends: added.filter(record => record.kind === 'send').map(record => [record.route, record.terminal, record.outcome, record.rules]),
      skips: added.filter(record => record.kind === 'skip').map(record => ({ route: record.route, reason: record.reason })),
    };
  };

  // t = 0: initial send includes P0 (A3), P1 (A16), P2 (A7), P3 (A8) on orchestrator, and P2 (R2) on advisor.
  const first = await step();
  expect(first.sends).toEqual([
    ['orchestrator', 't3', 'sent', ['A3', 'A7', 'A8', 'A16', 'A16', 'A16']],
    ['advisor', 't9', 'sent', ['R2']],
  ]);
  expect(first.skips).toEqual([]);
  expect(clock).toBe(start + WINDOW_WITH_WORKERS_MS);

  // t = 15m: inside RENUDGE_INTERVAL_MS, nothing sends and no renudge_cap skip emits.
  expect(await step()).toEqual({ sends: [], skips: [] });

  // t = 30m: 2nd send carries only P0 (A3) and P1 (A16) on orchestrator; P2 (A7, R2) and P3 (A8) never re-remind.
  const second = await step();
  expect(second.sends).toEqual([['orchestrator', 't3', 'sent', ['A3', 'A16', 'A16', 'A16']]]);
  expect(second.skips).toEqual([]);

  // t = 45m: inside cooldown.
  expect(await step()).toEqual({ sends: [], skips: [] });

  // t = 60m: 3rd send (MAX_SENDS_PER_FINDING).
  const third = await step();
  expect(third.sends).toEqual([['orchestrator', 't3', 'sent', ['A3', 'A16', 'A16', 'A16']]]);
  expect(third.skips).toEqual([]);

  // t = 75m: capped at count 3, but cooldown has not elapsed -> no escalation or renudge_cap yet.
  expect(await step()).toEqual({ sends: [], skips: [] });

  // t = 90m: 4th due window escalates once to advisor with `[rh-attention] P1 renudge-cap-escalated`.
  const fourth = await step();
  expect(fourth.sends).toEqual([['advisor', 't9', 'sent', ['renudge-cap-escalated']]]);
  expect(fourth.skips).toEqual([]);
  const advisorSends = hc.calls().filter(args => args[0] === 'send' && args.at(-2) === 't9');
  expect(advisorSends).toHaveLength(2);
  expect(advisorSends[1]!.at(-1)).toMatch(/^\[rh-attention\] P1 renudge-cap-escalated #1474 \(orchestrator hit 3 sends\): P0 A3: /u);

  // t = 105m and t = 120m: already escalated -> never re-escalates or oscillates back to orchestrator; logs renudge_cap.
  const fifth = await step();
  expect(fifth.sends).toEqual([]);
  expect(fifth.skips).toEqual([{ route: 'orchestrator', reason: 'renudge_cap' }]);
  const sixth = await step();
  expect(sixth.sends).toEqual([]);
  expect(sixth.skips).toEqual([{ route: 'orchestrator', reason: 'renudge_cap' }]);
  expect(hc.calls().filter(args => args[0] === 'send' && args.at(-2) === 't9')).toHaveLength(2);

  // Advisor P1 (R3/R5) re-reminds on advisor and bypasses ADVISOR_WAKES_PER_DAY; P2 R2 stays subject to ADVISOR_WAKES_PER_DAY.
  const advisorP1Board = replay({ parent: data => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' }); } });
  const advisorOnly: BoardV1 = { ...advisorP1Board, execution: { status: 'observed', terminals: [advisor] } };
  const advisorWithOrch: BoardV1 = { ...advisorP1Board, execution: { status: 'observed', terminals: [orch, advisor] } };
  const fullAdvisorAtt = evaluateBoardAttention(advisorOnly);
  const advisorAtt = { ...fullAdvisorAtt, findings: fullAdvisorAtt.findings.filter(finding => finding.route === 'advisor') };
  const r3 = advisorAtt.findings.find(finding => finding.rule === 'R3')!;
  const r2 = advisorAtt.findings.find(finding => finding.rule === 'R2')!;
  const advSent: AttentionSentV1 = new Map([['advisor t9', new Map([
    [attentionFindingKey(r3), { count: 1, last_sent_ms: start }],
    [attentionFindingKey(r2), { count: 1, last_sent_ms: start }],
  ])]]);
  // Before cooldown: no R3 delivery, no skip.
  expect(planAttentionDeliveries(advisorOnly, advisorAtt, 0, advSent, start + RENUDGE_INTERVAL_MS - 1)).toMatchObject({ deliveries: [], skipped: [] });
  // After cooldown even at daily cap (8): P1 R3 bypasses ADVISOR_WAKES_PER_DAY (R2 does not re-remind).
  const advDue = planAttentionDeliveries(advisorOnly, advisorAtt, ADVISOR_WAKES_PER_DAY, advSent, start + RENUDGE_INTERVAL_MS);
  expect(advDue.deliveries.map(delivery => [delivery.route, delivery.terminal, delivery.rules])).toEqual([['advisor', 't9', ['R3']]]);
  expect(advDue.skipped).toEqual([]);
  // At advisor daily cap (8) when P1 R5 is fresh and P2 R2 is fresh: R5 delivers while R2 logs advisor_daily_cap.
  const r3Capped = new Map([['advisor t9', new Map([
    [attentionFindingKey(r3), { count: MAX_SENDS_PER_FINDING, last_sent_ms: start }],
    [attentionFindingKey(r2), { count: 1, last_sent_ms: start }],
  ])]]);
  const withAlsoFreshP1 = { ...advisorAtt, findings: [...advisorAtt.findings, { ...r3, rule: 'R5' as const }] };
  expect(planAttentionDeliveries(advisorOnly, withAlsoFreshP1, ADVISOR_WAKES_PER_DAY, r3Capped, start + RENUDGE_INTERVAL_MS))
    .toMatchObject({ deliveries: [{ route: 'advisor', terminal: 't9', rules: ['R5'] }], skipped: [] });
  const r3CappedFreshR2 = new Map([['advisor t9', new Map([
    [attentionFindingKey(r3), { count: MAX_SENDS_PER_FINDING, last_sent_ms: start }],
  ])]]);
  expect(planAttentionDeliveries(advisorOnly, advisorAtt, ADVISOR_WAKES_PER_DAY, r3CappedFreshR2, start + RENUDGE_INTERVAL_MS))
    .toMatchObject({ deliveries: [], skipped: [{ route: 'advisor', reason: 'advisor_daily_cap' }] });
  // At renudge cap on advisor: with live orchestrator, escalates once to orchestrator; without live orchestrator (or after escalation), logs renudge_cap.
  const advEsc = planAttentionDeliveries(advisorWithOrch, advisorAtt, 0, r3Capped, start + RENUDGE_INTERVAL_MS);
  expect(advEsc.deliveries).toMatchObject([{ route: 'orchestrator', terminal: 't3', rules: ['renudge-cap-escalated'] }]);
  expect(advEsc.deliveries[0]!.text).toContain('[rh-attention] P1 renudge-cap-escalated #1474 (advisor hit 3 sends):');
  const r3AlreadyEsc = new Map([
    ...r3Capped,
    ['orchestrator t3', new Map([[attentionEscalationKey(attentionFindingKey(r3)), { count: 1, last_sent_ms: start + RENUDGE_INTERVAL_MS }]])],
  ]);
  expect(planAttentionDeliveries(advisorWithOrch, advisorAtt, 0, r3AlreadyEsc, start + 2 * RENUDGE_INTERVAL_MS))
    .toMatchObject({ deliveries: [], skipped: [{ route: 'advisor', reason: 'renudge_cap' }] });
  expect(planAttentionDeliveries(advisorOnly, advisorAtt, 0, r3Capped, start + RENUDGE_INTERVAL_MS))
    .toMatchObject({ deliveries: [], skipped: [{ route: 'advisor', reason: 'renudge_cap' }] });

  // No live terminal on orchestrator preserves no_seat_terminal when fresh or due for P0/P1 re-reminder, not when capped or inside cooldown.
  const noOrch: BoardV1 = { ...watched, execution: { status: 'observed', terminals: [workerBlocked, advisor] } };
  const a3Only = { ...evaluateBoardAttention(watched), findings: evaluateBoardAttention(watched).findings.filter(finding => finding.rule === 'A3') };
  const a3Key = attentionFindingKey(a3Only.findings[0]!);
  const a3Count1 = new Map([['orchestrator t3', new Map([[a3Key, { count: 1, last_sent_ms: start }]])]]);
  const a3Count3 = new Map([['orchestrator t3', new Map([[a3Key, { count: MAX_SENDS_PER_FINDING, last_sent_ms: start }]])]]);
  expect(planAttentionDeliveries(noOrch, a3Only, 0, a3Count1, start + RENUDGE_INTERVAL_MS - 1).skipped).toEqual([]);
  expect(planAttentionDeliveries(noOrch, a3Only, 0, a3Count1, start + RENUDGE_INTERVAL_MS).skipped).toEqual([{ route: 'orchestrator', reason: 'no_seat_terminal' }]);
  expect(planAttentionDeliveries(noOrch, a3Only, 0, a3Count3, start + RENUDGE_INTERVAL_MS).skipped).toEqual([]);
  // Unavailable execution never emits renudge_cap.
  const unavail: BoardV1 = { ...watched, execution: { status: 'unavailable', reason: 'no_seat_terminals' } };
  expect(planAttentionDeliveries(unavail, a3Only, 0, a3Count3, start + RENUDGE_INTERVAL_MS).skipped).toEqual([]);
});

test('auto-pilot enables renudge for A11/A14/A18/A20 and exempts R8/R9 and P1 advisor alerts from ADVISOR_WAKES_PER_DAY', () => {
  const base = replay();
  const start = REPLAY_NOW.getTime();
  const seat = (address: string, seatName: string): BoardTerminalV1 =>
    ({ address, name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null });
  const offBoard: BoardV1 = { ...base, execution: { status: 'observed', terminals: [seat('t3', 'orchestrator'), seat('t9', 'advisor')] } };
  const autoBoard: BoardV1 = { ...offBoard, autopilot: { low_tier_skip: true } };
  const mkFinding = (rule: BoardRuleId, route: 'orchestrator' | 'advisor', pr: number) => ({
    rule, priority: BOARD_RULE_PRIORITY[rule], route, issues: [], pull_requests: [pr], terminals: [], comments: [], message: `${rule} on #${pr}`,
  });
  const apFindings = (['A11', 'A14', 'A18', 'A20'] as const).map((rule, index) => mkFinding(rule, 'orchestrator', 1491 + index));
  const orchAttention = { protocol: 2 as const, kind: 'repo-harness.board-attention' as const, parent: 1474, observed_at: base.observed_at, findings: apFindings, unevaluated: [] };
  const sentOnce: AttentionSentV1 = new Map([['orchestrator t3', new Map(apFindings.map(finding => [attentionFindingKey(finding), { count: 1, last_sent_ms: start }]))]]);
  const sentCapped: AttentionSentV1 = new Map([['orchestrator t3', new Map(apFindings.map(finding => [attentionFindingKey(finding), { count: MAX_SENDS_PER_FINDING, last_sent_ms: start }]))]]);
  // With auto-pilot off, P2 rules A11/A14/A18/A20 do not renudge or escalate.
  expect(planAttentionDeliveries(offBoard, orchAttention, 0, sentOnce, start + RENUDGE_INTERVAL_MS)).toMatchObject({ deliveries: [], skipped: [] });
  expect(planAttentionDeliveries(offBoard, orchAttention, 0, sentCapped, start + RENUDGE_INTERVAL_MS)).toMatchObject({ deliveries: [], skipped: [] });
  // With auto-pilot on, A11/A14/A18/A20 renudge after cooldown and escalate once to advisor on renudge_cap (even at ADVISOR_WAKES_PER_DAY).
  expect(planAttentionDeliveries(autoBoard, orchAttention, 0, sentOnce, start + RENUDGE_INTERVAL_MS).deliveries)
    .toMatchObject([{ route: 'orchestrator', terminal: 't3', rules: ['A11', 'A14', 'A18', 'A20'] }]);
  expect(planAttentionDeliveries(autoBoard, orchAttention, ADVISOR_WAKES_PER_DAY, sentCapped, start + RENUDGE_INTERVAL_MS).deliveries)
    .toMatchObject([{ route: 'advisor', terminal: 't9', rules: ['renudge-cap-escalated'] }]);

  // Auto-pilot exempts R8 and R9 (plus P1 advisor findings) from ADVISOR_WAKES_PER_DAY; with auto-pilot off, R8/R9 stay capped.
  const r8r9 = [mkFinding('R8', 'advisor', 1491), mkFinding('R9', 'advisor', 1494)];
  const r2 = mkFinding('R2', 'advisor', 1499);
  const advAttention = { protocol: 2 as const, kind: 'repo-harness.board-attention' as const, parent: 1474, observed_at: base.observed_at, findings: [...r8r9, r2], unevaluated: [] };
  expect(planAttentionDeliveries(offBoard, advAttention, ADVISOR_WAKES_PER_DAY, new Map(), start))
    .toMatchObject({ deliveries: [], skipped: [{ route: 'advisor', reason: 'advisor_daily_cap' }] });
  expect(planAttentionDeliveries(autoBoard, advAttention, ADVISOR_WAKES_PER_DAY, new Map(), start))
    .toMatchObject({ deliveries: [{ route: 'advisor', terminal: 't9', rules: ['R8', 'R9'] }], skipped: [{ route: 'advisor', reason: 'advisor_daily_cap' }] });
});

test.each(['read succeeds', 'reader throws', 'provider unavailable'] as const)('watch window wakes once at the observed quota reset (%s)', async firstRead => {
  const failAtFirstReset = firstRead !== 'read succeeds';
  const base = replay();
  const start = Date.parse(base.observed_at);
  const firstResetAt = start + 20_000;
  const resetAt = failAtFirstReset ? firstResetAt + WINDOW_WITH_WORKERS_MS + 20_000 : firstResetAt;
  const reset = new Date(resetAt).toISOString();
  const workerItem = { ...base.items[0]!, state: 'open' as const, pull_requests: [] };
  const reviewPr = { ...base.pull_requests.find(pr => pr.number === 1494)!, review_records: {
    status: 'observed' as const, gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false },
  } };
  const seat = (address: string, id: string, status: string, issue: number | null, pr: number | null = null): BoardTerminalV1 => ({
    address, name: null, agent: null, state: 'live', status, status_kind: null, status_msg: null, status_ms: start - A13_IDLE_MS - 60_000,
    turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: id, issue, pr,
  });
  const hc = watchHc({ FAKE_TERMINALS: { t3: { status: { state: 'idle' } } } });
  const log_path = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  const terminals = [seat('t1', 'worker-opus', 'blocked', workerItem.number), seat('t2', 'worker', 'idle', workerItem.number),
    seat('t3', 'orchestrator', 'idle', null), seat('t4', 'reviewer', 'done', null, reviewPr.number), seat('t5', 'worker-neon', 'blocked', workerItem.number)];
  const seats = { ...DEFAULT_SEATS_CONFIG, worker: DEFAULT_SEATS_CONFIG['worker-opus'] };
  const capture = decodeClaudeQuotaCapture({ observed_at: new Date(start - 31 * 60_000).toISOString(), rate_limits: {
    five_hour: { used_percentage: 100, resets_at: firstResetAt / 1000 },
    ...(failAtFirstReset ? { seven_day: { used_percentage: 100, resets_at: resetAt / 1000 } } : {}),
  } });
  let clock = start;
  const input = {
    parent: 1474, deliver: true, log_path, host: hc.host,
    now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; },
    collect: (): BoardV1 => ({ ...base, observed_at: new Date(clock).toISOString(), items: [workerItem], pull_requests: [reviewPr],
      execution: { status: 'observed', terminals } }),
    observe_quota: attentionQuotaWatcher({ readSeats: () => ({ seats, overrides: {} }), readQuota: () => {
      if (clock === firstResetAt && firstRead === 'reader throws') throw new Error('quota read failed');
      const claude = clock === firstResetAt && firstRead === 'provider unavailable'
        ? unknownQuotaReading('claude', 'capture unreadable') : capture;
      return buildQuotaReport([claude, unknownQuotaReading('agy_gemini', 'unavailable')], clock);
    } }),
  };
  const findings = (rule: string) => readFileSync(log_path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.kind === 'finding' && entry.rule === rule);
  let sent = await runAttentionWindow(input);
  expect(clock).toBe(firstResetAt);
  expect(findings('A3')).toMatchObject([{ message: expect.stringContaining('worker t5') }]);
  for (const rule of ['A13', 'A19', 'A23']) expect(findings(rule)).toEqual([]);
  if (failAtFirstReset) {
    sent = await runAttentionWindow({ ...input, sent });
    expect(clock).toBe(firstResetAt + WINDOW_WITH_WORKERS_MS);
    expect(findings('A23')).toEqual([]);
    sent = await runAttentionWindow({ ...input, sent });
    expect(clock).toBe(resetAt);
    expect(findings('A23')).toEqual([]);
  }
  sent = await runAttentionWindow({ ...input, sent });
  expect(findings('A23')).toMatchObject(['t1', 't2', 't4'].map(terminal => ({
    at: reset, route: 'orchestrator', message: expect.stringContaining(`${terminal} is `),
  })));
  expect([...sent.get('orchestrator t3')!.keys()].filter(key => key.includes('A23'))).toHaveLength(3);
  // An earlier wall-clock reading cannot schedule a reset that this watcher already handled.
  clock = start;
  sent = await runAttentionWindow({ ...input, sent });
  expect(clock).toBe(start + WINDOW_WITH_WORKERS_MS);
  await runAttentionWindow({ ...input, sent });
  expect(findings('A23')).toHaveLength(3);
});

test('watch window: failed/blocked/ended re-reminders and collect failures keep counts intact, and disappearing findings reset to count 1', async () => {
  const base = replay();
  const start = REPLAY_NOW.getTime();
  const seat = (address: string, seatName: string, status: string | null, extra: Partial<BoardTerminalV1> = {}): BoardTerminalV1 =>
    ({ address, name: null, agent: null, state: 'live', status, status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null, ...extra }) as BoardTerminalV1;
  const blockedWorker = seat('t1', 'worker', 'blocked', { agent: 'codex', status_ms: start - 11 * 60_000, issue: 1476 });
  const idleWorker = seat('t1', 'worker', 'idle', { agent: 'codex', status_ms: start, issue: 1476 });
  const makeBoard = (worker: BoardTerminalV1, orchStatus: string | null = 'idle'): BoardV1 =>
    ({ ...base, execution: { status: 'observed', terminals: [worker, seat('t3', 'orchestrator', orchStatus), seat('t9', 'advisor', 'idle')] } });

  const hc = watchHc({
    FAKE_TERMINALS: { t3: { status: { state: 'blocked' } }, t9: {} },
    FAKE_WAITS: { t3: { ended: true, reason: 'status', status: 'blocked', exit_code: null, signal: null, children: [] } },
  });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  let failSend = false;
  const host = {
    ...hc.host,
    send: (terminal: string, text: string, route: 'orchestrator' | 'advisor') =>
      failSend && terminal === 't3' ? { status: 'failed' as const, reason: 'send_failed', detail: 'transient error' } : hc.host.send(terminal, text, route),
  };

  let clock = start;
  let sent: AttentionSentV1 = new Map();
  const runWin = (collect: () => BoardV1, winHost = host) =>
    runAttentionWindow({ parent: 1474, deliver: true, log_path: logPath, sent, collect, host: winHost, now: () => new Date(clock), sleep: async (ms) => { clock += ms; } });

  const a3Key = attentionFindingKey(evaluateBoardAttention(makeBoard(blockedWorker)).findings.find(finding => finding.rule === 'A3')!);
  const a7Key = attentionFindingKey(evaluateBoardAttention(makeBoard(blockedWorker)).findings.find(finding => finding.rule === 'A7')!);
  const logRecords = () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

  // 1. Initial send at t = 0 succeeds -> count 1.
  sent = await runWin(() => makeBoard(blockedWorker));
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: start });

  // 2. At t = 30m, host.send fails during re-reminder -> count stays 1 and retries in the very next window (t = 45m).
  clock = start + RENUDGE_INTERVAL_MS;
  failSend = true;
  sent = await runWin(() => makeBoard(blockedWorker));
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: start });
  expect(logRecords().filter(record => record.kind === 'send' && record.terminal === 't3').at(-1)?.outcome).toBe('send_failed');

  // 3. At t = 45m, blocked terminal skips with skipped_blocked -> count still stays 1.
  sent = await runWin(() => makeBoard(blockedWorker, 'blocked'));
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: start });
  expect(logRecords().filter(record => record.kind === 'send' && record.terminal === 't3').at(-1)?.outcome).toBe('skipped_blocked');

  // 4. At t = 60m, terminal_ended during wait -> count still stays 1.
  const endedHc = watchHc({
    FAKE_TERMINALS: { t3: { state: 'finished', status: { state: 'blocked' } }, t9: {} },
    FAKE_WAITS: { t3: { ended: true, reason: 'exit', status: null, exit_code: 0, signal: null, children: [] } },
  });
  sent = await runWin(() => makeBoard(blockedWorker, 'blocked'), endedHc.host);
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: start });
  expect(logRecords().filter(record => record.kind === 'send' && record.terminal === 't3').at(-1)?.outcome).toBe('terminal_ended');

  // 5. Collect failure (HTTP 503) returns prior unchanged -> counts frozen at 1.
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    sent = await runWin(() => readGhJson({ repo_root: hc.root, gh_runner: () => ({ status: 1, stdout: '', stderr: 'gh: HTTP 503' }) }, ['api', 'graphql']) as BoardV1);
  } finally { stderr.mockRestore(); }
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: start });
  expect(logRecords().at(-1)?.kind).toBe('error');

  // 6. Retry succeeds -> count advances to 2 with updated last_sent_ms.
  failSend = false;
  const retryAt = clock;
  sent = await runWin(() => makeBoard(blockedWorker));
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 2, last_sent_ms: retryAt });

  // 7. Disappearing finding (A3 gone while A7 stays) clears A3 key while keeping A7; reappearing A3 sends immediately and restarts at count 1.
  sent = await runWin(() => makeBoard(idleWorker));
  expect(sent.get('orchestrator t3')?.has(a3Key)).toBe(false);
  expect(sent.get('orchestrator t3')?.get(a7Key)).toEqual({ count: 1, last_sent_ms: start });

  const reappearAt = clock;
  sent = await runWin(() => makeBoard(blockedWorker));
  expect(sent.get('orchestrator t3')?.get(a3Key)).toEqual({ count: 1, last_sent_ms: reappearAt });
});

test('watch window backs off 1m -> 5m -> 15m on recoverable collect/source errors, emits one P1 notice on attempt 3, resets on recovery, and keeps GhOutputLimitError fatal', async () => {
  const hc = watchHc({
    FAKE_LS: [{ address: 't3', state: 'live' }],
    FAKE_TERMINALS: { t3: { labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'orchestrator' } } },
  });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const delays: number[] = [];
  let reads = 0;
  const longMessage = `gh: ${'x'.repeat(350)} (HTTP 504)`;
  const baseBoard = replay();
  const previousWithOrch: BoardV1 = {
    ...baseBoard,
    execution: {
      status: 'observed',
      terminals: [{ address: 't3', name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null }],
    },
  };
  const input = {
    parent: 1474, deliver: true, log_path: logPath, host: hc.host, previous: previousWithOrch, sent: new AttentionWindowSlots(), now: () => REPLAY_NOW,
    sleep: async (ms: number) => { delays.push(ms); },
    collect: () => {
      if (reads++ === 0) readGhJson({ repo_root: hc.root, gh_runner: () => ({ status: 1, stdout: '', stderr: longMessage }) }, ['api', 'graphql']);
      return previousWithOrch;
    },
  };
  const allLog = () => readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  try {
    // Attempt 1 (504): backs off 1m, no P1 notice yet.
    await runAttentionWindow(input);
    expect(stderr).toHaveBeenCalledTimes(1);
    const expectedMessage = `gh api graphql failed: ${longMessage}`.slice(0, 300);
    expect(JSON.parse(String(stderr.mock.calls[0]?.[0])).message).toBe(expectedMessage);
    expect(delays[0]).toBe(WATCHER_COLLECT_BACKOFF_MS[0]);
    expect(allLog().filter(record => record.kind === 'error')).toHaveLength(1);
    expect(allLog().filter(record => record.kind === 'finding' && record.rule === 'watcher-collect-error')).toEqual([]);

    // Recovery resets consecutive failure backoff to 0.
    await runAttentionWindow(input);
    expect(reads).toBe(2);

    // Consecutive non-5xx BoardCollectError + BoardSourceError streak: backs off 1m -> 5m -> 15m -> 15m and emits ONE P1 notice on attempt 3.
    const fail403 = () => readGhJson({ repo_root: hc.root, gh_runner: () => ({ status: 1, stdout: '', stderr: 'gh: HTTP 403' }) }, ['api', 'graphql']) as BoardV1;
    const failEnoent = () => readGhJson({ repo_root: hc.root, gh_runner: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync /nonexistent/gh ENOENT'), { code: 'ENOENT' }) }) }, ['api', 'graphql']) as BoardV1;
    const failSource = (): BoardV1 => { throw new BoardSourceError('missing pullRequest field'); };

    const streakStart = delays.length;
    await runAttentionWindow({ ...input, collect: fail403 });
    await runAttentionWindow({ ...input, collect: failEnoent });
    await runAttentionWindow({ ...input, collect: failSource });
    await runAttentionWindow({ ...input, collect: fail403 });
    expect(delays.slice(streakStart)).toEqual([
      WATCHER_COLLECT_BACKOFF_MS[0],
      WATCHER_COLLECT_BACKOFF_MS[1],
      WATCHER_COLLECT_BACKOFF_MS[2],
      WATCHER_COLLECT_BACKOFF_MS[2],
    ]);
    const alertFindings = allLog().filter(record => record.kind === 'finding' && record.rule === 'watcher-collect-error');
    expect(alertFindings).toHaveLength(1);
    expect(alertFindings[0]!.message).toContain('[rh-attention] P1 watcher-collect-error #1474: 3 consecutive board read failures');
    const alertSends = hc.calls().filter(args => args[0] === 'send' && args.at(-2) === 't3' && args.at(-1)!.includes('watcher-collect-error'));
    expect(alertSends).toHaveLength(1);
    expect(alertSends[0]!.at(-1)).toMatch(/^\[rh-attention\] P1 watcher-collect-error #1474:/u);

    // Recovery resets backoff back to 1m on a later failure.
    await runAttentionWindow({ ...input, collect: () => previousWithOrch });
    const afterRecoveryStart = delays.length;
    await runAttentionWindow({ ...input, collect: fail403 });
    expect(delays.slice(afterRecoveryStart)).toEqual([WATCHER_COLLECT_BACKOFF_MS[0]]);

    // Slow recoverable collect (>1m duration) still backs off the full 1m/5m delay measured from post-failure handling time.
    await runAttentionWindow({ ...input, collect: () => previousWithOrch });
    let slowClock = REPLAY_NOW.getTime();
    const slowDelays: number[] = [];
    const slowFail = (): BoardV1 => {
      slowClock += 90_000;
      throw new BoardSourceError('slow timeout');
    };
    await runAttentionWindow({
      ...input,
      collect: slowFail,
      now: () => new Date(slowClock),
      sleep: async (ms: number) => { slowDelays.push(ms); slowClock += ms; },
    });
    await runAttentionWindow({
      ...input,
      collect: slowFail,
      now: () => new Date(slowClock),
      sleep: async (ms: number) => { slowDelays.push(ms); slowClock += ms; },
    });
    expect(slowDelays).toEqual([WATCHER_COLLECT_BACKOFF_MS[0], WATCHER_COLLECT_BACKOFF_MS[1]]);

    // GhOutputLimitError (ENOBUFS) stays fatal and rethrows without backing off.
    const enobufs = () => readGhJson({ repo_root: hc.root, gh_runner: () => ({ status: null, stdout: '', error: Object.assign(new Error('ENOBUFS'), { code: 'ENOBUFS' }) }) }, ['api', 'graphql']) as BoardV1;
    const beforeFatal = delays.length;
    await expect(runAttentionWindow({ ...input, collect: enobufs })).rejects.toBeInstanceOf(GhOutputLimitError);
    expect(delays).toHaveLength(beforeFatal);
  } finally { stderr.mockRestore(); }
});

test('collect-error alert resolves live stage seats before previous board, falls back to live advisor on closed/blocked orchestrator, and retries until one send succeeds without spamming', async () => {
  const root = tmpWorkspace('collect-alert-live');
  roots.push(root);
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const baseBoard = replay();
  const makeBoardSeat = (address: string, seat: string): BoardTerminalV1 => ({
    address, name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null,
    status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat, issue: null, pr: null,
  });
  const makeLiveSeat = (address: string, seat: string): BoardSeatTerminalReadV1 => ({
    address, name: null, agent: 'claude', state: 'live', status: 'idle', status_kind: null, status_msg: null,
    status_ms: null, turn: 1, cwd: null, where: 'repo-harness / #1474', agent_pid: 1000,
    labels: { seat },
  });
  const failSource = (): BoardV1 => { throw new BoardSourceError('duplicate tier label'); };
  const makeMockHost = (
    sendImpl: (terminal: string, text: string) => ReturnType<AttentionHostPortsV1['send']>,
    seatTerminalsImpl: BoardHostPortsV1['seatTerminals'],
  ): AttentionHostPortsV1 => ({
    ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: sendImpl,
    state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'idle' }),
    seatTerminals: seatTerminalsImpl,
  });

  try {
    // 1. Stale previous has orchestrator t1; live seats closed t1 and kept advisor t9 -> alerts live t9, never closed t1.
    const sent1: string[] = [];
    const log1 = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: join(root, 'case1') });
    const slots1 = new AttentionWindowSlots();
    const prevBoth: BoardV1 = { ...baseBoard, execution: { status: 'observed', terminals: [makeBoardSeat('t1', 'orchestrator'), makeBoardSeat('t9', 'advisor')] } };
    const host1 = makeMockHost(
      (terminal) => { sent1.push(terminal); return { status: 'sent' }; },
      () => ({ status: 'observed', terminals: [makeLiveSeat('t9', 'advisor')] }),
    );
    for (let i = 0; i < 4; i++) {
      await runAttentionWindow({ parent: 1474, deliver: true, log_path: log1, sent: slots1, previous: prevBoth, host: host1, collect: failSource, now: () => REPLAY_NOW, sleep: async () => {} });
    }
    expect(sent1).toEqual(['t9']);

    // 2. Stale previous has t1 (orchestrator) or only t9 (advisor), while live seats have restarted orchestrator t2 -> sends to live t2, not stale t1/t9.
    const sent2: string[] = [];
    const log2 = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: join(root, 'case2') });
    const slots2 = new AttentionWindowSlots();
    const prevAdvisorOnly: BoardV1 = { ...baseBoard, execution: { status: 'observed', terminals: [makeBoardSeat('t9', 'advisor')] } };
    const host2 = makeMockHost(
      (terminal) => { sent2.push(terminal); return { status: 'sent' }; },
      () => ({ status: 'observed', terminals: [makeLiveSeat('t2', 'orchestrator'), makeLiveSeat('t9', 'advisor')] }),
    );
    for (let i = 0; i < 4; i++) {
      await runAttentionWindow({ parent: 1474, deliver: true, log_path: log2, sent: slots2, previous: prevAdvisorOnly, host: host2, collect: failSource, now: () => REPLAY_NOW, sleep: async () => {} });
    }
    expect(sent2).toEqual(['t2']);

    // 3. Live orchestrator t1 refuses send (blocked) while live advisor t9 accepts -> tries t1 then falls back to t9 and stops spamming.
    const attempts3: string[] = [];
    const log3 = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: join(root, 'case3') });
    const slots3 = new AttentionWindowSlots();
    const host3 = makeMockHost(
      (terminal) => {
        attempts3.push(terminal);
        return terminal === 't1'
          ? { status: 'failed', reason: 'hc_blocked', detail: 'blocked' }
          : { status: 'sent' };
      },
      () => ({ status: 'observed', terminals: [makeLiveSeat('t1', 'orchestrator'), makeLiveSeat('t9', 'advisor')] }),
    );
    for (let i = 0; i < 4; i++) {
      await runAttentionWindow({ parent: 1474, deliver: true, log_path: log3, sent: slots3, previous: prevBoth, host: host3, collect: failSource, now: () => REPLAY_NOW, sleep: async () => {} });
    }
    expect(attempts3).toEqual(['t1', 't9']);
    const log3Records = readFileSync(log3, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(log3Records.filter(r => r.kind === 'finding' && r.rule === 'watcher-collect-error')).toMatchObject([{ route: 'advisor' }]);

    // 4. Attempt 3 has no live target, attempt 4 send fails on t2, attempt 5 succeeds on t2 -> retries until one send succeeds, attempt 6 stays silent, recovery re-arms.
    const attempts4: string[] = [];
    const log4 = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: join(root, 'case4') });
    const slots4 = new AttentionWindowSlots();
    let liveSeats4: BoardSeatTerminalReadV1[] = [];
    let allowSend4 = false;
    const host4 = makeMockHost(
      (terminal, text) => {
        if (text.includes('watcher-collect-error')) attempts4.push(terminal);
        return allowSend4 ? { status: 'sent' } : { status: 'failed', reason: 'hc_blocked', detail: 'busy' };
      },
      () => ({ status: 'observed', terminals: liveSeats4 }),
    );
    const run4 = (collect: () => BoardV1) => runAttentionWindow({
      parent: 1474, deliver: true, log_path: log4, sent: slots4, previous: prevBoth, host: host4, collect, now: () => REPLAY_NOW, sleep: async () => {},
    });
    await run4(failSource); // 1
    await run4(failSource); // 2
    await run4(failSource); // 3: liveSeats4 empty -> does not send to stale t1, stays unnotified
    expect(attempts4).toEqual([]);
    liveSeats4 = [makeLiveSeat('t2', 'orchestrator')];
    await run4(failSource); // 4: tries live t2 -> fails, stays unnotified
    expect(attempts4).toEqual(['t2']);
    allowSend4 = true;
    await run4(failSource); // 5: tries live t2 -> succeeds, marks notified
    expect(attempts4).toEqual(['t2', 't2']);
    await run4(failSource); // 6: already notified -> no duplicate send
    expect(attempts4).toEqual(['t2', 't2']);
    await run4(() => prevBoth); // recovery resets failure + notified state
    await run4(failSource); // 1
    await run4(failSource); // 2
    await run4(failSource); // 3: fresh outage sends once to live t2
    expect(attempts4).toEqual(['t2', 't2', 't2']);

    // 5. When live lookup is unavailable, falls back to previous board stage seats.
    const attempts5: string[] = [];
    const log5 = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: join(root, 'case5') });
    const slots5 = new AttentionWindowSlots();
    const host5 = makeMockHost(
      (terminal) => { attempts5.push(terminal); return { status: 'sent' }; },
      () => ({ status: 'unavailable', reason: 'hc_unavailable' }),
    );
    for (let i = 0; i < 3; i++) {
      await runAttentionWindow({ parent: 1474, deliver: true, log_path: log5, sent: slots5, previous: prevBoth, host: host5, collect: failSource, now: () => REPLAY_NOW, sleep: async () => {} });
    }
    expect(attempts5).toEqual(['t1']);
  } finally { stderr.mockRestore(); }
});

test('sleepUntilHcEventOrDeadline returns wake reason and seat events skip deferred window_end and blocked deadline flushes until deadline expires', async () => {
  const subscribed: HcLabels[] = [];
  let closedCount = 0;
  let emit!: (item: HcStreamItem) => void;
  const subscribeEvents = (labels: HcLabels, onItem: (item: HcStreamItem) => void): HcEventStream => {
    subscribed.push(labels);
    emit = onItem;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    return {
      close: () => { closedCount += 1; resolveDone(); },
      done,
    };
  };

  // 1. Seat status transition wakes immediately with 'event' and closes the stream.
  const startedAt = Date.now();
  const wait = sleepUntilHcEventOrDeadline({
    repositoryId: 1186405141,
    end: startedAt + 60_000,
    now: () => new Date(),
    subscribeEvents,
  });
  expect(subscribed).toEqual([{ 'repo-harness.repository': '1186405141' }]);
  emit({
    type: 'snapshot',
    seq: 10,
    terminals: [
      { address: 't1', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker' }, status: { state: 'working' }, turn: 1, pid: 100, foreground: null, reason: null },
      { address: 't99', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.service': 'attention' }, status: null, turn: 0, pid: 200, foreground: null, reason: null },
    ],
  });
  // Service terminal and foreground noise must not wake; seat status transition must wake immediately.
  emit({ type: 'event', seq: 11, terminal: 't99', event: 'status', data: { status: 'done' } });
  emit({ type: 'event', seq: 12, terminal: 't1', event: 'foreground', data: null });
  emit({ type: 'event', seq: 13, terminal: 't1', event: 'status', data: { status: 'done' } });
  expect(await wait).toBe('event');
  expect(Date.now() - startedAt).toBeLessThan(5_000);
  expect(closedCount).toBe(1);

  // 2. When hcEvents throws HerdrCoreError, falls back cleanly to the polling deadline and returns 'deadline'.
  const fallbackStart = Date.now();
  expect(await sleepUntilHcEventOrDeadline({
    repositoryId: 1186405141,
    end: fallbackStart + 25,
    now: () => new Date(),
    subscribeEvents: () => { throw new HerdrCoreError('hc', 'missing'); },
  })).toBe('deadline');
  expect(Date.now() - fallbackStart).toBeGreaterThanOrEqual(15);

  // 3. Aborting signal resolves with 'aborted'.
  const abort = new AbortController();
  const abortWait = sleepUntilHcEventOrDeadline({
    repositoryId: 1186405141,
    end: Date.now() + 60_000,
    now: () => new Date(),
    subscribeEvents,
    signal: abort.signal,
  });
  abort.abort();
  expect(await abortWait).toBe('aborted');

  // An async check tick wakes the live event wait and closes its subscription.
  const closedBeforeCheck = closedCount;
  expect(await sleepUntilHcEventOrDeadline({
    repositoryId: 1186405141,
    end: Date.now() + 60_000,
    now: () => new Date(),
    reviewIntervalMs: 1,
    tick: async () => 'check' as const,
    subscribeEvents,
  })).toBe('check');
  expect(closedCount).toBe(closedBeforeCheck + 1);

  // A seat event can arrive during a receipt POST. Keep its result attached to this window through shutdown.
  const shutdown = new AbortController();
  const order: string[] = [];
  const draining = sleepUntilHcEventOrDeadline({
    repositoryId: 1186405141, end: Date.now() + 60_000, now: () => new Date(),
    reviewIntervalMs: 1, subscribeEvents, signal: shutdown.signal,
    tick: async () => {
      emit({ type: 'missed', seq: 14, terminals: [] });
      shutdown.abort();
      await Bun.sleep(1);
      order.push('published');
    },
  });
  order.push(await draining);
  expect(order).toEqual(['published', 'aborted']);

  // A tick that rejects after the wake keeps the settled reason, and the window still waits for it. Abort wins during the drain.
  // A tick that rejects before any wake fails the window.
  const tickFailure = new Error('receipt publication failed');
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown): void => { unhandled.push(error); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const rejectTickAfter = async (wake: 'event' | 'deadline' | 'abort' | 'event then abort' | 'none') => {
      const stop = new AbortController();
      let started!: () => void;
      const ticking = new Promise<void>(resolve => { started = resolve; });
      let fail!: (error: Error) => void;
      const publication = new Promise<void>((_, reject) => { fail = reject; });
      const closedBefore = closedCount;
      let closed!: () => void;
      const woken = new Promise<void>(resolve => { closed = resolve; });
      const steps: string[] = [];
      const outcome = sleepUntilHcEventOrDeadline({
        // A fixed clock lets the tick start even when a loaded host delays its timer past the deadline.
        repositoryId: 1186405141, end: REPLAY_NOW.getTime() + (wake === 'deadline' ? 100 : 60_000), now: () => REPLAY_NOW,
        reviewIntervalMs: 1, signal: stop.signal,
        subscribeEvents: (labels, onItem) => {
          const stream = subscribeEvents(labels, onItem);
          return { close: () => { stream.close(); closed(); }, done: stream.done };
        },
        tick: async () => { started(); await publication; },
      }).then(reason => { steps.push(reason); }, error => { steps.push(error === tickFailure ? 'failed' : String(error)); });
      await ticking;
      if (wake.startsWith('event')) emit({ type: 'missed', seq: 15, terminals: [] });
      if (wake.endsWith('abort')) stop.abort();
      if (wake !== 'none') await woken;
      await Bun.sleep(0);
      steps.push('tick rejects');
      fail(tickFailure);
      await outcome;
      expect(closedCount).toBe(closedBefore + 1);
      return steps;
    };
    expect({
      event: await rejectTickAfter('event'),
      deadline: await rejectTickAfter('deadline'),
      abort: await rejectTickAfter('abort'),
      eventThenAbort: await rejectTickAfter('event then abort'),
      none: await rejectTickAfter('none'),
    }).toEqual({
      event: ['tick rejects', 'event'],
      deadline: ['tick rejects', 'deadline'],
      abort: ['tick rejects', 'aborted'],
      eventThenAbort: ['tick rejects', 'aborted'],
      none: ['tick rejects', 'failed'],
    });
    await Bun.sleep(0);
    expect(unhandled).toEqual([]);
  } finally { process.off('unhandledRejection', onUnhandled); }

  // 4. An unrelated worker status event wakes runAttentionWindow early WITHOUT flushing a queued window_end advisor delivery
  // or running the deadline check on a blocked orchestrator; the deadline path flushes only when the deadline expires.
  const baseBoard = replay();
  const seat = (address: string, seatName: string, status: string | null): BoardTerminalV1 => ({
    address, name: null, agent: null, state: 'live', status, status_kind: null, status_msg: null,
    status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: seatName, issue: null, pr: null,
  });
  const watched: BoardV1 = {
    ...baseBoard,
    execution: {
      status: 'observed',
      terminals: [seat('t1', 'worker', 'working'), seat('t6', 'orchestrator', 'blocked'), seat('t9', 'advisor', 'working')],
    },
  };
  const sentDeliveries: string[] = [];
  let stateChecks = 0;
  const mockHost: AttentionHostPortsV1 = {
    ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal) => { sentDeliveries.push(terminal); return { status: 'sent' }; },
    state: () => { stateChecks += 1; return { status: 'observed', ended: false, state: 'blocked' }; },
    wait: () => ({ status: 'observed', ended: false, reason: 'status', state: 'blocked' }),
  };
  const root = tmpWorkspace('event-wake-no-flush');
  roots.push(root);
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: root });

  let eventEmit!: (item: HcStreamItem) => void;
  let onEventSubscribed!: () => void;
  const eventSubscribed = new Promise<void>(resolve => { onEventSubscribed = resolve; });
  const subscribeWindowEvents = (labels: HcLabels, onItem: (item: HcStreamItem) => void): HcEventStream => {
    subscribed.push(labels);
    eventEmit = onItem;
    onEventSubscribed();
    let resolveDone!: () => void;
    return {
      close: () => { closedCount += 1; resolveDone(); },
      done: new Promise<void>(resolve => { resolveDone = resolve; }),
    };
  };
  const eventRun = runAttentionWindow({
    parent: 1474,
    repository_id: 1186405141,
    deliver: true,
    log_path: logPath,
    collect: () => watched,
    host: mockHost,
    now: () => new Date(),
    subscribe_events: subscribeWindowEvents,
  });
  await eventSubscribed;
  eventEmit({
    type: 'snapshot',
    seq: 20,
    terminals: [
      { address: 't1', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker' }, status: { state: 'working' }, turn: 1, pid: 100, foreground: null, reason: null },
    ],
  });
  eventEmit({ type: 'event', seq: 21, terminal: 't1', event: 'status', data: { status: 'done' } });
  const sentAfterEvent = await eventRun;
  expect(sentDeliveries).toEqual([]);
  expect(stateChecks).toBe(0);
  expect(sentAfterEvent.size).toBe(0);

  // When the deadline actually expires, the blocked check and deferred window_end delivery execute.
  let clock = REPLAY_NOW.getTime();
  const sentAfterDeadline = await runAttentionWindow({
    parent: 1474,
    repository_id: 1186405141,
    deliver: true,
    log_path: logPath,
    sent: sentAfterEvent,
    collect: () => watched,
    host: mockHost,
    now: () => new Date(clock),
    sleep: async (ms) => { clock += ms; },
  });
  expect(stateChecks).toBe(1);
  expect(sentDeliveries).toEqual(['t9']);
  expect(sentAfterDeadline.has('advisor t9')).toBe(true);
});

test.each(['first tick', 'after 304'] as const)('attention watcher wakes for Required / CI success (%s) and the next board read emits A11', async transition => {
  const root = tmpWorkspace('attention-check-wake');
  roots.push(root);
  const log_path = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: root });
  const host = watchHc({}).host;
  const start = REPLAY_NOW.getTime();
  let clock = start;
  let green = false;
  const boardReads: number[] = [];
  const collect = (): BoardV1 => {
    boardReads.push(clock);
    const board = replay(mergeReplay({ pulls: ({ repository: { pr1491 } }) => {
      if (green) return;
      const check = pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.find((row: Json) => row.name === 'Required / CI');
      Object.assign(check, { status: 'IN_PROGRESS', conclusion: null, completedAt: null });
    } }));
    return { ...board, pull_requests: board.pull_requests.filter(pr => pr.number === 1491) };
  };
  const checks: number[] = [];
  const check_gh = (args: readonly string[]) => {
    checks.push(clock);
    expect(args.slice(0, 4)).toEqual(['api', '--hostname', 'github.com', '--include']);
    const sha = '20e2cbd211ea41450e47dd3fb470c388b0238b62';
    expect(args.at(-1)).toBe(`repos/Ancienttwo/repo-harness/commits/${sha}/check-runs?check_name=Required%20%2F%20CI&filter=latest&per_page=100`);
    expect(args.slice(4, -1)).toEqual(checks.length === 1 ? [] : ['-H', 'If-None-Match: W/"pending"']);
    if (transition === 'after 304' && checks.length === 2) {
      return { status: 1, stdout: 'HTTP/2.0 304 Not Modified\r\n\r\n', stderr: 'gh: HTTP 304' };
    }
    green = transition === 'first tick' || checks.length === 3;
    const check = {
      name: 'Required / CI', head_sha: sha, app: { slug: 'github-actions' }, check_suite: { id: 1 },
      status: green ? 'completed' : 'in_progress', conclusion: green ? 'success' : null,
      started_at: REPLAY_NOW.toISOString(), completed_at: green ? new Date(clock).toISOString() : null, details_url: null,
    };
    return { status: 0, stdout: `HTTP/2.0 200 OK\r\nEtag: W/"${green ? 'green' : 'pending'}"\r\n\r\n${JSON.stringify({ total_count: 1, check_runs: [check] })}` };
  };
  const input = { parent: 1474, deliver: true, log_path, collect, check_gh, host, now: () => new Date(clock) };
  const ticks = (transition === 'first tick' ? [1] : [1, 2, 3]).map(tick => start + tick * REVIEW_COLLECT_TICK_MS);
  const sent = await runAttentionWindow({ ...input, sleep: async ms => { clock += ms; } });
  expect(checks).toEqual(ticks);
  expect(clock).toBe(ticks.at(-1)!);
  expect(boardReads).toEqual([start]);
  const records = () => readFileSync(log_path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(records().filter(record => record.kind === 'wake')).toEqual([
    expect.objectContaining({ reason: 'check', at: new Date(clock).toISOString() }),
  ]);
  expect(records().filter(record => record.rule === 'A11')).toEqual([]);

  await runAttentionWindow({ ...input, sent, sleep: async () => {} });
  expect(boardReads).toEqual([start, ticks.at(-1)!]);
  expect(records().filter(record => record.rule === 'A11')).toEqual([
    expect.objectContaining({ message: 'eligible: run rh board merge --parent 1474 --pr 1491' }),
  ]);
});

test('attention watcher first poll keeps full CI success over an older draft-fast failure on the same head', async () => {
  const root = tmpWorkspace('attention-check-workflow');
  roots.push(root);
  const log_path = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: root });
  const start = REPLAY_NOW.getTime();
  let clock = start;
  const attempts = [
    { suite: 1, name: 'CI (draft-fast)', conclusion: 'failure', started: '2026-11-02T21:10:00Z', finished: '2026-11-02T21:11:00Z' },
    { suite: 2, name: 'CI (full)', conclusion: 'success', started: '2026-11-02T21:20:00Z', finished: '2026-11-02T21:21:00Z' },
  ];
  const board = replay(mergeReplay({ pulls: ({ repository: { pr1491 } }) => {
    const contexts = pr1491.commits.nodes[0].commit.statusCheckRollup.contexts;
    contexts.nodes = attempts.map(attempt => ({
      name: 'Required / CI', status: 'COMPLETED', conclusion: attempt.conclusion.toUpperCase(),
      startedAt: attempt.started, completedAt: attempt.finished, detailsUrl: null,
      checkSuite: { workflowRun: { event: 'pull_request', runName: attempt.name, workflow: { name: 'CI' } } },
    }));
  } }));
  const pr = board.pull_requests.find(entry => entry.number === 1491)!;
  expect(pr.required_check).toMatchObject({ status: 'success' });
  const repository = `repos/${board.repository}`;
  const checksPath = `${repository}/commits/${pr.head_sha}/check-runs?check_name=Required%20%2F%20CI&filter=latest&per_page=100`;
  const runsPath = `${repository}/actions/runs?head_sha=${pr.head_sha}&per_page=100`;
  const workflowsPath = `${repository}/actions/workflows?per_page=100`;
  const requests: string[] = [];
  const check_gh = (args: readonly string[]) => {
    if (args.includes(checksPath)) {
      requests.push(checksPath);
      const check_runs = attempts.map(attempt => ({
        name: 'Required / CI', head_sha: pr.head_sha, app: { slug: 'github-actions' }, check_suite: { id: attempt.suite },
        status: 'completed', conclusion: attempt.conclusion, started_at: attempt.started, completed_at: attempt.finished, details_url: null,
      }));
      return { status: 0, stdout: `HTTP/2.0 200 OK\r\nEtag: W/"green"\r\n\r\n${JSON.stringify({ total_count: check_runs.length, check_runs })}` };
    }
    const path = args[3]!;
    requests.push(path);
    if (path === runsPath) {
      const workflow_runs = attempts.map(attempt => ({
        head_sha: pr.head_sha, check_suite_id: attempt.suite, workflow_id: 42, event: 'pull_request', name: attempt.name,
      }));
      return { status: 0, stdout: JSON.stringify([{ total_count: workflow_runs.length, workflow_runs }]) };
    }
    if (path === workflowsPath) return { status: 0, stdout: JSON.stringify([{ total_count: 1, workflows: [{ id: 42, name: 'CI' }] }]) };
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  await runAttentionWindow({
    parent: 1474, deliver: false, log_path, check_gh, host: watchHc({}).host,
    collect: () => ({ ...board, pull_requests: [pr], execution: { status: 'observed', terminals: [] } }),
    now: () => new Date(clock), sleep: async ms => { clock = clock === start ? clock + ms : start + WINDOW_WITHOUT_WORKERS_MS; },
  });
  expect(clock).toBe(start + WINDOW_WITHOUT_WORKERS_MS);
  expect(requests.sort()).toEqual([checksPath, runsPath, workflowsPath].sort());
  const records = readFileSync(log_path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(records.filter(record => record.kind === 'wake' || record.kind === 'error')).toEqual([]);
});

test('recurring 4m worker status events preserve the original delivery deadline so deferred reported-working A22 still flushes from the latest board', async () => {
  const baseBoard = replay();
  const min = 60_000;
  const startMs = Date.parse(baseBoard.observed_at);
  const workingSince = startMs - STALLED_WORKING_MS - min;
  const stalledScreen = seatScreenHash('\u280b Working (6m 00s · ↓ 1.2k tokens)');
  const digest = childPidsDigest([5001]);

  const cleanBase: BoardV1 = {
    ...baseBoard,
    items: [],
    pull_requests: [],
    daily_run: { status: 'unavailable', reason: 'test' },
  };
  const makeBoard = (offsetMin: number, recovered = false): BoardV1 => ({
    ...cleanBase,
    observed_at: new Date(startMs + offsetMin * min).toISOString(),
    execution: {
      status: 'observed',
      terminals: [
        { address: 't1', name: null, agent: 'pi', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: startMs + offsetMin * min, turn: offsetMin + 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: 'worker', issue: 1477, pr: null },
        { address: 't3', name: null, agent: 'claude', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: workingSince, turn: 3, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null },
        { address: 't9', name: null, agent: 'claude', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: startMs, turn: 2, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: 'advisor', issue: null, pr: null },
      ],
    },
    seat_liveness: {
      status: 'observed',
      probes: [
        { address: 't3', status_ms: workingSince, turn: 3, children: 1, screen_hash: recovered ? seatScreenHash('Progress 9.9k tokens') : stalledScreen, child_pids_digest: digest, transcript_bytes: recovered ? 9999 : 4096 },
      ],
    },
  });

  const makeDriver = (logName: string) => {
    const root = tmpWorkspace(logName);
    roots.push(root);
    const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: root });
    const sentMessages: Array<{ readonly terminal: string; readonly text: string; readonly atMin: number }> = [];
    let clock = startMs;
    const host: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
      send: (terminal, text) => {
        sentMessages.push({ terminal, text, atMin: Math.round((clock - startMs) / min) });
        return { status: 'sent' };
      },
      state: () => ({ status: 'observed', ended: false, state: 'working' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'working' }),
    };
    let seq = 1;
    let previous: BoardV1 | null = null;
    let sent: AttentionSentV1 = new Map();
    const runStep = async (offsetMin: number, nextEventOffsetMin: number | null, recovered = false) => {
      clock = startMs + offsetMin * min;
      const current = makeBoard(offsetMin, recovered);
      let markSubscribed!: (emit: (item: HcStreamItem) => void) => void;
      const subscribed = new Promise<(item: HcStreamItem) => void>(resolve => { markSubscribed = resolve; });
      let didSubscribe = false;
      const runPromise = runAttentionWindow({
        parent: 1474,
        repository_id: 1186405141,
        deliver: true,
        log_path: logPath,
        previous,
        sent,
        collect: () => current,
        host,
        now: () => new Date(clock),
        subscribe_events: (_labels, onItem) => {
          didSubscribe = true;
          markSubscribed(onItem);
          let closeResolve!: () => void;
          return { close: () => { closeResolve(); }, done: new Promise<void>(resolve => { closeResolve = resolve; }) };
        },
      });
      if (nextEventOffsetMin !== null) {
        const emit = await Promise.race([subscribed, runPromise.then(() => null)]);
        if (emit !== null) {
          clock = startMs + nextEventOffsetMin * min;
          emit({
            type: 'snapshot',
            seq: seq++,
            terminals: [
              { address: 't1', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker' }, status: { state: 'working' }, turn: 1, pid: 100, foreground: null, reason: null },
            ],
          });
          emit({ type: 'event', seq: seq++, terminal: 't1', event: 'status', data: { status: 'done' } });
        }
      }
      sent = await runPromise;
      previous = current;
      return { didSubscribe, sent };
    };
    return { sentMessages, runStep };
  };

  // 1. Worker status events every 4 minutes (0 -> 4 -> 8 -> 12 -> 16 -> 20 -> 24):
  // At 4m elapsed is 4m <= 5m (no A22 yet); at 8m elapsed is 8m > 5m so A22 first queues with deadline 23m,
  // stays deferred through 12m/16m/20m without starving, and flushes immediately from the fresh 24m board once 23m expires.
  const stalled = makeDriver('a22-4m-events-flush');
  await stalled.runStep(0, 4);
  await stalled.runStep(4, 8);
  await stalled.runStep(8, 12);
  await stalled.runStep(12, 16);
  await stalled.runStep(16, 20);
  await stalled.runStep(20, 24);
  expect(stalled.sentMessages.filter(entry => entry.text.includes('P1 A22:'))).toEqual([]);
  const expired = await stalled.runStep(24, null);
  expect(expired.didSubscribe).toBe(false);
  const a22Sends = stalled.sentMessages.filter(entry => entry.terminal === 't9' && entry.text.includes('P1 A22: orchestrator t3'));
  expect(a22Sends).toHaveLength(1);
  expect(a22Sends[0]!.atMin).toBe(24);

  // 2. Negative: if the orchestrator recovers on the latest board at deadline expiry, replanning suppresses the stale A22 send.
  const recovered = makeDriver('a22-4m-events-recovered');
  await recovered.runStep(0, 4);
  await recovered.runStep(4, 8);
  await recovered.runStep(8, 12);
  await recovered.runStep(12, 16);
  await recovered.runStep(16, 20);
  await recovered.runStep(20, 24);
  await recovered.runStep(24, 28, true);
  expect(recovered.sentMessages.filter(entry => entry.text.includes('P1 A22:'))).toEqual([]);
});

test('review notices carry per destination terminal across event wakes and suppress identical refusals until normal polling deadline', async () => {
  const baseBoard = replay();
  const min = 60_000;
  const startMs = Date.parse(baseBoard.observed_at);

  const cleanBase: BoardV1 = {
    ...baseBoard,
    items: [],
    pull_requests: [],
    daily_run: { status: 'unavailable', reason: 'test' },
  };
  const makeBoard = (offsetMin: number, orchestrators: readonly { readonly address: string; readonly status: string }[]): BoardV1 => ({
    ...cleanBase,
    observed_at: new Date(startMs + offsetMin * min).toISOString(),
    execution: {
      status: 'observed',
      terminals: [
        { address: 't1', name: null, agent: 'pi', state: 'live', status: 'working', status_kind: null, status_msg: null, status_ms: startMs, turn: 1, where: 'repo-harness / #1474', branch: null, seat_status: 'observed', seat: 'worker', issue: 1477, pr: null },
        ...orchestrators.map(orch => ({
          address: orch.address, name: null, agent: 'claude', state: 'live' as const, status: orch.status,
          status_kind: null, status_msg: null, status_ms: startMs, turn: 1, where: 'repo-harness / #1474',
          branch: null, seat_status: 'observed' as const, seat: 'orchestrator', issue: null, pr: null,
        })),
      ],
    },
    seat_liveness: { status: 'observed', probes: [] },
  });

  const runScenario = (
    name: string,
    review: NonNullable<Parameters<typeof runAttentionWindow>[0]['review']>,
  ) => {
    const root = tmpWorkspace(name);
    roots.push(root);
    const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: root });
    const sentMessages: Array<{ readonly terminal: string; readonly text: string; readonly atMin: number }> = [];
    let clock = startMs;
    const host: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
      send: (terminal, text) => {
        sentMessages.push({ terminal, text, atMin: Math.round((clock - startMs) / min) });
        return { status: 'sent' };
      },
      state: () => ({ status: 'observed', ended: false, state: 'working' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'working' }),
    };
    let seq = 1;
    let previous: BoardV1 | null = null;
    let sent: AttentionSentV1 = new Map();
    const step = async (
      offsetMin: number,
      orchestrators: readonly { readonly address: string; readonly status: string }[],
      nextEventMin: number | null,
      eventTerminal = 't1',
    ) => {
      clock = startMs + offsetMin * min;
      const board = makeBoard(offsetMin, orchestrators);
      let markSubscribed!: (emit: (item: HcStreamItem) => void) => void;
      const subscribed = new Promise<(item: HcStreamItem) => void>(resolve => { markSubscribed = resolve; });
      const runPromise = runAttentionWindow({
        parent: 1474,
        repository_id: 1186405141,
        deliver: true,
        review,
        log_path: logPath,
        previous,
        sent,
        collect: () => board,
        host,
        now: () => new Date(clock),
        subscribe_events: (_labels, onItem) => {
          markSubscribed(onItem);
          let closeResolve!: () => void;
          return { close: () => { closeResolve(); }, done: new Promise<void>(resolve => { closeResolve = resolve; }) };
        },
      });
      if (nextEventMin !== null) {
        const emit = await Promise.race([subscribed, runPromise.then(() => null)]);
        if (emit !== null) {
          clock = startMs + nextEventMin * min;
          emit({
            type: 'snapshot',
            seq: seq++,
            terminals: [
              { address: 't1', name: null, state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker' }, status: { state: 'working' }, turn: 1, pid: 100, foreground: null, reason: null },
              ...orchestrators.map((orch, idx) => ({
                address: orch.address, name: null, state: 'live' as const,
                labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'orchestrator' },
                status: { state: orch.status }, turn: 1, pid: 200 + idx, foreground: null, reason: null,
              })),
            ],
          });
          emit({ type: 'event', seq: seq++, terminal: eventTerminal, event: 'status', data: { status: 'done' } });
        }
      }
      sent = await runPromise;
      previous = board;
    };
    return { sentMessages, step };
  };

  const oneShotStart = () => {
    let launched = false;
    const review: NonNullable<Parameters<typeof runAttentionWindow>[0]['review']> = async (observe) => {
      if (launched) return;
      launched = true;
      observe({ kind: 'started', pr: 1494, seat: 'gatekeeper', marker_url: 'https://github.com/aimpact-inc/repo-harness/pull/1494#issuecomment-1' });
    };
    return review;
  };

  // 1. Working orchestrator wakes early on unrelated worker event -> review notice carries and delivers once when orchestrator becomes idle.
  const toIdle = runScenario('review-carry-to-idle', oneShotStart());
  await toIdle.step(0, [{ address: 't3', status: 'working' }], 4);
  expect(toIdle.sentMessages.filter(entry => entry.text.includes('P3 review:'))).toEqual([]);
  await toIdle.step(4, [{ address: 't3', status: 'idle' }], 8);
  expect(toIdle.sentMessages.filter(entry => entry.terminal === 't3' && entry.text.includes('P3 review: PR #1494 started on gatekeeper'))).toHaveLength(1);
  await toIdle.step(8, [{ address: 't3', status: 'idle' }], 12);
  expect(toIdle.sentMessages.filter(entry => entry.terminal === 't3' && entry.text.includes('P3 review:'))).toHaveLength(1);

  // 2. Orchestrator stays working across recurring 4m worker events -> carried review notice flushes once when the original 15m deadline expires.
  const toDeadline = runScenario('review-carry-to-deadline', oneShotStart());
  await toDeadline.step(0, [{ address: 't3', status: 'working' }], 4);
  await toDeadline.step(4, [{ address: 't3', status: 'working' }], 8);
  await toDeadline.step(8, [{ address: 't3', status: 'working' }], 12);
  await toDeadline.step(12, [{ address: 't3', status: 'working' }], 16);
  expect(toDeadline.sentMessages.filter(entry => entry.text.includes('P3 review:'))).toEqual([]);
  await toDeadline.step(16, [{ address: 't3', status: 'working' }], null);
  expect(toDeadline.sentMessages.filter(entry => entry.terminal === 't3' && entry.text.includes('P3 review: PR #1494 started on gatekeeper'))).toHaveLength(1);

  // 3. Per-destination carry: with two orchestrators (t3 idle, t8 working), immediate send to t3 must not discard t8's deferred notice on an early event wake.
  const dualOrch = runScenario('review-carry-per-recipient', oneShotStart());
  await dualOrch.step(0, [{ address: 't3', status: 'idle' }, { address: 't8', status: 'working' }], 4);
  expect(dualOrch.sentMessages.map(entry => entry.terminal)).toEqual(['t3']);
  await dualOrch.step(4, [{ address: 't3', status: 'idle' }, { address: 't8', status: 'idle' }], 8);
  expect(dualOrch.sentMessages.filter(entry => entry.text.includes('PR #1494 started on gatekeeper')).map(entry => entry.terminal)).toEqual(['t3', 't8']);
  await dualOrch.step(8, [{ address: 't3', status: 'idle' }, { address: 't8', status: 'idle' }], 12);
  expect(dualOrch.sentMessages.filter(entry => entry.text.includes('PR #1494 started on gatekeeper')).map(entry => entry.terminal)).toEqual(['t3', 't8']);

  // 4. Refusal feedback suppression: identical refusal is sent once at 0m, suppressed across orchestrator done (1m) and worker events (4m/8m),
  // while a new review start at 4m still delivers immediately, and the refusal re-emits once after the normal 15m polling deadline (16m).
  let pass = 0;
  const persistentRefusal: NonNullable<Parameters<typeof runAttentionWindow>[0]['review']> = async (observe) => {
    pass += 1;
    observe({ kind: 'refused', pr: 1494, reason: 'no local worktree' });
    if (pass === 3) {
      observe({ kind: 'started', pr: 1495, seat: 'gatekeeper', marker_url: 'https://github.com/aimpact-inc/repo-harness/pull/1495#issuecomment-2' });
    }
  };
  const refusalLoop = runScenario('review-refusal-suppress', persistentRefusal);
  await refusalLoop.step(0, [{ address: 't3', status: 'idle' }], 1, 't3'); // pass 1: sends refusal to t3, t3's done event wakes at 1m
  await refusalLoop.step(1, [{ address: 't3', status: 'idle' }], 4, 't1'); // pass 2: identical refusal suppressed (1m < 15m)
  await refusalLoop.step(4, [{ address: 't3', status: 'idle' }], 8, 't1'); // pass 3: refusal suppressed, new PR #1495 start delivered
  await refusalLoop.step(8, [{ address: 't3', status: 'idle' }], 16, 't1'); // pass 4: refusal still suppressed (8m < 15m)
  await refusalLoop.step(16, [{ address: 't3', status: 'idle' }], 17, 't3'); // pass 5: past 15m deadline -> refusal delivers once again
  await refusalLoop.step(17, [{ address: 't3', status: 'idle' }], 18, 't1'); // pass 6: suppressed again until 31m
  expect(refusalLoop.sentMessages.map(entry => [entry.atMin, entry.text])).toEqual([
    [0, '[rh-attention] #1474 P3 review: PR #1494 refused: no local worktree'],
    [4, '[rh-attention] #1474 P3 review: PR #1495 started on gatekeeper: https://github.com/aimpact-inc/repo-harness/pull/1495#issuecomment-2'],
    [16, '[rh-attention] #1474 P3 review: PR #1494 refused: no local worktree'],
  ]);
});

test('Supervisor reports the actual auto-pilot deadline and retains stale rows on a failed read', async () => {
  const hc = watchHc();
  const repoRoot = realpathSync(hc.root);
  const env = { HOME: repoRoot, REPO_HARNESS_HOME: join(repoRoot, 'rh'), PATH: '/bin:/usr/bin' };
  const repositoryId = 1186405141;
  const id = String(repositoryId);
  const board = { ...replay({ autopilot: { low_tier_skip: true } }), execution: { status: 'observed', terminals: [] } as const };
  const due = REPLAY_NOW.getTime() + 1234;
  expect(run('git', ['init', '-q'], repoRoot).status).toBe(0);
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/Ancienttwo/repo-harness.git'], repoRoot).status).toBe(0);
  expect(registerRepoHarnessRepo(repoRoot, 'manual', { env, requireAdopted: false }).registered).toBe(true);
  mkdirSync(join(env.REPO_HARNESS_HOME, 'board'), { recursive: true });
  writeFileSync(askQuestionStorePath(env), 'invalid');
  const lock = acquireExclusiveDirectoryLock(env.REPO_HARNESS_HOME, 'mailbox/daemon.lock', { waitTimeoutMs: 250 });
  try {
    const cache = openBbsCache({ env, lock });
    for (const deliver of [true, false]) {
      const client = new AbortController();
      let reads = 0;
      const scheduler = createBoardSupervisor((scope, signal, _slots, publish) => ({
        host: hc.host, env, now: () => REPLAY_NOW, log_path: attentionLogPath(repositoryId, 1474, env),
        collect: supervisorObservationCollector(scope, signal, async () => {
          if (++reads > 1) throw new BoardCollectError('fixture outage', 503);
          return { repository_id: repositoryId, board, facts: {
            issues: [], owner_waits: [], issues_complete: true, merges_complete: true, waits_complete: true,
          } };
        }, publish),
        run_engine: async () => ({ acts: [], notices: [], suppressed_finding_keys: new Set(), next_wake_at_ms: due }),
        sleep: async ms => {
          const card = cache.home([id]).repositories[0]!;
          expect(card).toMatchObject({
            freshness: reads === 1 ? 'fresh' : 'stale', open_issues: board.items.filter(item => item.state === 'open').length,
            next_check_at: deliver && reads === 1 ? new Date(due).toISOString() : null, unread: null, owner_waits: null,
          });
          if (reads === 1 && deliver) expect(ms).toBe(1234);
          if (reads > 1) client.abort();
        },
      }), { env, cache, readBbsCounts: () => null });
      try {
        await scheduler.watch({ repositoryId, repoRoot, parent: 1474, deliver, review: false }, client.signal,
          () => ({ status: 'observed', slots: [] }));
        expect(reads).toBe(2);
      } finally { await scheduler.close(); }
    }
  } finally { lock.release(); }
});

test('Supervisor schedules active parents independently and refuses a board from another parent before review or delivery', async () => {
  const base = replay({ autopilot: { low_tier_skip: true } });
  const hc = watchHc();
  const env = { REPO_HARNESS_HOME: hc.root };
  const calls: string[] = [];
  const wakes = new Map<string, (item: HcStreamItem) => void>();
  const checks: number[] = [];
  const capacityChecks: string[] = [];
  const clock: string[] = [];
  const stopping = Promise.withResolvers<void>();
  const supervisor = createBoardSupervisor(({ repositoryId, parent, review }) => {
    const key = `${repositoryId}/${parent}`;
    const log_path = attentionLogPath(repositoryId, parent, env);
    return {
      host: { ...hc.host, send: () => ({ status: 'sent' }) }, env, log_path,
      collect: () => {
        calls.push(`read ${key}`);
        return {
          ...base, repository: `example/r${repositoryId}`, parent: { ...base.parent, number: parent === 3 ? 1 : parent },
          autopilot: parent === 2 ? undefined : base.autopilot, execution: { status: 'observed', terminals: [] } as const,
        };
      },
      review: review ? async (_observe, locked) => {
        locked.lock.assertOwned();
        calls.push(`review ${key} ${locked.board.parent.number}`);
      } : undefined,
      run_engine: async () => {
        calls.push(`engine ${key}`);
        return { acts: [], notices: [], suppressed_finding_keys: new Set<string>() };
      },
      subscribe_events: (_labels, onItem) => {
        wakes.set(key, onItem);
        let finish!: () => void;
        const done = new Promise<void>(resolve => { finish = resolve; });
        return { close: () => { wakes.delete(key); finish(); }, done };
      },
    };
  }, {
    env, cache: null, readBbsCounts: () => null,
    restart: {
      async check(id) {
        checks.push(id);
        await stopping.promise;
        return { status: 'held', reason: 'supervisor_stopping' };
      },
      async close() { stopping.resolve(); },
    },
    capacity: { async check(id, repoRoot) { capacityChecks.push(`${id} ${repoRoot}`); return null; } },
    clock: { serve: (id, repoRoot) => { clock.push(`${id} ${repoRoot}`); }, close: () => { clock.push('close'); } },
  });
  const first = new AbortController();
  const other = new AbortController();
  const watch = (repositoryId: number, parent: number, deliver: boolean, review: boolean, client = other) =>
    supervisor.watch({ repositoryId, repoRoot: `/repo-${repositoryId}`, parent, deliver, review }, client.signal,
      () => ({ status: 'observed', slots: [] }));
  try {
    const a = watch(10, 1, true, true, first);
    const b = watch(10, 2, true, true);
    const c = watch(20, 1, false, false);
    await expect(watch(10, 3, true, true)).rejects.toThrow('parent mismatch');
    expect(calls.filter(call => call.startsWith('review'))).toEqual(['review 10/1 1', 'review 10/2 2']);
    expect(calls.filter(call => call.startsWith('engine'))).toEqual(['engine 10/1']);
    expect(() => watch(10, 1, false, false)).toThrow('already active');
    expect(supervisor.latest(10, 1)?.repository).toBe('example/r10');
    expect(supervisor.latest(20, 1)?.repository).toBe('example/r20');
    expect(supervisor.latest(10, 3)).toBeNull();
    first.abort();
    await a;
    expect(supervisor.latest(10, 1)).toBeNull();
    expect(supervisor.latest(10, 2)?.parent.number).toBe(2);
    expect([...wakes.keys()].sort()).toEqual(['10/2', '20/1']);
    expect(checks.length).toBeGreaterThan(0);
    expect(new Set(checks)).toEqual(new Set([10]));
    expect(new Set(capacityChecks)).toEqual(new Set(['10 /repo-10']));
    expect(new Set(clock)).toEqual(new Set(['10 /repo-10']));
    const before = checks.length;
    supervisor.checkRestarts();
    expect(checks.slice(before)).toEqual([10]);
    await supervisor.close();
    await Promise.all([b, c]);
    expect(clock.filter(entry => entry === 'close')).toHaveLength(1);
    supervisor.checkRestarts();
    expect(checks).toHaveLength(before + 1);
    expect(wakes.size).toBe(0);
  } finally { await supervisor.close(); }
});

test('one foreground Supervisor accepts another labelled client through the private mailbox and releases only that watch on disconnect', async () => {
  const labels = { 'repo-harness.service': 'attention', 'repo-harness.repository': '1186405141', 'repo-harness.parent': '1503' };
  const hc = watchHc({ FAKE_TERMINALS: { t20: { labels } } });
  const root = hc.root;
  const home = mkdtempSync('/tmp/rh-b1-');
  roots.push(home);
  const env = { ...hc.options.env, HOME: home, REPO_HARNESS_HOME: home };
  initGitRepo(root);
  expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], root).status).toBe(0);
  writeFileSync(join(root, 'bin/gh'), '#!/bin/sh\necho \'{"id":1186405141}\'\n', { mode: 0o755 });
  registerRepoHarnessRepo(root, 'manual', { env, requireAdopted: false });
  const base = replay();
  const first = { repo_root: root, parent: 1474, review: false, deliver: false };
  const cli = join(import.meta.dir, '../src/cli/index.ts');
  const start = Bun.spawn([process.execPath, cli, 'board', 'attention', 'start', '--parent', '1503', '--review'], {
    env, cwd: root, stdout: 'pipe', stderr: 'pipe',
  });
  expect(await start.exited, await new Response(start.stderr).text()).toBe(0);
  const launch = hc.calls().find(call => call[0] === 'run')!;
  const argv = launch.slice(launch.indexOf('--') + 1);
  const admitted: number[] = [];
  const previousMask = process.umask();
  const supervisor = await startSupervisor(env, {}, {
    initial: first,
    compose: ({ parent, deliver, review }) => {
      if (deliver && review) admitted.push(parent);
      return {
        host: { ...hc.host, send: () => ({ status: 'sent' }) }, env, log_path: attentionLogPath(1186405141, parent, env),
        collect: () => ({ ...base, parent: { ...base.parent, number: parent } }),
        subscribe_events: () => ({ close() {}, done: Promise.resolve() }),
      };
    },
  });
  const client = Bun.spawn(argv, { env: { ...env, HC_TERMINAL_ID: 't20' }, cwd: root, stdout: 'pipe', stderr: 'pipe' });
  try {
    await expect(admitAttentionWatch({ ...first, parent: 1504, terminal: 't20', repository_id: '1186405141' },
      env, new AbortController().signal)).rejects.toThrow(AttentionWatchError);
    const until = async (attached: boolean) => {
      const deadline = Date.now() + 5000;
      while ((supervisor.latest(1186405141, 1503) !== null) !== attached) {
        if (attached && client.exitCode !== null) throw new Error(await new Response(client.stderr).text());
        if (Date.now() >= deadline) throw new Error('watch registration did not settle');
        await Bun.sleep(10);
      }
    };
    await until(true);
    expect(admitted).toEqual([1503]);
    client.kill('SIGINT');
    expect(await client.exited).toBe(0);
    await until(false);
    expect(supervisor.latest(1186405141, 1474)?.parent.number).toBe(1474);
  } finally {
    if (client.exitCode === null) client.kill();
    await supervisor.close();
    process.umask(previousMask);
  }
});

test('Supervisor notices keep their planned recipient: a role, the exact worker thread of the board read, or a live advisor seat', async () => {
  const repository = '1186405141';
  const labels = (seat: string) => ({ labels: { 'repo-harness.seat': seat, 'repo-harness.repository': repository } });
  const hc = watchHc({ FAKE_LS: ['t3', 't9'].map(address => ({ address, state: 'live' })), FAKE_TERMINALS: { t3: labels('orchestrator'), t9: labels('advisor') } });
  const home = mkdtempSync('/tmp/rh-b1-');
  roots.push(home);
  const env = { HOME: home, REPO_HARNESS_HOME: home, PATH: '/nonexistent' };
  const seat = (address: string, name: string, issue: number | null) =>
    ({ address, state: 'live', status: 'idle', seat_status: 'observed', seat: name, issue, pr: null }) as BoardTerminalV1;
  const board = { ...replay(), execution: { status: 'observed', terminals: [seat('t1', 'worker', 1476), seat('t2', 'worker', 1477), seat('t3', 'orchestrator', null)] } } as BoardV1;
  const previousMask = process.umask();
  const service = await startMailboxService(env);
  try {
    const supervisorKey = readFileSync(service.paths.supervisorKeyPath, 'utf8').trim();
    const request = async (key: string, payload: Record<string, unknown>) => {
      const response = await mailboxClientRequestAsync(env, key, payload);
      if (!response.ok) throw new Error(response.error);
      return response.result as Record<string, unknown>;
    };
    const register = async (role: string, thread_id: string, hc_address: string) =>
      (await request(supervisorKey, { op: 'register_assignment', repository_id: repository, thread_id, role, hc_address })).key as string;
    const bodies = async (key: string) =>
      ((await request(key, { op: 'list_messages' })).messages as { body: string }[]).map(message => message.body);
    const notices = supervisorNoticeRoutes(repository, boardHostPorts(hc.options), service);
    const orchestrator = await register('orchestrator', 'orchestrator', 't3');
    await register('worker', 'issue:1476:ui', 't1');
    // The mailbox row of t2 names another issue than its labels.
    await register('worker', 'issue:1490', 't2');

    expect(notices.sendToWorker('t1', 'before a board read')).toMatchObject({ status: 'failed' });
    expect(notices.send('t3', 'finding', 'orchestrator')).toEqual({ status: 'sent' });
    expect(notices.send('t1', 'finding', 'orchestrator')).toMatchObject({ status: 'failed' });
    expect(await bodies(orchestrator)).toEqual(['finding']);

    await notices.collect(async () => board);
    expect(notices.sendToWorker('t2', 'relay')).toMatchObject({ status: 'failed' });
    expect(notices.sendToWorker('t1', 'relay')).toEqual({ status: 'sent' });
    // Another slice of the same issue takes the pane after the board read.
    const ui = await register('worker', 'issue:1476:ui', 't4');
    const api = await register('worker', 'issue:1476:api', 't1');
    expect(notices.sendToWorker('t1', 'stale relay')).toMatchObject({ status: 'failed' });
    expect([await bodies(ui), await bodies(api)]).toEqual([[], []]);
    await notices.collect(async () => board);
    expect(notices.sendToWorker('t1', 'fresh relay')).toEqual({ status: 'sent' });
    expect(await bodies(api)).toEqual(['fresh relay']);

    expect(notices.send('t3', 'decision', 'advisor')).toMatchObject({ status: 'failed', reason: 'advisor_seat_absent' });
    expect(notices.send('t9', 'decision', 'advisor')).toEqual({ status: 'sent' });
    expect(hc.calls().filter(args => args[0] === 'send')).toEqual([['send', '--json', '--', 't9', 'decision']]);
    expect(await bodies(orchestrator)).toEqual(['finding']);
  } finally {
    await service.close();
    process.umask(previousMask);
  }
});

test('the Supervisor reads ready work in a thread and queues the capacity notice for the bound orchestrator', async () => {
  const repository_id = '1186405141';
  const root = tmpWorkspace('board-capacity'); roots.push(root);
  const home = mkdtempSync('/tmp/rh-b1-'); roots.push(home);
  const gh = join(root, 'gh');
  writeFileSync(gh, `#!${process.execPath}
const path = process.argv[5];
const labels = ['tier:low', 'route:simple_fast'];
const issue = { number: 3861, title: 'Standalone', html_url: 'https://github.com/o/r/issues/3861', state: 'open', body: null,
  created_at: '2026-12-03T10:00:00Z', updated_at: '2026-12-03T10:00:00Z', repository_url: 'https://api.github.com/repos/o/r',
  user: { login: 'owner' }, labels: labels.map(name => ({ name })), sub_issues_summary: { total: 0, completed: 0 },
  issue_dependencies_summary: { total_blocked_by: 0 }, performed_via_github_app: null };
const reply = path === 'repos/{owner}/{repo}' ? { id: ${repository_id}, full_name: 'o/r', default_branch: 'main' }
  : path.startsWith('repos/o/r/issues?') ? [[issue]]
  : path.endsWith('/collaborators/owner/permission') ? { permission: 'admin', user: { login: 'owner' } }
  : path.includes('/events?') ? [labels.map(name => ({ event: 'labeled', label: { name }, actor: { login: 'owner' } }))]
  : path.includes('/pulls?') || path.includes('/comments?') ? [] : undefined;
if (reply === undefined) { console.error('unexpected ' + path); process.exit(1); }
console.log(JSON.stringify(reply));
`, { mode: 0o755 });
  initGitRepo(root);
  startAutopilot({ repo_root: root, source: AUTOPILOT_LOCAL_AUTHORITY });
  const env = { HOME: home, REPO_HARNESS_HOME: home, PATH: '/bin:/usr/bin', REPO_HARNESS_GH_BIN: gh };
  const seat = (address: string, name: string, status: string) =>
    ({ address, state: 'live', status, turn: 1, labels: { seat: name } }) as BoardSeatTerminalReadV1;
  let workers = ['t1', 't2'];
  const seatTerminals: BoardHostPortsV1['seatTerminals'] = () =>
    ({ status: 'observed', terminals: [seat('t3', 'orchestrator', 'idle'), ...workers.map(address => seat(address, 'worker', 'working'))] });
  const previousMask = process.umask();
  const service = await startMailboxService(env);
  try {
    const request = async (key: string, payload: Record<string, unknown>) => {
      const response = await mailboxClientRequestAsync(env, key, payload);
      if (!response.ok) throw new Error(response.error);
      return response.result as Record<string, unknown>;
    };
    const { key } = await request(readFileSync(service.paths.supervisorKeyPath, 'utf8').trim(),
      { op: 'register_assignment', repository_id, thread_id: 'orchestrator', role: 'orchestrator', hc_address: 't3' });
    const capacity = supervisorComposition({ ...boardHostPorts({ env }), seatTerminals }, attentionHostPorts({ env })).createCapacity!({ env, service });
    expect(await capacity.check(Number(repository_id), root)).toBeNull();
    workers = ['t1'];
    expect(await capacity.check(Number(repository_id), root)).toEqual({ status: 'sent' });
    const { messages } = await request(key as string, { op: 'list_messages' }) as { messages: { body: string }[] };
    expect(messages.map(message => message.body)).toEqual([expect.stringContaining('capacity-ready standalone repository=1186405141 workers=1/')]);
    writeFileSync(gh, '#!/bin/sh\nexit 1\n');
    workers = [];
    await expect(capacity.check(Number(repository_id), root)).rejects.toThrow('gh api repos/{owner}/{repo} failed');
  } finally {
    await service.close();
    process.umask(previousMask);
  }
});

test('the Supervisor collects review receipts only for its parent and retains the completion once', async () => {
  const base = replayInput({});
  const observed = base.host.seatTerminals('1186405141');
  if (observed.status !== 'observed') throw new Error('missing fixture terminals');
  const terminals = [1474, 1503].map(parent => ({
    ...observed.terminals[0]!, address: `t${parent}`, state: 'live' as const, status: 'done',
    labels: { seat: 'gatekeeper', pr: String(parent + 1), parent: String(parent) },
  }));
  const published: number[] = [];
  const collect = attentionReviewCollector(1186405141, 1474, {
    ...base.host, seatTerminals: () => ({ status: 'observed', terminals }),
  }, {
    read: () => ({ receipt: { verdict: 'PASS' as const, findings: [] } }),
    publish: async (_seat, pr) => { published.push(pr); return { record_url: 'https://example.test/review' }; },
    errorCode: () => null,
  });
  const collectLines = async () => {
    const lines = [];
    for await (const line of collect().lines) lines.push(line);
    return lines;
  };
  expect(await collectLines()).toHaveLength(1);
  expect(await collectLines()).toHaveLength(0);
  expect(published).toEqual([1475]);
});

test('watch service: --watch refuses a terminal without the service labels; start runs one watcher; doctor reads the labels', () => {
  const labels = { 'repo-harness.service': 'attention', 'repo-harness.repository': '1186405141', 'repo-harness.parent': '1503' };
  const inside = watchHc({ HC_TERMINAL_ID: 't5', FAKE_TERMINALS: { t5: { labels } } });
  expect(serviceTerminalRepository(1503, inside.host)).toBe(1186405141);
  expect(() => serviceTerminalRepository(1504, inside.host)).toThrow('does not carry the repository and parent #1504 labels');
  expect(() => serviceTerminalRepository(1503, watchHc({ HC_TERMINAL_ID: 't5' }).host)).toThrow('terminal t5 has no attention service label');
  expect(() => serviceTerminalRepository(1503, watchHc().host)).toThrow('HC_TERMINAL_ID is not set');

  const start = (ls: Json[]) => {
    const hc = watchHc({ FAKE_LS: ls, FAKE_TERMINALS: { t5: { labels } } });
    return [startAttentionWatch({ parent: 1503, repository_id: 1186405141, repo_root: '/repo', cli: ['bun', 'cli.ts'], host: hc.host }), hc.calls()];
  };
  expect(start([])).toEqual([{ address: 't20', started: true }, [
    ['connect'],
    ['ls', '--json', '--label', 'repo-harness.repository=1186405141'],
    ['run', '--json', '--bg', '--label', 'repo-harness.service=attention', '--label', 'repo-harness.repository=1186405141', '--label', 'repo-harness.parent=1503',
      '--cwd', '/repo', '--no-parent', '--keep', '--', 'bun', 'cli.ts', 'board', 'attention', '--parent', '1503', '--watch', '--deliver'],
  ]]);
  // One live orchestrator seat terminal is the hc parent (#2567); the watcher outlives it.
  const withOrchestrator = watchHc({ FAKE_LS: [{ address: 't3', state: 'live' }],
    FAKE_TERMINALS: { t3: { labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': '1186405141' } } } });
  startAttentionWatch({ parent: 1503, repository_id: 1186405141, repo_root: '/repo', cli: ['bun', 'cli.ts'], host: withOrchestrator.host });
  const runCall = withOrchestrator.calls().find(args => args[0] === 'run')!;
  expect(runCall.slice(runCall.indexOf('--cwd'), runCall.indexOf('--'))).toEqual(['--cwd', '/repo', '--parent', 't3', '--outlive-parent', '--keep']);
  const reviewHc = watchHc();
  startAttentionWatch({ parent: 1503, repository_id: 1186405141, repo_root: '/repo', cli: ['bun', 'cli.ts'], host: reviewHc.host, review: true });
  expect(reviewHc.calls().at(-1)?.slice(-3)).toEqual(['--watch', '--deliver', '--review']);
  expect(start([{ address: 't5', state: 'live' }])[0]).toEqual({ address: 't5', started: false });

  // The board of the same parent in hc: the watcher is not a seat terminal.
  const seats = watchHc({ FAKE_LS: [{ address: 't5', state: 'live' }, { address: 't3', state: 'live' }],
    FAKE_TERMINALS: { t5: { labels }, t3: { labels: { 'repo-harness.seat': 'orchestrator', 'repo-harness.repository': '1186405141', 'repo-harness.parent': '1503' } } } });
  const read = boardHostPorts(seats.options).seatTerminals('1186405141');
  expect(read.status === 'observed' && read.terminals.map(terminal => terminal.address)).toEqual(['t3']);
  expect(seats.calls().filter(args => args[0] === 'ls')).toEqual([['ls', '--json', '--label', 'repo-harness.repository=1186405141']]);

  // The closeout listing adds finished terminals (#2021). A kill that finished the terminal before a failed rm leaves it for the retry, which removes it with rm only.
  const retry = watchHc({ FAKE_RM_FAIL: '1', FAKE_LS: [{ address: 't3', state: 'live' }],
    FAKE_TERMINALS: { t3: { labels: { 'repo-harness.seat': 'worker', 'repo-harness.repository': '1186405141' } } } });
  expect(boardHostPorts(retry.options).closeTerminal('t3')).toEqual({ status: 'unavailable', reason: 'hc_failed' });
  const retryPorts = boardHostPorts({ env: { ...retry.options.env, FAKE_RM_FAIL: '', FAKE_LS: JSON.stringify([{ address: 't3', state: 'finished' }]) } });
  const finished = retryPorts.closeoutTerminals('1186405141');
  expect(finished.status === 'observed' && finished.terminals.map(terminal => [terminal.address, terminal.state])).toEqual([['t3', 'finished']]);
  expect(retryPorts.closeTerminal('t3')).toEqual({ status: 'closed' });
  expect(retry.calls().filter(args => ['ls', 'kill', 'rm'].includes(args[0]!))).toEqual([
    ['kill', '--json', '--', 't3'], ['rm', '--json', '--', 't3'], ['ls', '--json', '--label', 'repo-harness.repository=1186405141', '--all'], ['rm', '--json', '--', 't3']]);

  // One orchestrator and one advisor serve the repository (#1780): the room of every parent shows them, with or
  // without a parent label. A worker shows only in the room whose items hold its issue label (#2492), so t16 with
  // issue 1721 and parent label 1474 is not in room 1474; a terminal of another repository never.
  const room = (repository: string, labels: Json) => ({ labels: { 'repo-harness.repository': repository, ...labels } });
  const agents: Json = { t5: 'bun', t7: 'claude', t11: 'codex', t12: 'claude', t16: 'claude', t17: 'codex', t18: 'claude', t19: 'claude', t21: 'codex' };
  const repositoryTerminals = watchHc({
    FAKE_LS: ['t5', 't7', 't11', 't12', 't16', 't17', 't18', 't19', 't21'].map(address => ({ address, state: 'live', agent: agents[address] })),
    FAKE_TERMINALS: {
      // t5 is the attention watcher of this repository; t21 is a seat with an invalid pr label.
      t5: { labels: { ...labels, 'repo-harness.repository': '1186405141' } }, t21: room('1186405141', { 'repo-harness.seat': 'worker', 'repo-harness.pr': 'x' }),
      t7: { ...room('1186405141', { 'repo-harness.seat': 'orchestrator' }), status: { state: 'blocked', msg: `push failed:\nghp_${'a'.repeat(30)}` } }, t11: room('1186405141', { 'repo-harness.seat': 'advisor' }),
      t12: room('1186405141', { 'repo-harness.seat': 'orchestrator', 'repo-harness.parent': '1503' }),
      t16: room('1186405141', { 'repo-harness.seat': 'worker', 'repo-harness.parent': '1474', 'repo-harness.issue': '1721' }),
      t17: room('1186405141', { 'repo-harness.seat': 'worker', 'repo-harness.parent': '1503', 'repo-harness.issue': '1773' }),
      t18: room('1186405141', { 'repo-harness.seat': 'worker', 'repo-harness.issue': '1774' }),
      t19: room('987654321', { 'repo-harness.seat': 'advisor' }),
    },
  });
  const office = replay({ host: boardHostPorts(repositoryTerminals.options) }).execution;
  expect(office.status === 'observed' && office.terminals.map(terminal => [terminal.address, terminal.seat_status === 'observed' && terminal.seat]))
    .toEqual([['t7', 'orchestrator'], ['t11', 'advisor'], ['t12', 'orchestrator']]);
  // hc `status.msg` reaches the board as one redacted line, and a status without one gives null.
  expect(office.status === 'observed' && office.terminals.slice(0, 2).map(terminal => terminal.status_msg)).toEqual(['push failed: ghp_[REDACTED]', null]);
  // The parent list of the repository keeps every seat, with or without a parent label (#1785); the watcher and the
  // other repository never show, and an invalid label shows as such.
  const seatRead = boardHostPorts(repositoryTerminals.options).seatTerminals('1186405141');
  if (seatRead.status !== 'observed') throw new Error(seatRead.reason);
  const officeSeats = projectBoardSeats('1186405141', REPLAY_NOW.toISOString(), seatTerminalsWithBranches(seatRead.terminals)).seats;
  expect(officeSeats.map(seat => [seat.address, seat.seat_status === 'observed' ? [seat.seat, seat.issue] : seat.reason, seat.parent, seat.agent])).toEqual([
    ['t7', ['orchestrator', null], null, 'claude'], ['t11', ['advisor', null], null, 'codex'], ['t12', ['orchestrator', null], '1503', 'claude'],
    ['t16', ['worker', 1721], '1474', 'claude'], ['t17', ['worker', 1773], '1503', 'codex'], ['t18', ['worker', 1774], null, 'claude'],
    ['t21', 'seat_label_invalid', null, 'codex']]);

  // Doctor runs in repository 1186405141. t6 is the watcher of another repository with the same parent.
  const other = { ...labels, 'repo-harness.repository': '987654321' };
  const doctor = (watchers: Record<string, Json>) => attentionWatchDoctorCheck(watchHc({
    FAKE_LS: Object.entries(watchers).map(([address, terminal]) => ({ address, state: terminal.state })), FAKE_TERMINALS: watchers,
  }).host, () => 1186405141);
  expect(doctor({ t5: { labels, state: 'live' } })).toMatchObject({ status: 'ok', detail: 'The attention watcher of repository 1186405141 #1503 is live.' });
  const stopped = { status: 'warn', detail: 'The attention watcher of repository 1186405141 #1503 is not live (attention_stopped). Run in the checkout of repository 1186405141: rh board attention start --parent 1503' };
  expect(doctor({ t5: { labels, state: 'finished' } })).toMatchObject(stopped);
  expect(doctor({ t5: { labels, state: 'finished' }, t6: { labels: other, state: 'live' } })).toMatchObject(stopped);
  expect(doctor({ t6: { labels: other, state: 'live' } })).toMatchObject({ status: 'na', detail: 'No attention watcher was started for repository 1186405141.' });
  expect(doctor({})).toMatchObject({ status: 'na', detail: 'No attention watcher was started.' });
  expect(attentionWatchDoctorCheck(attentionHostPorts({ env: { PATH: '/nonexistent' } }), () => 1186405141)).toMatchObject({ status: 'na', detail: 'hc is not installed.' });
  // A checkout without a GitHub remote cannot have a watcher, and gh is not asked; a GitHub remote reads the id from gh.
  const checkout = tmpWorkspace('board-remote'); roots.push(checkout);
  initGitRepo(checkout);
  expect(run('git', ['remote', 'add', 'mirror', 'https://example.com/repo-harness.git'], checkout).status).toBe(0);
  const local = () => attentionWatchDoctorCheck(watchHc({ FAKE_LS: [{ address: 't5', state: 'live' }], FAKE_TERMINALS: { t5: { labels } } }).host,
    () => readLocalRepositoryId({ repo_root: checkout, gh_runner: () => ({ status: 0, stdout: JSON.stringify({ id: 1186405141 }) }) }, url => githubRemoteRepository(url) !== null));
  expect(local()).toMatchObject({ status: 'na', detail: 'This checkout has no GitHub remote, so it has no attention watcher.' });
  expect(run('git', ['remote', 'add', 'origin', 'git@github.com:Ancienttwo/repo-harness.git'], checkout).status).toBe(0);
  expect(local()).toMatchObject({ status: 'ok' });
});

test('board-advisor-timer doctor check asks hc first, avoids GitHub calls when idle, and reports every state (#3762)', () => {
  type FakeHost = Parameters<typeof advisorTimerDoctorCheck>[0];
  const makeHost = (
    timers: ReturnType<FakeHost['timers']>,
    orchestrators: ReturnType<FakeHost['liveOrchestratorRepositories']>,
  ): FakeHost => ({
    ownTerminal: () => ({ status: 'failed', reason: 'not_advisor_timer', detail: 'unused' }),
    timers: () => timers,
    liveOrchestratorRepositories: () => orchestrators,
    startTimer: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
  });

  // 1. hc missing -> na without calling repositoryId.
  let repoIdCalls = 0;
  const countedRepoId = (value: number | null = 1186405141) => () => { repoIdCalls += 1; return value; };
  expect(advisorTimerDoctorCheck(advisorTimerHostPorts({ env: { PATH: '/nonexistent' } }), countedRepoId())).toMatchObject({
    id: 'board-advisor-timer', status: 'na', detail: 'hc is not installed.',
  });
  expect(repoIdCalls).toBe(0);

  // 2. hc unavailable on timers or orchestrators -> warn with hc_unavailable, without calling repositoryId.
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'failed', reason: 'hc_timeout', detail: 'timed out' },
    { status: 'observed', repositories: [] },
  ), countedRepoId())).toMatchObject({
    id: 'board-advisor-timer', status: 'warn', detail: expect.stringContaining('hc_unavailable'),
  });
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [] },
    { status: 'failed', reason: 'hc_failed', detail: 'exit 1' },
  ), countedRepoId())).toMatchObject({
    id: 'board-advisor-timer', status: 'warn', detail: expect.stringContaining('hc_unavailable'),
  });
  expect(repoIdCalls).toBe(0);

  // 3. No live timer and no live orchestrator -> na WITHOUT calling repositoryId (zero GitHub calls).
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [{ address: 't9', state: 'finished', repository: '1186405141' }] },
    { status: 'observed', repositories: [] },
  ), countedRepoId())).toMatchObject({
    id: 'board-advisor-timer', status: 'na',
  });
  expect(repoIdCalls).toBe(0);

  // 4. Live timer for this repository -> ok when < 2 consecutive fault skips, warn when >= 2 consecutive fault skips (#3829).
  const timerHome = tmpWorkspace('rh-board-doctor-timer-');
  try {
    const timerEnv = { ...process.env, REPO_HARNESS_HOME: timerHome };
    const liveHost = makeHost(
      { status: 'observed', timers: [{ address: 't22', state: 'live', repository: '1186405141' }] },
      { status: 'observed', repositories: ['1186405141'] },
    );
    expect(advisorTimerDoctorCheck(liveHost, countedRepoId(1186405141), timerEnv)).toMatchObject({
      id: 'board-advisor-timer', status: 'ok', detail: expect.stringContaining('1186405141'),
    });
    expect(repoIdCalls).toBe(1);

    const logPath = advisorTimerLogPath(1186405141, timerEnv);
    appendAdvisorTimerLog(logPath, { at: '2026-12-03T10:00:00.000Z', repository_id: 1186405141, outcome: 'skipped', terminal: null, reason: 'board_unchanged', detail: 'unchanged' });
    appendAdvisorTimerLog(logPath, { at: '2026-12-03T11:00:00.000Z', repository_id: 1186405141, outcome: 'skipped', terminal: null, reason: 'board_unchanged', detail: 'unchanged' });
    expect(advisorTimerDoctorCheck(liveHost, () => 1186405141, timerEnv)).toMatchObject({
      id: 'board-advisor-timer', status: 'ok',
    });

    appendAdvisorTimerLog(logPath, { at: '2026-12-03T12:00:00.000Z', repository_id: 1186405141, outcome: 'skipped', terminal: null, reason: 'quota_unknown', detail: 'quota unknown' });
    expect(advisorTimerDoctorCheck(liveHost, () => 1186405141, timerEnv)).toMatchObject({
      id: 'board-advisor-timer', status: 'ok',
    });

    appendAdvisorTimerLog(logPath, { at: '2026-12-03T12:15:00.000Z', repository_id: 1186405141, outcome: 'skipped', terminal: null, reason: 'board_unavailable', detail: 'HTTP 503' });
    expect(advisorTimerDoctorCheck(liveHost, () => 1186405141, timerEnv)).toMatchObject({
      id: 'board-advisor-timer',
      status: 'warn',
      detail: expect.stringContaining('Latest 2 consecutive cycles skipped (quota_unknown, board_unavailable)'),
    });
  } finally {
    rmSync(timerHome, { recursive: true, force: true });
  }

  // 5. Live orchestrator for this repository and no live timer (only finished or another repo's timer) -> warn with start command.
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [{ address: 't9', state: 'finished', repository: '1186405141' }, { address: 't10', state: 'live', repository: '987654321' }] },
    { status: 'observed', repositories: ['1186405141'] },
  ), countedRepoId(1186405141))).toMatchObject({
    id: 'board-advisor-timer',
    status: 'warn',
    detail: expect.stringContaining(ADVISOR_TIMER_START_COMMAND),
  });

  // 6. Live orchestrator only for another repository -> na for this repository.
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [] },
    { status: 'observed', repositories: ['987654321'] },
  ), countedRepoId(1186405141))).toMatchObject({
    id: 'board-advisor-timer', status: 'na',
  });

  // 7. No GitHub remote -> na; failed repository id read -> warn with repository_unknown.
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [] },
    { status: 'observed', repositories: ['1186405141'] },
  ), () => null)).toMatchObject({
    id: 'board-advisor-timer', status: 'na',
  });
  expect(advisorTimerDoctorCheck(makeHost(
    { status: 'observed', timers: [] },
    { status: 'observed', repositories: ['1186405141'] },
  ), () => { throw new BoardCollectError('gh offline'); })).toMatchObject({
    id: 'board-advisor-timer', status: 'warn', detail: expect.stringContaining('repository_unknown'),
  });

  // Shared busy/live worker counter rules (#3761).
  expect([
    isBusyWorkerStatus('working'),
    isBusyWorkerStatus('blocked'),
    isBusyWorkerStatus('error'),
    isBusyWorkerStatus(null),
    isBusyWorkerStatus(undefined),
    isBusyWorkerStatus('other-word'),
    isBusyWorkerStatus('done'),
    isBusyWorkerStatus('idle'),
  ]).toEqual([true, true, true, true, true, true, false, false]);
  expect(parentWorkerCounts([
    { state: 'live', seat: 'worker', status: 'working', parent: '100' },
    { state: 'live', seat: 'worker-opus', status: 'done', parent: '100' },
    { state: 'live', seat: 'worker-deep', status: 'idle', parent: '100' },
    { state: 'live', seat: 'worker-light', status: null, parent: '100' },
    { state: 'live', seat: 'gatekeeper', status: 'working', parent: '100' },
    { state: 'live', seat: 'worker', status: 'working', parent: '200' },
    { state: 'finished', seat: 'worker', status: 'working', parent: '100' },
  ], '100')).toEqual({ busy: 2, live: 4 });
  expect(parentWorkerCounts([{ state: 'live', seat: 'worker', status: 'working', parent: '100' }], null)).toEqual({ busy: 0, live: 0 });
  const repoSeat = (seat: string, status: string | null, state: 'live' | 'finished' = 'live'): BoardSeatTerminalReadV1 => ({
    address: 't1', name: null, agent: 'claude-code', state, status, status_kind: null, status_msg: null, status_ms: null,
    turn: 1, cwd: null, foreground_cwd: null, where: null, agent_pid: null, labels: { seat },
  });
  expect(busyRepositoryWorkerCount([
    repoSeat('worker', 'working'),
    repoSeat('worker-opus', 'done'),
    repoSeat('worker-deep', 'idle'),
    repoSeat('gatekeeper', 'working'),
    repoSeat('worker-light', 'working', 'finished'),
  ])).toBe(1);
});

// #2492: a seat started with no parent label belongs to the board whose items hold its issue label or whose pull
// requests hold its pr label. The parent label decides only for a terminal with neither label.
test('board seats: the issue or pr label of a board item selects a seat with no parent label', () => {
  const room = (labels: Json) => ({ labels: { 'repo-harness.repository': '1186405141', ...labels } });
  const hc = watchHc({
    FAKE_LS: ['t1', 't2', 't3', 't4', 't5'].map(address => ({ address, state: 'live' })),
    FAKE_TERMINALS: {
      t1: room({ 'repo-harness.seat': 'worker-opus', 'repo-harness.issue': '1477' }),
      t2: room({ 'repo-harness.seat': 'gatekeeper', 'repo-harness.pr': '1491' }),
      t3: room({ 'repo-harness.seat': 'worker', 'repo-harness.issue': '1721', 'repo-harness.parent': '1474' }),
      t4: room({ 'repo-harness.seat': 'reviewer', 'repo-harness.pr': '1462' }),
      t5: room({ 'repo-harness.seat': 'worker', 'repo-harness.parent': '1474' }),
    },
  });
  const board = replay({ host: boardHostPorts(hc.options) });
  expect(board.pull_requests.map(pr => pr.number)).not.toContain(1462);
  expect(board.execution.status === 'observed' && board.execution.terminals.map(terminal => terminal.address)).toEqual(['t1', 't2', 't5']);
  expect(planAttentionDeliveries(board, evaluateBoardAttention(board), 0).window_ms).toBe(WINDOW_WITH_WORKERS_MS);
});

// One-shot dependency migration (#1504): a stateful gh stub answers the reads and records every write.
// The fixture keeps issue numbers and database IDs distinct across repositories.
interface MigrationSubIssue {
  readonly number: number;
  readonly state: 'OPEN' | 'CLOSED';
  readonly body: string;
  readonly repository?: string;
  readonly blocked_by?: readonly string[];
}

function migrationStub(initial: readonly MigrationSubIssue[], missing: readonly number[] = []) {
  const subIssues = [...initial];
  const labels = new Set<string>();
  let blockerReads = 0;
  let calls = 0;
  const edges = new Set(subIssues.flatMap(node => (node.blocked_by ?? []).map(blocker => `${node.number}:${Number(blocker.replace('FOREIGN', '9'))}`)));
  const writes: string[] = [];
  const answer = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
  const repo = 'Ancienttwo/repo-harness';
  const issueJson = (node: MigrationSubIssue, id = node.number + 10000) => ({
    id, number: node.number, title: `Issue #${node.number}`, state: node.state.toLowerCase(), body: node.body,
    html_url: `https://github.com/${node.repository ?? repo}/issues/${node.number}`, repository_url: `https://api.github.com/repos/${node.repository ?? repo}`,
    labels: [], comments: 0, milestone: null, sub_issues_summary: { total: node.number === 1503 ? subIssues.length : 0 },
    issue_dependencies_summary: { total_blocked_by: [...edges].filter(edge => edge.startsWith(`${node.number}:`)).length },
  });
  const runner = (args: readonly string[]) => {
    calls += 1;
    const path = args[args.includes('POST') ? 5 : 3]!;
    if (path === 'repos/{owner}/{repo}') return answer({ id: 1, full_name: repo, default_branch: 'main' });
    if (path.endsWith('/labels') && args.includes('POST')) {
      const name = args.find(arg => arg.startsWith('name='))!.slice(5);
      labels.add(name); writes.push(`label ${name}`);
      return answer({ name });
    }
    if (path.endsWith('/labels?per_page=100')) return answer([[...labels].map(name => ({ name }))]);
    if (path.endsWith('/sub_issues?per_page=100')) return answer(subIssues.map(node => issueJson(node)));
    const number = Number(/issues\/(\d+)/u.exec(path)?.[1]);
    if (path.endsWith('/dependencies/blocked_by') && args.includes('POST')) {
      const id = Number(args.find(arg => arg.startsWith('issue_id='))!.slice(9));
      edges.add(`${number}:${id}`); writes.push(`#${number} blocked by #${id - 10000}`);
      return answer(issueJson({ number: id - 10000, state: 'OPEN', body: '' }, id));
    }
    if (path.includes('/dependencies/blocked_by?')) return answer([...edges].flatMap(edge => {
      const [target, id] = edge.split(':').map(Number);
      return target === number ? [{ id }] : [];
    }));
    if (number !== 1503) blockerReads++;
    return missing.includes(number) ? { status: 1, stdout: '', stderr: 'HTTP 404' }
      : answer(issueJson({ number, state: 'OPEN', body: '' }));
  };
  const input = { repo_root: '/nonexistent', parent: 1503, gh_runner: runner };
  // `plan` is the run without --apply. `migrate` is `--apply --plan <digest>`: a fresh plan, the digest check, then exactly its writes;
  // without a digest it uses the fresh plan's own, as a person who checked that same list would.
  return {
    runner, writes, blockerReads: () => blockerReads, calls: () => calls, plan: () => planDependencyMigration(input),
    command: (flags: { readonly write: boolean; readonly plan: string | undefined }) => runDependencyMigration(input, flags),
    edit: (number: number, body: string) => { subIssues.splice(subIssues.findIndex(node => node.number === number), 1, { ...subIssues.find(node => node.number === number)!, body }); },
    migrate: (digest?: string) => { const plan = planDependencyMigration(input); return applyDependencyMigration(input, plan, digest ?? plan.digest); },
    apply: (digest: string | undefined) => applyDependencyMigration(input, planDependencyMigration(input), digest),
  };
}

const MIGRATION_SUB_ISSUES: readonly MigrationSubIssue[] = [
  { number: 1508, state: 'OPEN', body: '## Goal\nConsole board.\n\n## Depends on\nDepends on #1505 board core\nEarly start: not allowed\n\n## Out of scope\n- #1507 owns the deletion' },
  { number: 1509, state: 'OPEN', body: '## 依赖\n#1505；#1473（启动时写席位标签）、#1476 合入后再做。\n风险：High（验收链路）。\n---\n_Generated in #9_' },
  { number: 1510, state: 'OPEN', body: 'Watcher.\n依赖：#1505\n' },
  // An existing link to #1505 of another repository is not the local #1505 link.
  { number: 1512, state: 'OPEN', body: 'Depends on #1505\n', blocked_by: ['FOREIGN1505'] },
  { number: 1490, state: 'CLOSED', body: '## Depends on\nDepends on #1505\n' },
];

test('migrate-dependencies turns the dependency lines of open sub-issues into blocked-by links and creates the tier labels', () => {
  const stub = migrationStub(MIGRATION_SUB_ISSUES);
  const result = stub.migrate();
  expect(result.edges.map(edge => [edge.issue, edge.blocker, edge.line_number, edge.result])).toEqual([
    [1508, 1505, 5, 'created'],
    [1509, 1505, 2, 'created'], [1509, 1473, 2, 'created'], [1509, 1476, 2, 'created'],
    [1510, 1505, 2, 'created'],
    [1512, 1505, 1, 'created'],
  ]);
  expect(result.skipped).toEqual([{ issue: 1509, line_number: 3, line: '风险：High（验收链路）。' }]);
  expect(result.labels).toEqual([
    { name: 'tier:low', result: 'created' }, { name: 'tier:medium', result: 'created' }, { name: 'tier:high', result: 'created' }]);
  // Lines after a heading or `---` and the closed sub-issue #1490 give no link.
  expect(stub.writes).toEqual(['label tier:low', 'label tier:medium', 'label tier:high', '#1508 blocked by #1505',
    '#1509 blocked by #1505', '#1509 blocked by #1473', '#1509 blocked by #1476', '#1510 blocked by #1505', '#1512 blocked by #1505']);
});

test('migrate-dependencies without --apply prints the whole plan and writes nothing', () => {
  const stub = migrationStub(MIGRATION_SUB_ISSUES);
  const text = renderDependencyMigrationPlan(stub.plan());
  expect(stub.writes).toEqual([]);
  for (const line of ['create label tier:low', 'create #1508 blocked by #1505 (line 5: Depends on #1505 board core)',
    'create #1512 blocked by #1505 (line 1: Depends on #1505)', 'skip #1509 line 3: 风险：High（验收链路）。', '--apply makes 9 writes',
    `plan digest: ${stub.plan().digest} (apply with --apply --plan ${stub.plan().digest})`]) {
    expect(text).toContain(line);
  }
  const refused = migrationStub([...MIGRATION_SUB_ISSUES, { number: 1505, state: 'OPEN', body: '- Example:\n\n      Depends on #7\n' }]);
  const stopped = renderDependencyMigrationPlan(refused.plan());
  expect(refused.writes).toEqual([]);
  expect(stopped).toContain('refuse #1505 line 3: Depends on #7');
  expect(stopped).toContain('--apply stops before any write: dependency_line_ambiguous');
});

test('a second migrate-dependencies run writes nothing and reports every link and label as existing', () => {
  const stub = migrationStub(MIGRATION_SUB_ISSUES);
  stub.migrate();
  const writes = stub.writes.length;
  const second = stub.migrate();
  expect(stub.writes.length).toBe(writes);
  expect([...second.edges, ...second.labels].every(entry => entry.result === 'exists')).toBe(true);
  expect(second.edges).toHaveLength(6);
});

test('migrate-dependencies stops before any write on an unparsable line, a declaration in a possible code position, another heading form or a sub-issue of another repository', () => {
  const open = (number: number, body: string): MigrationSubIssue => ({ number, state: 'OPEN', body });
  // [added sub-issues, error code, the lines the message names]; an ambiguous stop names exactly those lines.
  const stops: readonly [readonly MigrationSubIssue[], string, readonly string[]][] = [
    [[open(1505, '## 依赖\n\n无。席位标签来自 #1473 和 #1476；合入前执行轴为 unavailable。\n')], 'dependency_line_unparsed', ['#1505 line 3']],
    [[open(1505, 'Depends on other/repo#7\n')], 'dependency_line_unparsed', ['#1505 line 1']],
    [[open(1505, '#### 依赖\n#1473\n')], 'dependency_line_unparsed', ['#1505 line 1']],
    // Refusals (owner rule M24): a code or HTML marker anywhere in the body, leading whitespace, or a wide list marker.
    [[open(1505, '- Example:\n\n    ```\n    Depends on #7\n    ```\n')], 'dependency_line_ambiguous', ['#1505 line 4: Depends on #7']],
    [[open(1505, '- Example:\n\n      Depends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 3: Depends on #7']],
    [[open(1505, '````markdown\n```\nDepends on #7\n````\n')], 'dependency_line_ambiguous', ['#1505 line 3: Depends on #7']],
    [[open(1505, '```\n    ```\nDepends on #7\n```\n')], 'dependency_line_ambiguous', ['#1505 line 3: Depends on #7']],
    [[open(1505, '- Step:\n  ```\n  code\n```\nDepends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 5: Depends on #7']],
    [[open(1505, ' \tDepends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 1: Depends on #7']],
    [[open(1505, '- Example:\n\n    ## 依赖\n')], 'dependency_line_ambiguous', ['#1505 line 3: ## 依赖']],
    [[open(1505, '## 依赖\n- #1476 core\n    and #1473\n')], 'dependency_line_ambiguous', ['#1505 line 3: and #1473']],
    [[open(1505, '- ```\nDepends on #7\n- ```\n')], 'dependency_line_ambiguous', ['#1505 line 2: Depends on #7']],
    [[open(1505, '1. ```\n   Depends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 2: Depends on #7']],
    [[open(1505, '-     Depends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 1: -     Depends on #7']],
    [[open(1505, '-\t\tDepends on #7\n')], 'dependency_line_ambiguous', ['#1505 line 1: -\t\tDepends on #7']],
    [[open(1505, '## 依赖\n-     #7\n')], 'dependency_line_ambiguous', ['#1505 line 2: -     #7']],
    [[open(1505, '## 依赖\n```\n~~~ #1473\n')], 'dependency_line_ambiguous', ['#1505 line 1: ## 依赖', '#1505 line 3: ~~~ #1473']],
    [[open(1505, '<pre>\nDepends on #7\n</pre>\n')], 'dependency_line_ambiguous', ['#1505 line 2: Depends on #7']],
    [[open(1505, '<!--\nDepends on #7\n-->\n')], 'dependency_line_ambiguous', ['#1505 line 2: Depends on #7']],
    // Only `- #n` in a section is a template list form (owner rule M24 item 5); every other list form refuses.
    [[open(1505, '1. Depends on #7\n+ 依赖：#7\n* Depends on #7\n- Depends on #7\n')], 'dependency_line_ambiguous',
      ['#1505 line 1: 1. Depends on #7', '#1505 line 2: + 依赖：#7', '#1505 line 3: * Depends on #7', '#1505 line 4: - Depends on #7']],
    [[open(1505, '## 依赖\n1. #7\n+ #7\n* #7\n')], 'dependency_line_ambiguous', ['#1505 line 2: 1. #7', '#1505 line 3: + #7', '#1505 line 4: * #7']],
    // The marker may come after the declaration: the whole body refuses.
    [[open(1505, 'Depends on #7\n\n```\nexample\n```\n')], 'dependency_line_ambiguous', ['#1505 line 1: Depends on #7']],
    // One scan over all bodies: both refusals are named, and the parse error of #10 does not hide them.
    [[open(10, '    Depends on #7\nDepends on other/repo#8\n'), open(11, '    Depends on #9\n')], 'dependency_line_ambiguous',
      ['#10 line 1: Depends on #7', '#11 line 1: Depends on #9']],
    [[{ number: 10, state: 'OPEN', body: 'Depends on #20\n', repository: 'other/repo' }], 'foreign_sub_issue', ['#10 of other/repo']],
  ];
  for (const [added, code, lines] of stops) {
    const stub = migrationStub([...MIGRATION_SUB_ISSUES, ...added]);
    let error: unknown;
    try { stub.migrate(); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code });
    for (const line of lines) expect((error as Error).message).toContain(line);
    if (code === 'dependency_line_ambiguous') expect((error as Error).message.match(/#[0-9]+ line [0-9]+/gu)).toHaveLength(lines.length);
    expect(stub.writes).toEqual([]);
  }
  const stopOf = (run: () => unknown): unknown => {
    try { run(); } catch (caught) { return caught; }
    return undefined;
  };
  // A refusal stops the plan before any blocker read, so the missing blocker #999 cannot hide it.
  const missing = migrationStub([...MIGRATION_SUB_ISSUES, open(1505, '-     Depends on #7\n'), open(1506, 'Depends on #999\n')], [999]);
  expect(stopOf(() => missing.migrate())).toMatchObject({ code: 'dependency_line_ambiguous' });
  expect([missing.blockerReads(), missing.writes]).toEqual([0, []]);
  // --apply applies only the checked list: a body edited after the dry run changes the digest.
  const drift = migrationStub(MIGRATION_SUB_ISSUES);
  const checked = drift.plan();
  drift.edit(1510, 'Watcher.\n依赖：#1473\n');
  expect(stopOf(() => drift.migrate(checked.digest))).toMatchObject({ code: 'dependency_plan_changed' });
  expect(drift.writes).toEqual([]);
  // --apply without --plan <digest> is refused, and the command refuses it before any GitHub call.
  expect(stopOf(() => drift.apply(undefined))).toMatchObject({ code: 'plan_digest_required' });
  expect(drift.writes).toEqual([]);
  const flags = migrationStub(MIGRATION_SUB_ISSUES);
  expect(stopOf(() => flags.command({ write: true, plan: undefined }))).toMatchObject({ code: 'plan_digest_required' });
  // --plan <digest> without --apply is refused too.
  expect(stopOf(() => flags.command({ write: false, plan: checked.digest }))).toMatchObject({ code: 'plan_without_write' });
  expect([flags.calls(), flags.writes]).toEqual([0, []]);
});

test('migrate-dependencies takes --apply, and the removed --write is an unknown option that runs nothing', () => {
  const root = tmpWorkspace('board-migrate-apply');
  const cli = join(import.meta.dir, '../src/cli/index.ts');
  // The retired option is refused by the CLI parser, before any repository or GitHub read.
  const retired = run(process.execPath, [cli, 'board', 'migrate-dependencies', '--parent', '1', '--write'], root);
  expect(retired.status).toBe(1);
  expect(retired.stdout).toBe('');
  expect(retired.stderr).toContain("unknown option '--write'");
  const help = run(process.execPath, [cli, 'board', 'migrate-dependencies', '--help'], root);
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('--apply');
  expect(help.stdout).not.toContain('--write');
});

test('advisor seat: plain text reaches only the one live advisor terminal of the repository; the read-back withholds key blocks and long lines and redacts the rest', () => {
  const W = ADVISOR_TRANSCRIPT_LINE_WITHHELD;
  const seat = (name: string | null, parent: string | null = '1503', repository = '1186405141') => ({ labels: {
    'repo-harness.repository': repository, ...(parent === null ? {} : { 'repo-harness.parent': parent }), ...(name === null ? {} : { 'repo-harness.seat': name }) } });
  // Refused: the orchestrator, a worker, the advisor of another repository and a terminal without the seat label.
  const refused = { t3: seat('orchestrator'), t4: seat('worker'), t5: seat('advisor', '1503', '987654321'), t6: seat(null),
    'mini-cf/t11': seat('advisor'), 'lab/odd?terminal': seat('advisor') };
  const advisorHc = (terminals: Json, env: Json = {}) => {
    const hc = watchHc({ FAKE_LS: Object.keys(terminals).map(address => ({ address, state: 'live' })), FAKE_TERMINALS: terminals, ...env });
    return { ...hc, scope: { github_repository_id: 1186405141, parent: 1503, host: boardHostPorts(hc.options) } };
  };
  const code = (action: () => unknown) => { try { action(); return 'ok'; } catch (error) { return (error as AdvisorSeatError).code; } };
  const sends = (hc: ReturnType<typeof advisorHc>) => hc.calls().filter(args => args[0] === 'send');

  const absent = advisorHc(refused);
  expect(code(() => sendToAdvisorSeat(absent.scope, 'status?'))).toBe('advisor_seat_absent');
  expect(absent.calls()[0]).toEqual(['ls', '--json', '--label', 'repo-harness.repository=1186405141']);
  expect(sends(absent)).toEqual([]);
  // One advisor per repository (#1780): two live advisors with different parent labels are ambiguous.
  expect(code(() => sendToAdvisorSeat(advisorHc({ ...refused, t9: seat('advisor'), t10: seat('advisor', '1504') }).scope, 'status?'))).toBe('advisor_seat_ambiguous');

  // The advisor carries no parent label, as its start row in herdr-notify.md writes it.
  const one = advisorHc({ ...refused, t9: { ...seat('advisor', null), status: { state: 'working', kind: 'tool' }, turn: 3 } }, {
    FAKE_READ: { text: ['dropped', ...Array.from({ length: 196 }, (_, at) => `l${at}`), 'export GITHUB_TOKEN=ghp_' + 'a'.repeat(36), 'API_KEY=hunter2',
      'Authorization: Bearer abc', 'x'.repeat(5000)].join('\n'), complete: false, why: 'working' },
  });
  // Characters, not UTF-16 units: 4000 emoji are 8000 units.
  for (const text of ['status?', 'line 1\nline 2', 'a'.repeat(4000), '😀'.repeat(4000)]) {
    expect(sendToAdvisorSeat(one.scope, text)).toEqual({ protocol: 1, kind: 'repo-harness.advisor-seat-send', github_repository_id: 1186405141, parent: 1503, terminal: 't9', started: true, turn: 2 });
    expect(sends(one).at(-1)).toEqual(['send', '--json', '--', 't9', text]);
  }
  const before = one.calls().length;
  for (const text of ['', 'a'.repeat(4001), 'a\tb', 'a\rb', 'a\u0007b', 'a\u001bb', 'a\u007fb', 'a\u009bb']) expect(code(() => sendToAdvisorSeat(one.scope, text))).toBe('text_invalid');
  expect(one.calls()).toHaveLength(before);

  const transcript = readAdvisorSeat(one.scope);
  expect(one.calls().at(-1)).toEqual(['read', '--json', '--lines', '200', '--', 't9']);
  expect(transcript).toMatchObject({ terminal: 't9', status: 'working', status_kind: 'tool', turn: 3, complete: false, why: 'working' });
  expect(transcript.lines).toHaveLength(200);
  expect(transcript.lines.slice(0, 2)).toEqual(['l0', 'l1']);
  expect(transcript.lines.slice(-4)).toEqual(['export GITHUB_TOKEN=ghp_[REDACTED]', W, 'Authorization: Bearer [REDACTED]', W]);
  expect(decodeAdvisorSeatTranscript(JSON.parse(JSON.stringify(transcript)))).toEqual(transcript);
  for (const terminal of ['mini-cf/t11', 'lab/odd?terminal', 't1a']) {
    expect(() => decodeAdvisorSeatTranscript({ ...transcript, terminal })).toThrow('advisor seat target is invalid');
  }
  expect(one.calls().filter(args => args[0] === 'get').every(args => !args.at(-1)!.includes('/'))).toBe(true);

  // The read-back order: the last 200 lines, private key blocks withheld, a line over the limit withheld before or after redaction.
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
    ['window start cuts the key', [begin, ...Array.from({ length: 199 }, () => body), end, 'after'], [...Array.from({ length: 199 }, () => W), 'after']],
    ['window end cuts the key', ['before', begin, body], ['before', W, W]],
    ['an open key followed by another key', ['x', begin, 'K1', 'K2', begin, 'K3', end, 'y'], ['x', W, W, W, W, W, W, 'y']],
    ['a line that ends one key and opens another', [`${begin} K ${end} ${begin}`, 'Kz', 'y'], [W, W, W]],
    ['line over the limit', ['a'.repeat(1001), 'a'.repeat(1000)], [W, 'a'.repeat(1000)]],
    ['redaction grows a line over the limit', [`${'a'.repeat(976)} Authorization: Bearer x`, `${'a'.repeat(900)} Authorization: Bearer x`], [W, `${'a'.repeat(900)} Authorization: Bearer [REDACTED]`]],
  ];
  // The projection and the response decoder return the same lines, with no key line.
  for (const [name, input, lines] of cases) {
    const projected = advisorTranscriptLines(input.join('\n'));
    expect([name, projected, decodeAdvisorSeatTranscript({ ...transcript, lines: projected }).lines]).toEqual([name, lines, lines]);
  }
  // Each line alone passes; the joined text holds a whole key.
  for (const lines of [['API_KEY=hunter2'], [begin, body, end], [pgpBegin, body, pgpEnd]]) expect(() => decodeAdvisorSeatTranscript({ ...transcript, lines })).toThrow('advisor seat transcript is invalid');

  // A failed send names the resolved terminal; `hc send` may have run, so it is unconfirmed.
  const failed = advisorHc({ t9: seat('advisor') }, { FAKE_SEND_FAIL: '1' });
  const failure = (action: () => unknown) => { try { action(); return null; } catch (error) { return advisorSeatSendFailure(failed.scope, error as AdvisorSeatError); } };
  expect(failure(() => sendToAdvisorSeat(failed.scope, 'status?'))).toEqual({ protocol: 1, kind: 'repo-harness.advisor-seat-send-failure', github_repository_id: 1186405141, parent: 1503, terminal: 't9', code: 'advisor_send_unconfirmed' });
  expect(failure(() => sendToAdvisorSeat(absent.scope, 'status?'))).toMatchObject({ terminal: null, code: 'advisor_seat_absent' });
  const missing = { github_repository_id: 1186405141, parent: 1503, host: boardHostPorts({ env: { PATH: '/nonexistent' } }) };
  expect([code(() => sendToAdvisorSeat(missing, 'status?')), code(() => readAdvisorSeat(missing))]).toEqual(['hc_unavailable', 'hc_unavailable']);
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
  const terminal = (address: string, cwd: string | null, labels: Record<string, string>, state: 'live' | 'finished' = 'live', seat: string | null = 'worker', status: string | null = 'done') => ({ address, name: null, agent: 'claude-code', state, status,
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
    terminal('t33', dirty, { seat: 'worker', issue: '13' }),
    terminal('t34', cleanOther, { seat: 'worker', issue: '32' }),
    terminal('t35', cleanOther, { seat: 'reviewer', pr: '32' }, 'live', 'reviewer', 'idle'),
    terminal('t36', cleanOther, { seat: 'gatekeeper', pr: '32' }, 'live', 'gatekeeper', 'working'),
    terminal('t37', edited, { seat: 'reviewer', pr: '32' }),
    terminal('t38', main, { seat: 'reviewer', pr: '33' }),
    terminal('t39', cleanOther, { seat: 'reviewer', pr: '32' }),
    terminal('t40', join(edited, 'deleted-sub'), { seat: 'reviewer', pr: '32' }, 'finished'),
    terminal('t41', join(edited, 'deleted-stale-sub'), { seat: 'reviewer', pr: '43' }, 'finished'),
    terminal('t42', autodelAnc, { seat: 'worker', pr: '34' }),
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
    [pane('t1', 'worker', null), pane('t2', 'gatekeeper', null), pane('t12', 'reviewer', null)],
    [pane('t29', 'reviewer', null), pane('t31', 'gatekeeper', 'hc_failed')], state(clean, 'removed', null)]);
  expect('stopped_codegraph_servers' in removed).toBe(false);
  expect('codegraph_stop_failures' in removed).toBe(false);
  expect([existsSync(clean), run('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/clean'], main).status, git(origin, 'branch', '--list', 'feat/clean')])
    .toEqual([false, 1, 'feat/clean']);

  const retained = await closeout(22);
  expect([retained.panes, retained.worktree]).toEqual([
    [pane('t4', 'worker', null), pane('t5', 'reviewer', 'unpushed 1 commit(s) on review/unpushed'), pane('t6', 'worker', 'conflicting_binding pr 99'), pane('t7', 'gatekeeper', 'dirty'),
      pane('t10', 'reviewer', 'other_repository'),
      pane('t13', 'reviewer', 'other_repository'), pane('t14', 'worker', 'conflicting_binding pr 99'), pane('t15', 'reviewer', 'cwd_unknown'),
      pane('t46', 'reviewer', 'foreground_cwd_unknown')],
    state(kept, 'kept', 'a pane of the pull request is kept'),
  ]);
  expect(readFileSync(join(kept, '.ai/harness/active-worktree'), 'utf8')).toBe(`${kept}\n`);

  // A missing worktree proof (a dirty worktree) skips only worktree removal (#4043): clean bound t8 closes while dirty-checkout t33 and the dirty worktree stay kept.
  const dirtyWorktree = await closeout(23);
  expect([dirtyWorktree.panes, dirtyWorktree.worktree]).toEqual([
    [pane('t8', 'reviewer', null), pane('t33', 'worker', 'dirty')],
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
      pane('t34', 'worker', null),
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
      pane('t42', 'worker', null),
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
  expect([refs.panes, refs.worktree]).toEqual([[pane('t20', 'worker', null)], state(refsonly, 'removed', null)]);
  const conflict = await closeout(30);
  expect([conflict.panes, conflict.worktree]).toEqual([[pane('t23', 'worker', null), pane('t22', 'reviewer', 'conflicting_binding pr 99')], state(refsconf, 'kept', 'a pane of the pull request is kept')]);
  // A finished pane whose cwd directory is gone protects no work: closeout removes its record and the worktree goes (#2658).
  rmSync(withdrawnReview, { recursive: true, force: true });
  const lost = await closeout(31);
  expect([lost.panes, lost.worktree]).toEqual([[pane('t28', 'reviewer', null)], state(withdrawn, 'removed', null)]);
  expect(closed).toEqual(['t1', 't2', 't12', 't29', 't4', 't8', 't34', 't35', 't42', 't9', 't11', 't17', 't18', 't20', 't23', 't28']);
});

test('watch window --review: each start or refusal is a log line and an orchestrator message; a failed run is a refusal line', async () => {
  const board = replay();
  const terminals = [{ address: 't3', name: null, agent: null, state: 'live', status: 'idle', status_kind: null, status_msg: null, status_ms: null, turn: 1, branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null }] as BoardTerminalV1[];
  const hc = watchHc({ FAKE_TERMINALS: { t3: {} } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  const runs: Array<(observe: ReviewObserver) => Promise<unknown>> = [
    async observe => { observe({ kind: 'started', pr: 7, seat: 'reviewer', marker_url: 'https://example.test/m' }); observe({ kind: 'refused', pr: 8, reason: 'no worktree' }); },
    async () => undefined,
    async () => { throw new BoardCollectError('another board review run holds the lock'); },
    async () => { throw new Error('seat_not_configured: the reviewer seat has no runtime'); },
    // A start that completed before a later throw stays in the log and the message.
    async observe => { observe({ kind: 'started', pr: 9, seat: 'gatekeeper', marker_url: 'https://example.test/g' }); throw new Error('launch_unknown for the reviewer of PR #9'); },
  ];
  for (const review of runs) {
    await runAttentionWindow({ parent: 1474, deliver: true, review, log_path: logPath, collect: () => ({ ...board, execution: { status: 'observed', terminals } }) as BoardV1, host: hc.host, now: () => REPLAY_NOW, sleep: async () => {} });
  }
  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.filter(record => record.kind === 'review').map(record => [record.pr, record.seat, record.outcome])).toEqual([[7, 'reviewer', 'started'], [8, null, 'refused'], [null, null, 'refused'], [null, null, 'refused'], [9, 'gatekeeper', 'started'], [null, null, 'refused']]);
  expect(hc.calls().filter(args => args[0] === 'send' && args.at(-1)?.includes(' review: ')).map(args => args.at(-1))).toEqual([
    '[rh-attention] #1474 P3 review: PR #7 started on reviewer: https://example.test/m · PR #8 refused: no worktree',
    '[rh-attention] #1474 P3 review: refused: another board review run holds the lock',
    '[rh-attention] #1474 P3 review: refused: seat_not_configured: the reviewer seat has no runtime',
    '[rh-attention] #1474 P3 review: PR #9 started on gatekeeper: https://example.test/g · refused: launch_unknown for the reviewer of PR #9',
  ]);
  // A review message with two lines is one entry: its lines join with ` · `, so no `; ` starts a second entry of the findings form.
  const twoLines = hc.calls().find(args => args[0] === 'send' && args.at(-1)?.includes('P3 review: PR #7'))!.at(-1)!;
  expect(twoLines.slice('[rh-attention] #1474 P3 review: '.length).split(' · ')).toHaveLength(2);
  expect(twoLines).not.toContain('; ');
});

test('watch window --review publishes PASS and sends each result on its completion tick', async () => {
  const baseBoard = replay();
  const hc = watchHc({ FAKE_TERMINALS: { t3: { status: { state: 'working' } } } });
  const start = REPLAY_NOW.getTime();
  const samplePr = baseBoard.pull_requests[0]!;
  const board: BoardV1 = {
    ...baseBoard,
    pull_requests: [
      ...baseBoard.pull_requests,
      { ...samplePr, number: 12, state: 'open', review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } } },
      { ...samplePr, number: 13, state: 'closed', review_records: { status: 'observed', gatekeeper: null, reviewer: null, head: { gatekeeper: false, reviewer: false } } },
      { ...samplePr, number: 14, state: 'open', review_records: { status: 'observed', gatekeeper: new Date(start + 1_000).toISOString(), reviewer: null, head: { gatekeeper: true, reviewer: false } } },
    ],
  };
  let clock = start;
  const reads: string[] = [];
  const published: string[] = [];
  const sent: Array<[number, string]> = [];
  const handled = new Set<string>();
  const ports: ReviewCollectPorts = {
    errorCode: error => error instanceof ReviewPublishError ? error.code : null,
    terminals: () => [
      { address: 't7', pr: 7, seat: 'reviewer', status: 'done', status_ms: start },
      { address: 't8', pr: 8, seat: 'gatekeeper', status: clock === start ? 'working' : 'idle', status_ms: start + REVIEW_COLLECT_TICK_MS },
      { address: 't9', pr: 9, seat: 'gatekeeper', status: 'done', status_ms: clock },
      { address: 't10', pr: 10, seat: 'gatekeeper', status: 'done', status_ms: clock },
      { address: 't11', pr: 11, seat: 'gatekeeper', status: 'done', status_ms: start },
      { address: 't12', pr: 12, seat: 'gatekeeper', status: clock === start ? 'error' : 'done', status_ms: clock === start ? start : start + REVIEW_COLLECT_TICK_MS },
      // Closed PR (#13) and open PR with a newer review record (#14) share A3's finished predicate and emit no seat_stuck notice.
      { address: 't13', pr: 13, seat: 'gatekeeper', status: 'error', status_ms: start },
      { address: 't14', pr: 14, seat: 'gatekeeper', status: 'error', status_ms: start },
    ],
    read: (address, pr) => {
      reads.push(address);
      if (pr === 11) throw new ReviewPublishError('review_receipt_invalid', 'no receipt', 2);
      return { receipt: pr === 8
        ? { verdict: 'FAIL', findings: [{ severity: 'P1' }, { severity: 'P2' }] }
        : { verdict: 'PASS', findings: [] } };
    },
    publish: async (address, pr) => {
      await Bun.sleep(1);
      published.push(address);
      if (pr === 9) {
        expect(sent[0]?.[1]).toContain('PR #7 reviewer PASS published');
        throw new ReviewPublishError('review_publish_partial', 'partial publication', 5);
      }
      if (pr === 10) throw new ReviewPublishError('review_publish_unknown', 'unknown publication', 5);
      return { record_url: 'https://example.test/record' };
    },
  };
  const input = {
    parent: 1474, deliver: true, log_path: attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root }),
    collect: () => {
      if (clock === start) expect(published).toEqual(['t7', 't9', 't10']);
      return board;
    },
    review_collect: (observed?: Pick<BoardV1, 'pull_requests'> | null) => ({ orchestrators: ['t3'], lines: collectFinishedReviews(ports, handled, observed) }),
    host: { ...hc.host, send: (address: string, text: string, route: 'orchestrator' | 'advisor') => {
      if (text.startsWith('[rh-attention] #1474 P1 review:')) sent.push([clock - start, text]);
      return hc.host.send(address, text, route);
    } }, now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; },
  };
  await runAttentionWindow(input);
  await runAttentionWindow(input);
  expect(reads).toEqual(['t7', 't9', 't10', 't11', 't8', 't12']);
  expect(published).toEqual(['t7', 't9', 't10', 't12']);
  expect(sent).toEqual([
    [0, '[rh-attention] #1474 P1 review: PR #7 reviewer PASS published; run rh board merge'],
    [0, '[rh-attention] #1474 P1 review: PR #9 gatekeeper refused: review_publish_partial'],
    [0, '[rh-attention] #1474 P1 review: PR #10 gatekeeper refused: review_publish_unknown'],
    [0, '[rh-attention] #1474 P1 review: PR #11 gatekeeper refused: review_receipt_invalid'],
    [0, '[rh-attention] #1474 P1 review: PR #12 gatekeeper entered error on t12; inspect pane and recover or release'],
    [REVIEW_COLLECT_TICK_MS, '[rh-attention] #1474 P1 review: PR #8 gatekeeper FAIL held on t8: 1 blocking; challenge once or run rh review collect'],
    [REVIEW_COLLECT_TICK_MS, '[rh-attention] #1474 P1 review: PR #12 gatekeeper PASS published; run rh board merge'],
  ]);

  const stop = new AbortController();
  const beforeClose = { reads: reads.length, sent: sent.length };
  const closing = runAttentionWindow({
    ...input, signal: stop.signal,
    review_collect: () => ({
      orchestrators: ['t3'],
      lines: collectFinishedReviews({
        ...ports,
        publish: async () => {
          stop.abort();
          throw new ReviewPublishError('review_publish_partial', 'watch stopped after claim', 5);
        },
      }, new Set()),
    }),
  });
  await expect(closing).rejects.toBe(stop.signal.reason);
  expect(reads.slice(beforeClose.reads)).toEqual(['t7']);
  expect(sent).toHaveLength(beforeClose.sent);
  const logged = readFileSync(input.log_path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(logged.at(-1)).toMatchObject({ kind: 'review_collect', line: { kind: 'refused', pr: 7, error: 'review_publish_partial' } });
});

test('watch window --review: the message to a blocked orchestrator waits for it and is sent once after it stops being blocked', async () => {
  const board = replay();
  const terminals = [{ address: 't3', name: null, agent: null, state: 'live', status: 'blocked', status_kind: null, status_msg: null, status_ms: null, turn: 1, branch: null, seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null }] as BoardTerminalV1[];
  const hc = watchHc({ FAKE_TERMINALS: { t3: { status: { state: 'blocked' } } },
    FAKE_WAITS: { t3: { ended: true, reason: 'status', status: 'idle', exit_code: null, signal: null, children: [] } } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: hc.root });
  await runAttentionWindow({ parent: 1474, deliver: true, log_path: logPath, collect: () => ({ ...board, execution: { status: 'observed', terminals } }) as BoardV1, host: hc.host, now: () => REPLAY_NOW, sleep: async () => {},
    review: async observe => { observe({ kind: 'started', pr: 7, seat: 'reviewer', marker_url: 'https://example.test/m' }); } });
  // The findings of the replay board also wait for t3; the review message is sent once, after the first wait.
  const calls = hc.calls().filter(args => args[0] === 'wait' || (args[0] === 'send' && args.at(-1)?.includes(' review: ')));
  expect(calls.map(args => args[0]).filter(name => name === 'send')).toHaveLength(1);
  expect(calls[0]![0]).toBe('wait');
  const sent = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => record.kind === 'send' && record.rules.includes('review'));
  expect(sent.map(record => [record.terminal, record.outcome])).toEqual([['t3', 'sent']]);
});

test('watcher ticks share one locked board read for findings and review starts, and standalone runReview reads its own board (#3893, #3900)', async () => {
  const createFixture = (cross = false) => {
    let reviewHead = '';
    const base = (cross ? crossRepositoryInput : replayInput)({
      profile: 'cloud',
      policy: POLICY_ON,
      parent: (data) => {
        const block = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1479], holds: [], seat_limits: { worker: 4 } };
        data.repository.issue.comments.nodes.push(comment(`repo-harness plan\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\``, '2026-11-02T22:00:00Z'));
        issueNode(data, 1475).labels.nodes.push({ name: 'tier:high' });
        // Two seats start only on a dual head (#3885): `DUAL_PATH` makes #1491 one.
        issueNode(data, 1475).body += `\n\nAlso changes \`${DUAL_PATH}\`.\n`;
      },
      owners: (results) => { results.push({ path: DUAL_PATH, matched: false, ambiguous: false, owningCapabilityId: null }); },
      pulls: (data) => {
        reviewHead = data.repository.pr1491.headRefOid;
        data.repository.pr1491.comments.nodes = [];
        data.repository.pr1491.files.nodes.push({ path: DUAL_PATH, additions: 1, deletions: 0 });
        data.repository.pr1491.files.totalCount += 1;
      },
    });
    const calls: string[][] = [];
    const markers: { html_url: string; created_at: string; author_association: 'OWNER'; body: string }[] = [];
    const gh_runner: NonNullable<BoardCollectInput['gh_runner']> = (args) => {
      calls.push([...args]);
      if (args.includes('repos/{owner}/{repo}/issues/1491/comments?per_page=20&page=1')) {
        return { status: 0, stdout: JSON.stringify(markers) };
      }
      if (args.includes('repos/{owner}/{repo}/pulls/1491')) return { status: 0, stdout: JSON.stringify({ body: 'Closes #1475' }) };
      if (args.includes('repos/{owner}/{repo}/issues/1475')) return { status: 0, stdout: JSON.stringify({ title: 'Issue 1475', body: 'Scope' }) };
      if (args[0] === 'pr' && args[1] === 'comment' && args[2] === '1491') return { status: 0, stdout: 'https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-99\n' };
      return base.gh_runner!(args);
    };
    const env: NodeJS.ProcessEnv = { HOME: base.env!.HOME, REPO_HARNESS_HOME: base.repo_root, PATH: base.repo_root };
    const placed: unknown[] = [];
    const ports = {
      probeSeatPool: () => [
        { id: 'pi', installation: 'available', sign_in: 'not_checked', models: 'not_checked', listed: [], piProviders: { magpie: 'available' } },
        { id: 'claude', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
        { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] },
      ] as const,
      worktree: () => ({ path: base.repo_root }),
      writeReviewInputFile: (worktreePath: string, pr: number, round: number) => join(worktreePath, `${pr}-${round}.md`),
      resolveSpace: () => ({ id: 's1', tabs: [] }),
      placePane: (placement: unknown) => { placed.push(placement); },
      claudeRepositoryRefusal: () => null,
    };
    const launch: Parameters<typeof runReview>[0]['launch'] = async (_seat, _labels, _cwd, route) => {
      if (route.id === null) throw new Error('Expected an available review route');
      return { argv: [route.seat.runtime], tab: 'review', runtime: route.seat.runtime };
    };
    return { base, calls, gh_runner, env, placed, ports, launch, markers };
  };

  // 1. Attention watcher window with --review: one board read, taken after the review lock, released before window wait.
  const watched = createFixture();
  const hc = watchHc({ FAKE_TERMINALS: { t3: {} } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: watched.base.repo_root });
  const lockPath = join(watched.base.repo_root, 'board', 'review-start-1186405141.lock');
  const sources = createKeyedSources();
  let lockHeldDuringCollect = false;
  let lockHeldDuringSleep = true;
  let collectCount = 0;
  let board!: BoardV1;
  const review = reviewRunner({ deliver: true }, 1474, watched.base.host, {
    repo_root: watched.base.repo_root,
    gh_runner: watched.gh_runner,
    readiness: watched.base.readiness,
    archctx: watched.base.archctx,
    now: watched.base.now,
    env: watched.env,
    launch: watched.launch,
    ports: watched.ports,
  });
  const input: Parameters<typeof runAttentionWindow>[0] = {
    parent: 1474,
    repository_id: 1186405141,
    deliver: true,
    log_path: logPath,
    env: watched.env,
    host: hc.host,
    now: () => REPLAY_NOW,
    sleep: async () => { lockHeldDuringSleep = existsSync(lockPath); },
    collect: () => {
      collectCount += 1;
      lockHeldDuringCollect = existsSync(lockPath);
      board = collectBoardThrough({ ...watched.base, gh_runner: watched.gh_runner }, sources);
      return board;
    },
    review: (observe, lockedBoard) => {
      expect(lockedBoard.board).toBe(board);
      return review(observe, lockedBoard);
    },
  };
  const sent = await runAttentionWindow(input);
  expect(collectCount).toBe(1);
  expect(lockHeldDuringCollect).toBe(true);
  expect(lockHeldDuringSleep).toBe(false);
  expect(existsSync(lockPath)).toBe(false);
  expect(watched.placed).toHaveLength(2);
  expect(watched.calls.filter(args => args.includes('repos/{owner}/{repo}'))).toHaveLength(1);
  expect(watched.calls.filter(args => args.includes('repos/Ancienttwo/repo-harness/issues/1474'))).toHaveLength(1);
  expect(watched.calls.filter(args => args.some(arg => arg.startsWith('repos/Ancienttwo/repo-harness/issues/1474/sub_issues?')))).toHaveLength(1);
  expect(watched.calls.filter(args => args.includes('repos/Ancienttwo/repo-harness/branches/main/protection'))).toHaveLength(1);
  expect(watched.calls.filter(args => args[0] === 'pr' && args[1] === 'comment' && args[2] === '1491')).toHaveLength(2);
  const records = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  expect(records.filter(record => record.kind === 'finding')).not.toHaveLength(0);
  expect(records.filter(record => record.kind === 'review')).toMatchObject([
    { pr: 1491, seat: 'gatekeeper', outcome: 'started' },
    { pr: 1491, seat: 'reviewer', outcome: 'started' },
  ]);

  // GitHub returns the start markers on the next wake for the same PR head.
  const head = board.pull_requests.find(pr => pr.number === 1491)!.head_sha;
  for (const [index, seat] of ['gatekeeper', 'reviewer'].entries()) {
    watched.markers.push({
      html_url: `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${99 + index}`,
      created_at: REPLAY_NOW.toISOString(),
      author_association: 'OWNER',
      body: `repo-harness review start\nSubject: ${head}\nSeat: ${seat}\nRound: 1\nPR: #1491\nReading: full review`,
    });
  }
  const sends = hc.calls().filter(args => args[0] === 'send');
  expect(sends.some(args => args.at(-1)?.includes('P3 review: PR #1491 started'))).toBe(true);
  await runAttentionWindow({ ...input, previous: board, sent });
  expect(collectCount).toBe(2);
  expect(watched.placed).toHaveLength(2);
  expect(watched.calls.filter(args => args[0] === 'pr' && args[1] === 'comment' && args[2] === '1491')).toHaveLength(2);
  expect(hc.calls().filter(args => args[0] === 'send')).toEqual(sends);

  await expect(runAttentionWindow({ ...input, repository_id: undefined, log_path: join(watched.base.repo_root, 'unscoped.jsonl') }))
    .rejects.toThrow('attention review needs a repository id');
  expect(collectCount).toBe(2);

  // Standalone runReview (`rh board review --parent 1474`) still acquires the lock and reads the board itself.
  const standalone = createFixture();
  const result = await runReview({
    ...standalone.base,
    gh_runner: standalone.gh_runner,
    dry_run: false,
    env: standalone.env,
    launch: standalone.launch,
    ports: standalone.ports,
  });
  expect(result.started).toEqual([
    { pr: 1491, seat: 'gatekeeper', marker_url: 'https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-99' },
    { pr: 1491, seat: 'reviewer', marker_url: 'https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-99' },
  ]);
  expect(standalone.calls.filter(args => args.includes('repos/Ancienttwo/repo-harness/issues/1474'))).toHaveLength(1);
  expect(standalone.calls.filter(args => args.some(arg => arg.startsWith('repos/Ancienttwo/repo-harness/issues/1474/sub_issues?')))).toHaveLength(1);

  // `rh board review --parent aimpact-inc/byok-sdk#1474` from the board repository starts the same seats on the same head (#4267).
  const cross = createFixture(true);
  const crossResult = await runReview({ ...cross.base, gh_runner: cross.gh_runner, dry_run: false, env: cross.env, launch: cross.launch, ports: cross.ports });
  expect(crossResult.started).toEqual(result.started);
  expect(cross.calls.filter(args => args.includes(`repos/${CROSS_PARENT_REPOSITORY}/issues/1474`))).toHaveLength(1);
  expect(cross.calls.filter(args => args.some(arg => arg.includes(FOREIGN_REPOSITORY)))).toEqual([]);
  await expect(runReview({ ...cross.base, gh_runner: cross.gh_runner, dry_run: true, pr: 9999, env: cross.env, launch: cross.launch, ports: cross.ports }))
    .rejects.toThrow(`#9999 is not a pull request of ${CROSS_PARENT_REPOSITORY}#1474`);
});

test('review lock contention keeps attention running without unlocked review starts and rejects released lock holds (#3893)', async () => {
  const base = replayInput({});
  const env: NodeJS.ProcessEnv = { HOME: base.repo_root, REPO_HARNESS_HOME: base.repo_root, PATH: base.repo_root };
  const hc = watchHc({ FAKE_TERMINALS: { t3: {} } });
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: base.repo_root });
  const board = collectBoard(base);
  let collectCount = 0;
  let reviewCalled = false;
  let releasedHold!: ReviewLockHold;

  await withReviewLock('1186405141', async (lock) => {
    releasedHold = lock;
    await runAttentionWindow({
      parent: 1474,
      repository_id: 1186405141,
      deliver: true,
      log_path: logPath,
      env,
      host: hc.host,
      now: () => REPLAY_NOW,
      sleep: async () => {},
      collect: () => { collectCount += 1; return board; },
      review: async () => { reviewCalled = true; },
    });
    // Standalone runReview also refuses under the held lock without reading the board.
    const ghCalls: string[][] = [];
    await expect(runReview({
      ...base,
      gh_runner: (args) => { ghCalls.push([...args]); return base.gh_runner!(args); },
      dry_run: true,
      env,
      launch: async () => ({ argv: ['codex'], tab: 'review', runtime: 'codex' as const }),
    })).rejects.toThrow('another board review run holds the lock of this repository; nothing was started');
    expect(ghCalls.filter(args => args.includes('repos/Ancienttwo/repo-harness/issues/1474'))).toHaveLength(0);
  }, env);

  expect(collectCount).toBe(1);
  expect(reviewCalled).toBe(false);
  const reviewLogs = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => record.kind === 'review');
  expect(reviewLogs).toMatchObject([{ pr: null, seat: null, outcome: 'refused', detail: 'another board review run holds the lock of this repository; nothing was started' }]);

  // A released lock hold cannot be reused to pass a pre-read board into runReview.
  await expect(runReview({
    ...base,
    dry_run: true,
    env,
    locked_board: { board, lock: releasedHold },
    launch: async () => ({ argv: ['codex'], tab: 'review', runtime: 'codex' as const }),
  })).rejects.toThrow('review lock was released before the review run completed');
});

describe('rule R7', () => {
  const recorded = replay();
  const at = recorded.observed_at;
  const plan = (order: number[], holds: number[] = [], worker = 3) => ({ status: 'observed', comment_url: 'https://github.com/plan', created_at: at, revision: 1,
    block: { protocol: 3, kind: 'repo-harness.plan', merge_order: order, holds: holds.map(issue => ({ issue, reason: 'held' })), seat_limits: { worker } } }) as const;
  const skipped = (board: BoardV1, id: BoardRuleId) => evaluateBoardAttention(board).unevaluated.filter(entry => entry.rule === id).map(entry => [entry.reason, entry.subject]);

  test('R7 fires on an accepted pull request behind a held entry, not behind an open entry that is not held', () => {
    const accepted = { status: 'accepted', via: 'record', accepted_at: at, evidence_url: 'https://github.com/acceptance' } as const;
    const board = (holds: number[]): BoardV1 => ({ ...recorded, acceptance_merge: 'on', plan: plan([1477, 1479], holds),
      pull_requests: recorded.pull_requests.map(pr => (pr.number === 1494 ? { ...pr, is_draft: false, acceptance: accepted } : pr)) });
    const r7 = (value: BoardV1) => evaluateBoardAttention(value).findings.filter(finding => finding.rule === 'R7').map(finding => finding.message);
    expect(r7(board([1477]))).toEqual(['#1494 is accepted and waits behind held #1477 in merge_order; move #1477 to the tail']);
    expect(r7(board([]))).toEqual([]);
    const off = { ...board([]), items: recorded.items.filter(item => item.number !== 1477) };
    expect(skipped(off, 'R7')).toEqual([['item_off_board', '#1477']]);
    expect(r7({ ...off, plan: plan([1477, 1479], [1477]) })).toEqual([]);
    const itemHold = { ...board([]), items: recorded.items.map(item => (item.number === 1477 ? { ...item, merge_hold: { status: 'held', holds: [{ comment_url: 'https://github.com/hold', issues: null }] } as const } : item)) };
    expect(r7(itemHold)).toEqual(['#1494 is accepted and waits behind held #1477 in merge_order; move #1477 to the tail']);
    // A closed issue that the pull request refs in a later unit does not move it behind the held unit.
    const refsClosed: BoardV1 = { ...board([1477]), plan: plan([1475, 1479, 1477, 1476], [1477]),
      items: recorded.items.map(item => (item.number === 1476 ? { ...item, state: 'closed' as const } : item)),
      pull_requests: board([1477]).pull_requests.map(pr => (pr.number === 1494 ? { ...pr, refs: [...pr.refs, 1476] } : pr)) };
    expect(boardMergeDecisions(refsClosed).find(decision => decision.pr === 1494)).toMatchObject({ reason: 'merge_order', detail: 'earlier in merge_order and not closed: #1475' });
    expect(r7(refsClosed)).toEqual([]);
  });

  test('R8 fires with route advisor for >= 2 unblocked unclaimed single-issue units sharing module and tier bucket', () => {
    const baseItem = recorded.items.find(item => item.number === 1477)!;
    const item = (number: number, labels: readonly string[], overrides: Partial<BoardItemV1> = {}): BoardItemV1 => ({
      ...baseItem,
      number,
      state: 'open',
      labels,
      tier: labels.includes('tier:high') ? 'high' : labels.includes('tier:low') ? 'low' : 'medium',
      claim: { status: 'none' },
      blocked_by: [],
      merge_hold: { status: 'none' },
      ...overrides,
    });
    const r8Board: BoardV1 = {
      ...recorded,
      plan: {
        status: 'observed',
        comment_url: 'https://github.com/plan',
        created_at: at,
        revision: 1,
        block: { protocol: 3, kind: 'repo-harness.plan', merge_order: [1477, 1478, [1481, 1482], 1483, 1475, 1476], holds: [], seat_limits: { worker: 3 } },
      },
      items: [
        item(1477, ['module:organization/board', 'tier:low']),
        item(1478, ['module:organization/board', 'tier:medium']),
        item(1481, ['module:organization/board', 'tier:medium']),
        item(1482, ['module:organization/board', 'tier:medium']),
        // Claimed, externally blocked, and high-tier singletons must stay excluded from the standard bundle finding.
        item(1483, ['module:organization/board', 'tier:medium'], { claim: { status: 'active', url: 'u', created_at: at, role: 'writer', bundle: null, branch: null } }),
        item(1475, ['module:organization/board', 'tier:medium'], { blocked_by: [{ number: 999, state: 'open' }] }),
        item(1476, ['module:organization/board', 'tier:high']),
      ],
    };
    const r8Findings = evaluateBoardAttention(r8Board).findings.filter(finding => finding.rule === 'R8');
    expect(r8Findings).toHaveLength(1);
    expect(r8Findings[0]).toMatchObject({ rule: 'R8', priority: 'P2', route: 'advisor', issues: [1477, 1478] });
  });

  test('R9 emits for >= 2 accepted, check-passing, disjoint same-base PRs without holds; excludes overlaps and skips files_unavailable', () => {
    const basePr = recorded.pull_requests.find(pr => pr.number === 1491)!;
    const readyPr = (number: number, files: readonly string[] | null, overrides: Partial<BoardPullRequestV1> = {}): BoardPullRequestV1 => ({
      ...basePr,
      number,
      state: 'open',
      is_draft: false,
      base_ref: 'main',
      closes: [1475],
      refs: [],
      files,
      required_check: { status: 'success', completed_at: at, contexts: [{ name: 'Required / CI', status: 'success' }] },
      acceptance: { status: 'accepted', via: 'record', accepted_at: at, evidence_url: 'https://github.com/acceptance' },
      merge_hold: { status: 'none' },
      ...overrides,
    });
    const boardWith = (pull_requests: BoardPullRequestV1[]): BoardV1 => ({ ...recorded, pull_requests });

    // >= 2 disjoint accepted same-base PRs emit R9 directing sequential direct merge with no batch/* branch.
    const disjoint = evaluateBoardAttention(boardWith([
      readyPr(2001, ['src/a.ts'], { closes: [1475] }),
      readyPr(2002, ['src/b.ts'], { closes: [1476] }),
      readyPr(2003, ['src/a.ts', 'src/c.ts'], { closes: [1477] }), // overlaps #2001 -> deterministically excluded
      readyPr(2004, null, { closes: [1478] }), // files_unavailable -> skipped and excluded
      readyPr(2005, ['src/d.ts'], { is_draft: true }),
      readyPr(2006, ['src/e.ts'], { required_check: { status: 'failure', completed_at: at, contexts: [{ name: 'Required / CI', status: 'failure' }] } }),
      readyPr(2007, ['src/f.ts'], { merge_hold: { status: 'held', holds: [{ comment_url: 'https://github.com/hold', issues: null }] } }),
      readyPr(2008, ['src/g.ts'], { base_ref: 'release/1.0' }),
      readyPr(2009, [], { closes: [1479] }),
    ]));
    const r9Findings = disjoint.findings.filter(finding => finding.rule === 'R9');
    expect(r9Findings).toHaveLength(1);
    expect(r9Findings[0]).toMatchObject({ rule: 'R9', priority: 'P2', route: 'advisor', pull_requests: [2001, 2002], issues: [1475, 1476] });
    expect(r9Findings[0]!.message).toContain('merge sequentially in plan merge order');
    expect(r9Findings[0]!.message).toContain('rh board merge');
    expect(r9Findings[0]!.message).toContain('rh publication merge');
    expect(r9Findings[0]!.message).toContain('no integration branch, no new PR, and no new CI run');
    expect(r9Findings[0]!.message).not.toContain('batch/*');
    expect(disjoint.unevaluated.filter(entry => entry.rule === 'R9').map(entry => [entry.reason, entry.subject])).toEqual([['files_unavailable', '#2004']]);

    // Older overlapping PR {a.ts, b.ts} must not hide a later disjoint pair {a.ts} + {b.ts}, and greedy extension adds {c.ts}.
    const olderOverlap = evaluateBoardAttention(boardWith([
      readyPr(2020, ['src/a.ts', 'src/b.ts'], { closes: [1475] }),
      readyPr(2021, ['src/a.ts'], { closes: [1476] }),
      readyPr(2022, ['src/b.ts'], { closes: [1477] }),
    ]));
    expect(olderOverlap.findings.filter(finding => finding.rule === 'R9'))
      .toMatchObject([{ rule: 'R9', route: 'advisor', pull_requests: [2021, 2022], issues: [1476, 1477] }]);

    const extendedSeed = evaluateBoardAttention(boardWith([
      readyPr(2030, ['src/a.ts', 'src/b.ts', 'src/c.ts'], { closes: [1475] }),
      readyPr(2031, ['src/a.ts'], { closes: [1476] }),
      readyPr(2032, ['src/b.ts'], { closes: [1477] }),
      readyPr(2033, ['src/c.ts'], { closes: [1478] }),
    ]));
    expect(extendedSeed.findings.filter(finding => finding.rule === 'R9'))
      .toMatchObject([{ rule: 'R9', route: 'advisor', pull_requests: [2031, 2032, 2033], issues: [1476, 1477, 1478] }]);

    // Path-component prefix conflict (file vs directory: docs/topic vs docs/topic/chapter.md) is excluded in both seeding and extension,
    // while sibling prefixes (docs/topic vs docs/topic2/chapter.md) and sibling files (docs/topic/a.md vs docs/topic/b.md) stay disjoint.
    const prefixConflictPair = evaluateBoardAttention(boardWith([
      readyPr(2040, ['docs/topic'], { closes: [1475] }),
      readyPr(2041, ['docs/topic/chapter.md'], { closes: [1476] }),
    ]));
    expect(prefixConflictPair.findings.filter(finding => finding.rule === 'R9')).toEqual([]);

    const prefixConflictExtend = evaluateBoardAttention(boardWith([
      readyPr(2042, ['docs/topic/chapter.md'], { closes: [1475] }),
      readyPr(2043, ['src/independent.ts'], { closes: [1476] }),
      readyPr(2044, ['docs/topic'], { closes: [1477] }), // prefix conflict with #2042 -> excluded on extension
      readyPr(2045, ['docs/topic2/chapter.md'], { closes: [1478] }), // sibling prefix -> allowed
      readyPr(2046, ['docs/topic/other.md'], { closes: [1479] }), // sibling file in same dir -> allowed
    ]));
    expect(prefixConflictExtend.findings.filter(finding => finding.rule === 'R9'))
      .toMatchObject([{ rule: 'R9', route: 'advisor', pull_requests: [2042, 2043, 2045, 2046], issues: [1475, 1476, 1478, 1479] }]);

    // Negative: pairwise-overlapping PRs alone do not combine into R9.
    const overlapOnly = evaluateBoardAttention(boardWith([
      readyPr(2010, ['src/shared.ts']),
      readyPr(2011, ['src/shared.ts', 'src/other.ts']),
      readyPr(2012, ['src/shared.ts', 'src/other.ts']),
    ]));
    expect(overlapOnly.findings.filter(finding => finding.rule === 'R9')).toEqual([]);
  });
});

describe('board required check: the contexts come from the base protection (#2264)', () => {
  const renamed = (data: Json) => {
    for (const check of data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) if (check.name === 'Required / CI') check.name = 'Build';
  };
  const build = (base: string) => ({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: base === 'main' ? ['Build'] : ['Required / CI'] } }) });

  test('a base that requires one context with another name and a passed run gives success and no required_check merge reason', () => {
    const board = replay(mergeReplay({ pulls: renamed }, { protection: build }));
    expect(board.pull_requests.find(pr => pr.number === 1491)!.required_check).toMatchObject({ status: 'success' });
    expect(mergeReason({ pulls: renamed }, { protection: build })).toBe('eligible');
  });

  test('the check joins every required context: each name keeps the reports that gh pr checks keeps, and the merge detail names each context that is not success', () => {
    const two = (base: string) => ({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: base === 'main' ? ['Required / CI', 'Lint'] : ['Required / CI'] } }) });
    // A check run of `Lint` started at minute `at`, completed one minute later; a commit status of `Lint` created at minute `at`.
    const time = (minute: number) => `2026-11-02T21:${String(minute).padStart(2, '0')}:00Z`;
    const run = (conclusion: string | null, at: number, workflow = 'CI', event = 'pull_request', runName?: string) => ({ name: 'Lint', status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion,
      startedAt: time(at), completedAt: conclusion === null ? null : time(at + 1), detailsUrl: null, checkSuite: { workflowRun: { event, runName, workflow: { name: workflow } } } });
    const status = (state: string, at: number) => ({ context: 'Lint', state, targetUrl: null, createdAt: time(at) });
    const lint = (reports: readonly Json[]) => (data: Json) => { data.repository.pr1491.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push(...reports); };
    const decision = (reports: readonly Json[]) => boardMergeDecisions(replay(mergeReplay({ pulls: lint(reports) }, { protection: two }))).find(entry => entry.pr === 1491)!;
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
    expect(cases.map(([reports]) => decision(reports)).map(entry => (entry.eligible ? 'eligible' : entry.detail))).toEqual(cases.map(([, expected]) => expected));
    const failed = replay(mergeReplay({ pulls: lint([run('FAILURE', 19)]) }, { protection: two })).pull_requests.find(pr => pr.number === 1491)!.required_check;
    expect(failed).toMatchObject({ status: 'failure', completed_at: '2026-11-02T21:20:00Z', contexts: [{ name: 'Required / CI', status: 'success' }, { name: 'Lint', status: 'failure' }] });
  });

  test('a failed protection read or a base with no context list is unavailable, with no default name', () => {
    const protection = (answer: GhAnswer) => () => answer;
    const check = (answer: GhAnswer) => replay(mergeReplay({}, { protection: protection(answer) })).pull_requests.find(pr => pr.number === 1491)!.required_check;
    expect(check({ status: 1, stdout: '{"message":"Branch not protected","status":"404"}', stderr: 'gh: Branch not protected (HTTP 404)' }))
      .toEqual({ status: 'unavailable', reason: 'gh api --hostname failed: gh: Branch not protected (HTTP 404)' });
    const enobufs = { status: null, stdout: '', error: Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' }) } as unknown as GhAnswer;
    expect(check(enobufs)).toEqual({ status: 'unavailable', reason: `gh api --hostname printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit` });
    expect(check({ status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: [] } }) }))
      .toEqual({ status: 'unavailable', reason: 'the protection of main requires no status check context list' });
    const decision = boardMergeDecisions(replay(mergeReplay({}, { protection: protection({ status: 0, stdout: '{}' }) }))).find(entry => entry.pr === 1491)!;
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
  const seat = { kind: 'seat.lifecycle', seat: 'worker', terminal: 't9', issues: [1479], pr: null, model: null, duration_ms: null, transcript_path: null };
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
      { metric: 'seat_duration_ms', value: 3_600_000, pr: null, seat: 'worker', error_codes: [], comment_ids: [], run_ids: [], transcript_paths: ['/tmp/retro/session.jsonl'] },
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

describe('board reap (#3738)', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  const OLD_STATUS = NOW - A13_IDLE_MS - 1_000;

  const seatRead = (
    address: string,
    overrides: Partial<BoardSeatTerminalReadV1> = {},
  ): BoardSeatTerminalReadV1 => ({
    address, name: `rh-${address}`, agent: 'claude', state: 'live', status: 'done', status_kind: null, status_msg: null,
    status_ms: OLD_STATUS, turn: 2, cwd: '/Users/dev', foreground_cwd: '/private/tmp/demo-wt-3738-gone',
    where: 'demo / #3738', agent_pid: 99, labels: { seat: 'worker', issue: '3738' }, ...overrides,
  });

  const pureInput = (overrides: Partial<BoardReapSeatInputV1> = {}): BoardReapSeatInputV1 => ({
    terminal: seatRead('t1'),
    now_ms: NOW,
    caller_terminal: 't0',
    worktrees: { status: 'observed', primary: '/Users/dev/Projects/demo', linked: [], slugs: [] },
    foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-3738-gone', slug: '3738-gone', root_state: 'missing' },
    launch_cwd: { status: 'observed', in_worktree_root: false, in_primary_checkout: false, in_other_existing_checkout: false },
    children: { status: 'observed', has_live_child: false },
    ...overrides,
  });

  test('pure selection rule selects bound missing managed worktrees and keeps every negative rule branch', () => {
    // Positive: worker launched in home with issue label binding; worker launched in primary with issue label binding; review seat launched in missing root.
    expect(evaluateReapSeat(pureInput())).toEqual({
      address: 't1', seat: 'worker', issue: 3738, selected: true, binding: 'issue_label',
      worktree_root: '/private/tmp/demo-wt-3738-gone', slug: '3738-gone', reason: null,
    });
    expect(evaluateReapSeat(pureInput({
      terminal: seatRead('t2', { status: 'idle', labels: { seat: 'worker-deep', issue: '3738' } }),
      launch_cwd: { status: 'observed', in_worktree_root: false, in_primary_checkout: true, in_other_existing_checkout: false },
    }))).toMatchObject({ selected: true, binding: 'issue_label', reason: null });
    expect(evaluateReapSeat(pureInput({
      terminal: seatRead('t3', { status: 'idle', labels: { seat: 'reviewer', pr: '42' } }),
      launch_cwd: { status: 'observed', in_worktree_root: true, in_primary_checkout: false, in_other_existing_checkout: false },
    }))).toMatchObject({ selected: true, binding: 'launch_cwd', issue: null, reason: null });
    // Positive (#4043): finished seat whose bound PR is merged is reapable even when its worktree still exists or sits outside the managed root.
    expect(evaluateReapSeat(pureInput({
      terminal: seatRead('t4', { status: 'done', labels: { seat: 'reviewer', pr: '42' } }),
      foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-42-live', slug: '42-live', root_state: 'exists' },
      merged_pr: { status: 'merged', pr: 42, checkout_safe: true },
    }))).toEqual({
      address: 't4', seat: 'reviewer', issue: null, selected: true, binding: 'merged_pr',
      worktree_root: '/private/tmp/demo-wt-42-live', slug: '42-live', reason: null,
    });
    expect(evaluateReapSeat(pureInput({
      terminal: seatRead('t5', { status: 'idle', labels: { seat: 'worker', issue: '10', pr: '42' } }),
      foreground: { status: 'outside_managed_worktree' },
      merged_pr: { status: 'merged', pr: 42, checkout_safe: true },
    }))).toEqual({
      address: 't5', seat: 'worker', issue: 10, selected: true, binding: 'merged_pr',
      worktree_root: null, slug: null, reason: null,
    });
    // Positive (#4043): issue-only shell idle at prompt (status null + foreground_is_shell + zero child processes) whose issue closed via a merged PR is reapable.
    expect(evaluateReapSeat(pureInput({
      terminal: seatRead('t6', { status: null, foreground_is_shell: true, labels: { seat: 'worker-deep', issue: '3958' } }),
      foreground: { status: 'outside_managed_worktree' },
      shell_children: { status: 'observed', has_child_process: false },
      merged_pr: { status: 'merged', pr: 3998, issue: 3958, checkout_safe: true },
    }))).toEqual({
      address: 't6', seat: 'worker-deep', issue: 3958, selected: true, binding: 'merged_pr',
      worktree_root: null, slug: null, reason: null,
    });

    // Negative: one case per rule branch.
    const negatives: ReadonlyArray<readonly [string, Partial<BoardReapSeatInputV1>, string]> = [
      ['caller terminal', { caller_terminal: 't1' }, 'caller_terminal'],
      ['no seat label', { terminal: seatRead('t1', { labels: {} }) }, 'seat_label_missing'],
      ['orchestrator seat', { terminal: seatRead('t1', { labels: { seat: 'orchestrator' } }) }, 'seat_not_reapable'],
      ['advisor seat', { terminal: seatRead('t1', { labels: { seat: 'advisor' } }) }, 'seat_not_reapable'],
      ['council seat', { terminal: seatRead('t1', { labels: { seat: 'council' } }) }, 'seat_not_reapable'],
      ['invalid issue label', { terminal: seatRead('t1', { labels: { seat: 'worker', issue: 'abc' } }) }, 'issue_label_invalid'],
      ['invalid pr label', { terminal: seatRead('t1', { labels: { seat: 'reviewer', pr: 'abc' } }) }, 'pr_label_invalid'],
      ['finished terminal', { terminal: seatRead('t1', { state: 'finished' }) }, 'not_live'],
      ['working status', { terminal: seatRead('t1', { status: 'working' }) }, 'status_not_reapable'],
      ['blocked status', { terminal: seatRead('t1', { status: 'blocked' }) }, 'status_not_reapable'],
      ['null status', { terminal: seatRead('t1', { status: null }) }, 'status_not_reapable'],
      ['null status with foreground job', { terminal: seatRead('t1', { status: null, foreground_is_shell: false }) }, 'status_not_reapable'],
      ['null status shell with suspended child process', {
        terminal: seatRead('t1', { status: null, foreground_is_shell: true }),
        shell_children: { status: 'observed', has_child_process: true },
      }, 'status_not_reapable'],
      ['null status shell with unreadable process table', {
        terminal: seatRead('t1', { status: null, foreground_is_shell: true }),
        shell_children: { status: 'unavailable', reason: 'ps_unavailable' },
      }, 'status_not_reapable'],
      ['unknown status time', { terminal: seatRead('t1', { status_ms: null }) }, 'status_time_unknown'],
      ['exactly 10 minutes old', { terminal: seatRead('t1', { status_ms: NOW - A13_IDLE_MS }) }, 'idle_too_recent'],
      ['less than 10 minutes old', { terminal: seatRead('t1', { status_ms: NOW - A13_IDLE_MS + 1 }) }, 'idle_too_recent'],
      ['unknown foreground cwd', { foreground: { status: 'unknown' } }, 'foreground_cwd_unknown'],
      ['lstat error on foreground path', { foreground: { status: 'lstat_error', code: 'EACCES' } }, 'lstat_failed'],
      ['worktree list unreadable', { worktrees: { status: 'unavailable', reason: 'git failed' } }, 'worktrees_unreadable'],
      ['removed temp dir outside managed worktree', { foreground: { status: 'outside_managed_worktree' } }, 'checkout_unbound'],
      ['existing managed worktree root', { foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-3738-gone', slug: '3738-gone', root_state: 'exists' } }, 'worktree_exists'],
      ['lstat error other than ENOENT/ENOTDIR on root', { foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-3738-gone', slug: '3738-gone', root_state: 'lstat_error', lstat_code: 'EACCES' } }, 'lstat_failed'],
      ['unknown launch cwd', { launch_cwd: { status: 'unknown' } }, 'launch_cwd_unknown'],
      ['missing managed worktree of another issue', { foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-999-other', slug: '999-other', root_state: 'missing' } }, 'checkout_unbound'],
      ['PR-only seat launched outside worktree', { terminal: seatRead('t1', { labels: { seat: 'reviewer', pr: '42' } }) }, 'checkout_unbound'],
      ['launch cwd in another existing linked worktree', { launch_cwd: { status: 'observed', in_worktree_root: false, in_primary_checkout: false, in_other_existing_checkout: true } }, 'launch_cwd_in_existing_checkout'],
      ['another existing worktree of the same issue', { worktrees: { status: 'observed', primary: '/Users/dev/Projects/demo', linked: ['/private/tmp/demo-wt-3738-new'], slugs: ['3738-new'] } }, 'issue_worktree_exists'],
      ['live child terminal with die_with_parent', { children: { status: 'observed', has_live_child: true } }, 'live_child_terminal'],
      ['merged PR seat with unsafe checkout', {
        terminal: seatRead('t1', { labels: { seat: 'reviewer', pr: '42' } }),
        foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-42-live', slug: '42-live', root_state: 'exists' },
        merged_pr: { status: 'merged', pr: 42, checkout_safe: false },
      }, 'merged_pr_checkout_unsafe'],
      ['unmerged PR seat with existing worktree', {
        terminal: seatRead('t1', { labels: { seat: 'reviewer', pr: '42' } }),
        foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-42-live', slug: '42-live', root_state: 'exists' },
        merged_pr: { status: 'not_merged', pr: 42 },
      }, 'worktree_exists'],
      ['running seat even when PR is merged', {
        terminal: seatRead('t1', { status: 'working', labels: { seat: 'reviewer', pr: '42' } }),
        foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-42-live', slug: '42-live', root_state: 'exists' },
        merged_pr: { status: 'merged', pr: 42, checkout_safe: true },
      }, 'status_not_reapable'],
      ['unknown foreground cwd even when PR is merged', {
        terminal: seatRead('t1', { labels: { seat: 'reviewer', pr: '42' } }),
        foreground: { status: 'unknown' },
        merged_pr: { status: 'merged', pr: 42, checkout_safe: true },
      }, 'foreground_cwd_unknown'],
      ['child terminals unreadable', { children: { status: 'unavailable', reason: 'hc_machine_disconnected' } }, 'child_terminals_unreadable'],
      ['missing child observation', { children: undefined }, 'child_terminals_unreadable'],
    ];
    for (const [label, patch, expectedReason] of negatives) {
      expect(evaluateReapSeat(pureInput(patch)), label).toMatchObject({ selected: false, reason: expectedReason });
    }
    // Child check runs last: an earlier rule keeps its own reason even when a live child exists or children are omitted.
    expect(evaluateReapSeat(pureInput({
      foreground: { status: 'managed_worktree', root: '/private/tmp/demo-wt-3738-gone', slug: '3738-gone', root_state: 'exists' },
      children: { status: 'observed', has_live_child: true },
    }))).toMatchObject({ selected: false, reason: 'worktree_exists' });

    // ADR-0002: foreground_cwd and foreground_is_shell never leak onto BoardTerminalV1 through seatTerminal.
    const projected = seatTerminal(seatTerminalsWithBranches([seatRead('t1', { cwd: null, foreground_cwd: '/private/tmp/demo-wt-3738-gone', foreground_is_shell: true })])[0]!);
    expect('foreground_cwd' in projected).toBe(false);
    expect('foreground_is_shell' in projected).toBe(false);
  });

  test('runBoardReap resolves real temp worktrees, symlink aliases, lstat errors, re-read race and close failures', async () => {
    const scratch = tmpWorkspace('board-reap'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    mkdirSync(repo);
    initGitRepo(repo);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], repo).status).toBe(0);
    writeFileSync(join(repo, 'README.md'), 'demo\n');
    commitAll(repo, 'init');
    const homeDir = join(scratch, 'home');
    mkdirSync(homeDir);
    const bin = join(scratch, 'bin');
    mkdirSync(bin);
    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!/bin/sh\nprintf '{"id":1186405141}'\n`);
    chmodSync(ghPath, 0o755);
    // Real symlink alias modeling macOS /tmp -> /private/tmp on both macOS and Linux CI.
    const realRoot = join(scratch, 'private', 'tmp');
    const aliasRoot = join(scratch, 'tmp');
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, aliasRoot);
    const env: NodeJS.ProcessEnv = { ...process.env, REPO_HARNESS_WORKTREE_ROOT: aliasRoot };

    const existingWt = join(realRoot, 'demo-wt-500-live');
    const existingSubRemoved = join(existingWt, 'removed-sub');
    const otherIssueWt = join(realRoot, 'demo-wt-600-second');
    const existingOtherWt = join(realRoot, 'demo-wt-700-other');
    const prunableGoneWt = join(realRoot, 'demo-wt-3738-reap');
    for (const [wt, branch] of [[existingWt, 'feat/500'], [otherIssueWt, 'feat/600'], [existingOtherWt, 'feat/700'], [prunableGoneWt, 'feat/3738']] as const) {
      expect(run('git', ['worktree', 'add', '-b', branch, wt, 'HEAD'], repo).status).toBe(0);
    }
    // Remove prunableGoneWt from disk while keeping its prunable git registration: it must not block reaping t1.
    rmSync(prunableGoneWt, { recursive: true, force: true });
    const removedTempDir = join(scratch, 'ephemeral-out');
    const missingIssue3738ViaAlias = join(aliasRoot, 'demo-wt-3738-reap', 'src');
    const missingLaunchedViaAlias = join(aliasRoot, 'demo-wt-3739-review');
    const missingIssue600 = join(realRoot, 'demo-wt-600-first');
    const missingIssue800 = join(realRoot, 'demo-wt-800-other');
    const missingOtherRepo = join(realRoot, 'other-repo-wt-3738-reap');
    const missingEnotdir = join(realRoot, 'demo-wt-3740-enotdir');
    const missingEacces = join(realRoot, 'demo-wt-3741-eacces');

    const terminals: BoardSeatTerminalReadV1[] = [
      // Selected 1: live done worker launched in home, issue label 3738 matches missing managed root via symlink alias.
      seatRead('t1', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: { seat: 'worker', issue: '3738' } }),
      // Selected 2: live idle review seat launched directly in missing managed root via symlink alias (PR label only).
      seatRead('t2', { status: 'idle', cwd: missingLaunchedViaAlias, foreground_cwd: join(missingLaunchedViaAlias, 'nested'), labels: { seat: 'reviewer', pr: '99' } }),
      // Selected 3: lstat returns ENOTDIR for the worktree root.
      seatRead('t3', { cwd: homeDir, foreground_cwd: missingEnotdir, labels: { seat: 'worker-deep', issue: '3740' } }),
      // Kept: removed temp dir while seat's checkout (500) exists (comment 7277148930).
      seatRead('t4', { cwd: existingWt, foreground_cwd: removedTempDir, labels: { seat: 'worker', issue: '500' } }),
      // Kept: removed subdirectory of an existing managed worktree.
      seatRead('t5', { cwd: existingWt, foreground_cwd: existingSubRemoved, labels: { seat: 'worker', issue: '500' } }),
      // Kept: missing managed worktree belongs to another issue (800 vs label 3738).
      seatRead('t6', { cwd: homeDir, foreground_cwd: missingIssue800, labels: { seat: 'worker', issue: '3738' } }),
      // Kept: missing managed worktree belongs to another repository.
      seatRead('t7', { cwd: homeDir, foreground_cwd: missingOtherRepo, labels: { seat: 'worker', issue: '3738' } }),
      // Kept: launch cwd is in another existing linked worktree.
      seatRead('t8', { cwd: existingOtherWt, foreground_cwd: join(realRoot, 'demo-wt-900-gone'), labels: { seat: 'worker', issue: '900' } }),
      // Kept: another existing worktree of the same issue (600) exists.
      seatRead('t9', { cwd: homeDir, foreground_cwd: missingIssue600, labels: { seat: 'worker', issue: '600' } }),
      // Kept: existing foreground cwd.
      seatRead('t10', { cwd: existingWt, foreground_cwd: existingWt, labels: { seat: 'worker', issue: '500' } }),
      // Kept: unknown foreground cwd.
      seatRead('t11', { cwd: homeDir, foreground_cwd: null, labels: { seat: 'worker', issue: '3738' } }),
      // Kept: lstat error other than ENOENT/ENOTDIR (EACCES).
      seatRead('t12', { cwd: homeDir, foreground_cwd: missingEacces, labels: { seat: 'worker', issue: '3741' } }),
      // Kept: orchestrator, advisor, council, missing seat label, caller terminal.
      seatRead('t13', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: { seat: 'orchestrator' } }),
      seatRead('t14', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: { seat: 'advisor' } }),
      seatRead('t15', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: { seat: 'council' } }),
      seatRead('t16', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: {} }),
      seatRead('t17', { cwd: homeDir, foreground_cwd: missingIssue3738ViaAlias, labels: { seat: 'worker', issue: '3738' } }),
      // Kept (#4082): launched in a missing managed worktree, but foreground moved outside the repository.
      seatRead('t18', { cwd: missingLaunchedViaAlias, foreground_cwd: homeDir, labels: { seat: 'reviewer', pr: '99' } }),
    ];

    const customLstat = (target: string) => {
      if (target === missingEnotdir) throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
      if (target === missingEacces) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return lstatSync(target);
    };
    const closed: string[] = [];
    const planChildCalls: string[][] = [];

    // Dry-run plan: selects t1, t2, t3 and closes nothing.
    const plan = await runBoardReap({
      repo_root: repo, apply: false, caller_terminal: 't17', env, now: () => new Date(NOW), gh_bin: ghPath, lstat: customLstat,
      host: {
        seatTerminals: () => ({ status: 'observed', terminals }),
        liveChildParents: (candidates) => { planChildCalls.push([...candidates]); return { status: 'observed', parents: new Set() }; },
        closeTerminal: (address) => { closed.push(address); return { status: 'closed' }; },
      },
    });
    expect(plan.kind).toBe(BOARD_REAP_KIND);
    expect(plan.apply).toBe(false);
    expect(closed).toEqual([]);
    expect(planChildCalls).toEqual([['t1', 't2', 't3']]);
    expect(plan.seats.filter(seat => seat.outcome === 'would_close').map(seat => [seat.address, seat.binding]))
      .toEqual([['t1', 'issue_label'], ['t2', 'launch_cwd'], ['t3', 'issue_label']]);
    expect(Object.fromEntries(plan.seats.filter(seat => seat.outcome === 'kept').map(seat => [seat.address, seat.reason]))).toEqual({
      t4: 'checkout_unbound', t5: 'worktree_exists', t6: 'checkout_unbound', t7: 'checkout_unbound',
      t8: 'launch_cwd_in_existing_checkout', t9: 'issue_worktree_exists', t10: 'worktree_exists',
      t11: 'foreground_cwd_unknown', t12: 'lstat_failed', t13: 'seat_not_reapable', t14: 'seat_not_reapable',
      t15: 'seat_not_reapable', t16: 'seat_label_missing', t17: 'caller_terminal', t18: 'checkout_unbound',
    });

    // --apply: t2 returns to working between plan and close; t1 close fails; t3 still closes.
    let reads = 0;
    const applyChildCalls: string[][] = [];
    const applied = await runBoardReap({
      repo_root: repo, apply: true, caller_terminal: 't17', env, now: () => new Date(NOW), gh_bin: ghPath, lstat: customLstat,
      host: {
        seatTerminals: () => {
          reads += 1;
          // On re-reads after the initial plan, t2 returned to working.
          const current = reads === 1 ? terminals : terminals.map(row => row.address === 't2' ? { ...row, status: 'working' } : row);
          return { status: 'observed', terminals: current };
        },
        liveChildParents: (candidates) => { applyChildCalls.push([...candidates]); return { status: 'observed', parents: new Set() }; },
        closeTerminal: (address) => {
          if (address === 't1') return { status: 'unavailable', reason: 'hc_failed' };
          closed.push(address);
          return { status: 'closed' };
        },
      },
    });
    expect(reads).toBe(4); // 1 initial plan + 3 per-seat re-reads before closing.
    // Child check runs once for plan candidates, then immediately before each close only when other rules pass (t2 skipped).
    expect(applyChildCalls).toEqual([['t1', 't2', 't3'], ['t1'], ['t3']]);
    expect(closed).toEqual(['t3']);
    expect(applied.close_failures).toEqual([{ address: 't1', reason: 'hc_failed' }]);
    expect(applied.seats.filter(seat => ['t1', 't2', 't3'].includes(seat.address)).map(seat => [seat.address, seat.outcome, seat.reason]))
      .toEqual([['t1', 'kept', 'hc_failed'], ['t2', 'kept', 'status_not_reapable'], ['t3', 'closed', null]]);
    expect(formatBoardReapText(applied)).toContain('t3 (worker-deep) closed:');

    // Failed worktree list read keeps every seat rather than closing, and skips the child check.
    const failedRead = await runBoardReap({
      repo_root: repo, apply: true, caller_terminal: null, env: { ...env, REPO_HARNESS_WORKTREE_ROOT: join(scratch, 'missing-wt-root') },
      now: () => new Date(NOW), gh_bin: ghPath,
      host: {
        seatTerminals: () => ({ status: 'observed', terminals: [terminals[0]!] }),
        liveChildParents: () => { throw new Error('must not read children when no seat passes earlier rules'); },
        closeTerminal: () => { throw new Error('must not close when worktrees are unreadable'); },
      },
    });
    expect(failedRead.seats).toEqual([{ address: 't1', seat: 'worker', issue: 3738, outcome: 'kept', reason: 'worktrees_unreadable', binding: null, worktree_root: null }]);
    expect(failedRead.close_failures).toEqual([]);

    // On macOS, verify the real /tmp -> /private/tmp alias directly for a missing root.
    if (process.platform === 'darwin') {
      const macMissing = `/tmp/demo-wt-3738-mac-alias-${process.pid}-${Date.now()}`;
      const macPlan = await runBoardReap({
        repo_root: repo, apply: false, caller_terminal: null, env: { ...process.env, REPO_HARNESS_WORKTREE_ROOT: undefined },
        now: () => new Date(NOW), gh_bin: ghPath,
        host: {
          seatTerminals: () => ({ status: 'observed', terminals: [seatRead('t20', { cwd: homeDir, foreground_cwd: macMissing, labels: { seat: 'worker', issue: '3738' } })] }),
          liveChildParents: () => ({ status: 'observed', parents: new Set() }),
          closeTerminal: () => { throw new Error('must not close in plan'); },
        },
      });
      expect(macPlan.seats[0]).toMatchObject({ address: 't20', outcome: 'would_close', binding: 'issue_label', worktree_root: realpathSync('/tmp') + macMissing.slice('/tmp'.length) });
    }
  });

  test('runBoardReap ignores GH_REPO and repository-selecting Git env, and fails with BoardCollectError without a GitHub remote or on gh failure', async () => {
    const scratch = tmpWorkspace('board-reap-gh-repo'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    const otherRepo = join(scratch, 'other');
    const noRemoteRepo = join(scratch, 'no-remote');
    const nonGitHubRepo = join(scratch, 'gitlab-remote');
    const managed = join(scratch, 'wt-root');
    const bin = join(scratch, 'bin');
    for (const dir of [repo, otherRepo, noRemoteRepo, nonGitHubRepo, managed, bin]) mkdirSync(dir);
    for (const dir of [repo, otherRepo, noRemoteRepo, nonGitHubRepo]) initGitRepo(dir);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], repo).status).toBe(0);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/other/wrong.git'], otherRepo).status).toBe(0);
    expect(run('git', ['remote', 'add', 'origin', 'https://gitlab.com/owner/demo.git'], nonGitHubRepo).status).toBe(0);

    const envLog = join(scratch, 'gh-env.json');
    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!${process.execPath}
const fs = require('fs');
const { execFileSync } = require('child_process');
const forbidden = ['GH_REPO', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];
const present = forbidden.filter(key => key in process.env);
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({ cwd: process.cwd(), present, host: process.env.GH_HOST ?? null }));
if (present.length > 0) {
  process.stderr.write('unexpected env: ' + present.join(','));
  process.exit(1);
}
if (process.env.FAIL_GH === '1') {
  process.stderr.write('gh failed');
  process.exit(1);
}
const remote = execFileSync('git', ['config', '--local', '--get', 'remote.origin.url'], { encoding: 'utf8' }).trim();
if (remote === 'https://github.com/owner/demo.git') process.stdout.write(JSON.stringify({ id: 1186405141 }));
else process.stdout.write(JSON.stringify({ id: 999999 }));
`);
    chmodSync(ghPath, 0o755);

    const observedRepoIds: string[] = [];
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      REPO_HARNESS_WORKTREE_ROOT: managed,
      GH_REPO: 'other/wrong',
      GIT_DIR: join(otherRepo, '.git'),
      GIT_WORK_TREE: otherRepo,
      GIT_COMMON_DIR: join(otherRepo, '.git'),
    };
    const result = await runBoardReap({
      repo_root: repo, apply: false, caller_terminal: null, env: poisonedEnv, now: () => new Date(NOW), gh_bin: ghPath,
      host: {
        seatTerminals: (repositoryId) => { observedRepoIds.push(repositoryId); return { status: 'observed', terminals: [] }; },
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        closeTerminal: () => { throw new Error('must not close'); },
      },
    });
    expect(result.repository_id).toBe('1186405141');
    expect(observedRepoIds).toEqual(['1186405141']);
    expect(JSON.parse(readFileSync(envLog, 'utf8'))).toEqual({
      cwd: realpathSync(repo),
      present: [],
      host: 'github.com',
    });

    // CLI inherits GH_REPO and GIT_DIR in real process.env and must strip both before git/gh.
    const hcPath = join(bin, 'hc');
    writeFileSync(hcPath, `#!/bin/sh\nprintf '{"terminals":[]}'\n`);
    chmodSync(hcPath, 0o755);
    const cli = join(import.meta.dir, '../src/cli/index.ts');
    const cliPreview = run(process.execPath, [cli, 'board', 'reap', '--json'], repo, {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: scratch,
      REPO_HARNESS_GH_BIN: ghPath,
      REPO_HARNESS_WORKTREE_ROOT: managed,
      GH_REPO: 'other/wrong',
      GIT_DIR: join(otherRepo, '.git'),
      GIT_WORK_TREE: otherRepo,
      GIT_COMMON_DIR: join(otherRepo, '.git'),
    });
    expect([cliPreview.status, cliPreview.stderr]).toEqual([0, '']);
    expect(JSON.parse(cliPreview.stdout).repository_id).toBe('1186405141');
    expect(JSON.parse(readFileSync(envLog, 'utf8'))).toEqual({
      cwd: realpathSync(repo),
      present: [],
      host: 'github.com',
    });

    const neverClose = {
      seatTerminals: () => { throw new Error('must not read seats when repository lookup fails'); },
      liveChildParents: () => { throw new Error('must not read children when repository lookup fails'); },
      closeTerminal: () => { throw new Error('must not close when repository lookup fails'); },
    };
    for (const [label, targetRoot, extraEnv, binPath] of [
      ['no remote', noRemoteRepo, poisonedEnv, ghPath],
      ['non-GitHub remote', nonGitHubRepo, poisonedEnv, ghPath],
      ['failed gh exit', repo, { ...poisonedEnv, FAIL_GH: '1' }, ghPath],
      ['missing gh binary', repo, poisonedEnv, join(scratch, 'no-such-gh')],
      ['not a git repository', scratch, poisonedEnv, ghPath],
    ] as const) {
      let caught: unknown;
      try {
        await runBoardReap({ repo_root: targetRoot, apply: true, caller_terminal: null, env: extraEnv, now: () => new Date(NOW), gh_bin: binPath, host: neverClose });
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(BoardCollectError);
    }
  });

  test('runBoardReap and CLI keep seats with live die_with_parent children, re-check before close, and keep unreadable child checks with exit 0', async () => {
    const scratch = tmpWorkspace('board-reap-children'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    const managed = join(scratch, 'wt-root');
    const homeDir = join(scratch, 'home');
    const bin = join(scratch, 'bin');
    for (const dir of [repo, managed, homeDir, bin]) mkdirSync(dir);
    initGitRepo(repo);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], repo).status).toBe(0);

    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!/bin/sh\nprintf '{"id":1186405141}'\n`);
    chmodSync(ghPath, 0o755);

    const missing1 = join(realpathSync(managed), 'demo-wt-3738-a');
    const missing2 = join(realpathSync(managed), 'demo-wt-3739-b');
    const missing3 = join(realpathSync(managed), 'demo-wt-3740-c');
    const env: NodeJS.ProcessEnv = { ...process.env, REPO_HARNESS_WORKTREE_ROOT: managed };
    const t1 = seatRead('t1', { cwd: homeDir, foreground_cwd: missing1, labels: { seat: 'worker', issue: '3738' } });
    const t2 = seatRead('t2', { cwd: homeDir, foreground_cwd: missing2, labels: { seat: 'worker', issue: '3739' } });

    // A child starting between plan and close keeps the seat in --apply and adds no close failure.
    let childReadCount = 0;
    const closedInRace: string[] = [];
    const raced = await runBoardReap({
      repo_root: repo, apply: true, caller_terminal: null, env, now: () => new Date(NOW), gh_bin: ghPath,
      host: {
        seatTerminals: () => ({ status: 'observed', terminals: [t1, t2] }),
        liveChildParents: () => {
          childReadCount += 1;
          if (childReadCount === 1) return { status: 'observed', parents: new Set(['t1']) };
          return { status: 'observed', parents: new Set(['t2']) };
        },
        closeTerminal: (address) => { closedInRace.push(address); return { status: 'closed' }; },
      },
    });
    expect(closedInRace).toEqual([]);
    expect(raced.close_failures).toEqual([]);
    expect(raced.seats.map(seat => [seat.address, seat.outcome, seat.reason])).toEqual([
      ['t1', 'kept', 'live_child_terminal'],
      ['t2', 'kept', 'live_child_terminal'],
    ]);

    // CLI with real boardHostPorts and fake hc: live local & remote children keep t1/t2; die_with_parent=false, finished, and peer/t3 do not keep t3.
    const hcPath = join(bin, 'hc');
    writeFileSync(hcPath, `#!${process.execPath}
const args = process.argv.slice(2);
const mode = process.env.CHILD_HC_MODE || 'normal';
const seats = {
  t1: { address: 't1', name: 'w1', state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '3738' },
    status: { state: 'done' }, status_ms: 1000, turn: 1, cwd: ${JSON.stringify(homeDir)}, pid: 10, foreground: { pid: 10, name: 'zsh', argv: ['zsh'], cwd: ${JSON.stringify(missing1)} }, reason: null, parent: null, die_with_parent: false },
  t2: { address: 't2', name: 'w2', state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '3739' },
    status: { state: 'done' }, status_ms: 1000, turn: 1, cwd: ${JSON.stringify(homeDir)}, pid: 11, foreground: { pid: 11, name: 'zsh', argv: ['zsh'], cwd: ${JSON.stringify(missing2)} }, reason: null, parent: null, die_with_parent: false },
  t3: { address: 't3', name: 'w3', state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '3740' },
    status: { state: 'done' }, status_ms: 1000, turn: 1, cwd: ${JSON.stringify(homeDir)}, pid: 12, foreground: { pid: 12, name: 'zsh', argv: ['zsh'], cwd: ${JSON.stringify(missing3)} }, reason: null, parent: null, die_with_parent: false },
};
const children = {
  t20: { address: 't20', state: 'live', parent: 't1', die_with_parent: true, labels: {} },
  'mini-cf/t7': { address: 'mini-cf/t7', state: 'live', parent: 't2', die_with_parent: true, labels: {} },
  t21: { address: 't21', state: 'live', parent: 't3', die_with_parent: false, labels: {} },
  t22: { address: 't22', state: 'finished', parent: 't3', die_with_parent: true, labels: {} },
};
if (args[0] === 'ls') {
  if (args.includes('--label')) {
    process.stdout.write(JSON.stringify({ terminals: [{ address: 't1', state: 'live', agent: 'claude' }, { address: 't2', state: 'live', agent: 'claude' }, { address: 't3', state: 'live', agent: 'claude' }] }));
  } else {
    const machines = mode === 'disconnected' ? [{ name: 'mini-cf', state: 'disconnected' }] : [{ name: 'mini-cf', state: 'connected' }];
    process.stdout.write(JSON.stringify({ machines, terminals: [] }));
  }
} else if (args[0] === 'connect') {
  const req = JSON.parse(require('fs').readFileSync(0, 'utf8').trim());
  const labelFilter = req.params?.labels ?? {};
  if (Object.keys(labelFilter).length > 0) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals: Object.values(seats) } }) + '\\n');
  } else {
    if (mode === 'fail-get') { process.stderr.write(JSON.stringify({ error: { kind: 'failed', message: 'boom' } })); process.exit(1); }
    const machines = mode === 'disconnected' ? [{ name: 'mini-cf', state: 'disconnected' }] : [{ name: 'mini-cf', state: 'connected' }];
    const t20 = mode === 'invalid-get' ? { address: 't20', state: 'live', parent: 't1', labels: {} } : children.t20;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        hidden_finished: 0,
        machines,
        terminals: [
          ...Object.values(seats),
          t20,
          children['mini-cf/t7'],
          children.t21,
          children.t22,
          { address: 't23', state: 'finished', parent: 't3', die_with_parent: true, labels: {} },
          { address: 'mini-cf/t9', state: 'live', parent: 'peer/t3', die_with_parent: true, labels: {} },
        ],
      },
    }) + '\\n');
  }
} else if (args[0] === 'get') {
  const addr = args.at(-1);
  if (addr === 't20' && mode === 'fail-get') { process.stderr.write(JSON.stringify({ error: { kind: 'failed', message: 'boom' } })); process.exit(1); }
  if (addr === 't20' && mode === 'invalid-get') { process.stdout.write(JSON.stringify({ address: 't20', state: 'live', parent: 't1' })); process.exit(0); }
  process.stdout.write(JSON.stringify(seats[addr] ?? children[addr]));
} else if (args[0] === 'kill') {
  process.stdout.write(JSON.stringify({ ...seats[args.at(-1)], state: 'finished', foreground: null, reason: 'killed' }));
} else if (args[0] === 'rm') {
  process.stdout.write(JSON.stringify({ removed: args.at(-1) }));
}
`);
    chmodSync(hcPath, 0o755);

    const cli = join(import.meta.dir, '../src/cli/index.ts');
    const cliEnv: NodeJS.ProcessEnv = {
      PATH: `${bin}:/usr/bin:/bin`, HOME: homeDir, REPO_HARNESS_GH_BIN: ghPath,
      REPO_HARNESS_WORKTREE_ROOT: managed, HC_TERMINAL_ID: 't99',
    };
    const applied = run(process.execPath, [cli, 'board', 'reap', '--apply', '--json'], repo, { ...cliEnv, CHILD_HC_MODE: 'normal' });
    expect([applied.status, applied.stderr]).toEqual([0, '']);
    const body = JSON.parse(applied.stdout);
    expect(body.close_failures).toEqual([]);
    expect(body.seats.map((s: { address: string; outcome: string; reason: string | null }) => [s.address, s.outcome, s.reason])).toEqual([
      ['t1', 'kept', 'live_child_terminal'],
      ['t2', 'kept', 'live_child_terminal'],
      ['t3', 'closed', null],
    ]);

    for (const mode of ['disconnected', 'fail-get', 'invalid-get'] as const) {
      const res = run(process.execPath, [cli, 'board', 'reap', '--apply', '--json'], repo, { ...cliEnv, CHILD_HC_MODE: mode });
      expect([res.status, res.stderr], mode).toEqual([0, '']);
      const doc = JSON.parse(res.stdout);
      expect(doc.close_failures, mode).toEqual([]);
      expect(doc.seats.map((s: { address: string; outcome: string; reason: string | null }) => [s.address, s.outcome, s.reason]), mode).toEqual([
        ['t1', 'kept', 'child_terminals_unreadable'],
        ['t2', 'kept', 'child_terminals_unreadable'],
        ['t3', 'kept', 'child_terminals_unreadable'],
      ]);
    }
  });

  test('CLI rh board reap [--apply] [--json] previews cleanly, continues on close failure and exits 1', () => {
    const scratch = tmpWorkspace('board-reap-cli'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    const managed = join(scratch, 'wt-root');
    const homeDir = join(scratch, 'home');
    const bin = join(scratch, 'bin');
    mkdirSync(repo); mkdirSync(managed); mkdirSync(homeDir); mkdirSync(bin);
    initGitRepo(repo);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], repo).status).toBe(0);

    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!/bin/sh\nprintf '{"id":1186405141}'\n`);
    chmodSync(ghPath, 0o755);

    const missing1 = join(realpathSync(managed), 'demo-wt-3738-a');
    const missing2 = join(realpathSync(managed), 'demo-wt-3739-b');
    const hcLog = join(scratch, 'hc.log');
    writeFileSync(hcLog, '');
    const hcPath = join(bin, 'hc');
    writeFileSync(hcPath, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_HC_LOG, JSON.stringify(args) + '\\n');
const terminals = {
  t1: { address: 't1', name: 'w1', state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '3738' },
    status: { state: 'done' }, status_ms: 1000, turn: 1, cwd: ${JSON.stringify(homeDir)}, pid: 10, foreground: { pid: 10, name: 'zsh', argv: ['zsh'], cwd: ${JSON.stringify(missing1)} }, reason: null, parent: null, die_with_parent: false },
  t2: { address: 't2', name: 'w2', state: 'live', labels: { 'repo-harness.repository': '1186405141', 'repo-harness.seat': 'worker', 'repo-harness.issue': '3739' },
    status: { state: 'idle' }, status_ms: 1000, turn: 1, cwd: ${JSON.stringify(missing2)}, pid: 11, foreground: { pid: 11, name: 'zsh', argv: ['zsh'], cwd: ${JSON.stringify(missing2)} }, reason: null, parent: null, die_with_parent: false },
};
if (args[0] === 'ls') process.stdout.write(JSON.stringify({ terminals: [{ address: 't1', state: 'live', agent: 'claude' }, { address: 't2', state: 'live', agent: 'claude' }] }));
else if (args[0] === 'connect') {
  const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { hidden_finished: 0, machines: [], terminals: Object.values(terminals) } }) + '\\n');
}
else if (args[0] === 'get') process.stdout.write(JSON.stringify(terminals[args.at(-1)]));
else if (args[0] === 'kill') {
  const addr = args.at(-1);
  if (addr === 't1') { process.stderr.write(JSON.stringify({ error: { kind: 'failed', message: 'kill refused' } })); process.exit(1); }
  process.stdout.write(JSON.stringify({ ...terminals[addr], state: 'finished', foreground: null, reason: 'killed' }));
} else if (args[0] === 'rm') process.stdout.write(JSON.stringify({ removed: args.at(-1) }));
`);
    chmodSync(hcPath, 0o755);

    const cli = join(import.meta.dir, '../src/cli/index.ts');
    const env: NodeJS.ProcessEnv = {
      PATH: `${bin}:/usr/bin:/bin`, HOME: homeDir, REPO_HARNESS_GH_BIN: ghPath,
      REPO_HARNESS_WORKTREE_ROOT: managed, FAKE_HC_LOG: hcLog, HC_TERMINAL_ID: 't99',
    };
    const preview = run(process.execPath, [cli, 'board', 'reap', '--json'], repo, env);
    expect([preview.status, preview.stderr]).toEqual([0, '']);
    expect(JSON.parse(preview.stdout).seats.map((s: { address: string; outcome: string }) => [s.address, s.outcome]))
      .toEqual([['t1', 'would_close'], ['t2', 'would_close']]);
    expect(readFileSync(hcLog, 'utf8')).not.toContain('"kill"');

    const applied = run(process.execPath, [cli, 'board', 'reap', '--apply', '--json'], repo, env);
    expect([applied.status, applied.stderr]).toEqual([1, '']);
    const body = JSON.parse(applied.stdout);
    expect(body.seats.map((s: { address: string; outcome: string; reason: string | null }) => [s.address, s.outcome, s.reason]))
      .toEqual([['t1', 'kept', 'hc_failed'], ['t2', 'closed', null]]);
    expect(body.close_failures).toEqual([{ address: 't1', reason: 'hc_failed' }]);
  });

  test('effective GitHub fetch remotes via insteadOf, partial-clone suffix, non-GitHub rewrites, push-only URLs and non-repo failures (#3746)', async () => {
    const scratch = tmpWorkspace('board-effective-remotes'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    const noRemoteRepo = join(scratch, 'no-remote');
    const rewrittenAwayRepo = join(scratch, 'rewritten-away');
    const pushOnlyRepo = join(scratch, 'push-only');
    const nonRepo = join(scratch, 'not-a-repo');
    const managed = join(scratch, 'wt-root');
    const homeDir = join(scratch, 'home');
    const bin = join(scratch, 'bin');
    for (const dir of [repo, noRemoteRepo, rewrittenAwayRepo, pushOnlyRepo, nonRepo, managed, homeDir, bin]) mkdirSync(dir);
    for (const dir of [repo, noRemoteRepo, rewrittenAwayRepo, pushOnlyRepo]) initGitRepo(dir);
    expect(run('git', ['remote', 'add', 'origin', 'gh-work:owner/demo.git'], repo).status).toBe(0);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/blocked/demo.git'], rewrittenAwayRepo).status).toBe(0);
    expect(run('git', ['remote', 'add', 'origin', 'https://gitlab.example.com/owner/demo.git'], pushOnlyRepo).status).toBe(0);
    expect(run('git', ['remote', 'set-url', '--push', 'origin', 'https://github.com/owner/demo.git'], pushOnlyRepo).status).toBe(0);

    const globalCfg = join(scratch, 'gitconfig');
    writeFileSync(globalCfg, [
      '[url "ssh://git@github.com/"]',
      '\tinsteadOf = gh-work:',
      '[url "https://gitlab.example.com/"]',
      '\tinsteadOf = https://github.com/blocked/',
      '',
    ].join('\n'));

    const ghLog = join(scratch, 'gh.log');
    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ id: 1186405141 }));
`);
    chmodSync(ghPath, 0o755);

    const isGitHubRemote = (url: string) => githubRemoteRepository(url) !== null;
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      GIT_CONFIG_GLOBAL: globalCfg,
      GIT_CONFIG_NOSYSTEM: '1',
      REPO_HARNESS_WORKTREE_ROOT: managed,
    };
    const ghLogCount = () => existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    let syncGhCalls = 0;
    const syncGhRunner = () => { syncGhCalls += 1; return { status: 0, stdout: JSON.stringify({ id: 1186405141 }) }; };

    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    const previousNosystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      // Stored gh-work:owner/demo.git rewritten by isolated global insteadOf to ssh://git@github.com/.
      expect(readLocalRepositoryId({ repo_root: repo, gh_runner: syncGhRunner }, isGitHubRemote)).toBe(1186405141);
      expect(syncGhCalls).toBe(1);
      expect(await readLocalRepositoryIdAsync({ repo_root: repo, gh_bin: ghPath, env: isolatedEnv, signal: new AbortController().signal }, isGitHubRemote)).toBe(1186405141);
      expect(ghLogCount()).toBe(1);

      const preview = await runBoardReap({
        repo_root: repo, apply: false, caller_terminal: null, env: isolatedEnv, now: () => new Date(NOW), gh_bin: ghPath,
        host: {
          seatTerminals: () => ({ status: 'observed', terminals: [] }),
          liveChildParents: () => ({ status: 'observed', parents: new Set() }),
          closeTerminal: () => { throw new Error('must not close in preview'); },
        },
      });
      expect(preview.repository_id).toBe('1186405141');
      expect(ghLogCount()).toBe(2);

      // Partial-clone filter appends ` [blob:none]` after ` (fetch)` in `git remote -v`.
      expect(run('git', ['config', 'remote.origin.promisor', 'true'], repo).status).toBe(0);
      expect(run('git', ['config', 'remote.origin.partialclonefilter', 'blob:none'], repo).status).toBe(0);
      expect(run('git', ['remote', '-v'], repo, isolatedEnv).stdout).toContain('(fetch) [blob:none]');
      expect(readLocalRepositoryId({ repo_root: repo, gh_runner: syncGhRunner }, isGitHubRemote)).toBe(1186405141);
      expect(syncGhCalls).toBe(2);
      expect(await readLocalRepositoryIdAsync({ repo_root: repo, gh_bin: ghPath, env: isolatedEnv, signal: new AbortController().signal }, isGitHubRemote)).toBe(1186405141);
      expect(ghLogCount()).toBe(3);

      // Negative: no remote, stored GitHub URL rewritten to another host, and push-only GitHub URL return null without starting gh.
      for (const target of [noRemoteRepo, rewrittenAwayRepo, pushOnlyRepo]) {
        expect(readLocalRepositoryId({ repo_root: target, gh_runner: syncGhRunner }, isGitHubRemote)).toBeNull();
        expect(await readLocalRepositoryIdAsync({ repo_root: target, gh_bin: ghPath, env: isolatedEnv, signal: new AbortController().signal }, isGitHubRemote)).toBeNull();
      }
      expect(syncGhCalls).toBe(2);
      expect(ghLogCount()).toBe(3);

      // Negative: outside a Git repository, both helpers fail and start no gh.
      expect(() => readLocalRepositoryId({ repo_root: nonRepo, gh_runner: syncGhRunner }, isGitHubRemote)).toThrow(BoardCollectError);
      await expect(readLocalRepositoryIdAsync({ repo_root: nonRepo, gh_bin: ghPath, env: isolatedEnv, signal: new AbortController().signal }, isGitHubRemote))
        .rejects.toBeInstanceOf(GitExecError);
      expect(syncGhCalls).toBe(2);
      expect(ghLogCount()).toBe(3);
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      if (previousNosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = previousNosystem;
    }
  });

  test('readLocalRepositoryIdAsync strips repository-selecting Git env and GH_REPO before its Git read (#3746)', async () => {
    const scratch = tmpWorkspace('board-async-git-env'); roots.push(scratch);
    const githubRepo = join(scratch, 'github-repo');
    const noRemoteRepo = join(scratch, 'no-remote');
    const homeDir = join(scratch, 'home');
    const bin = join(scratch, 'bin');
    for (const dir of [githubRepo, noRemoteRepo, homeDir, bin]) mkdirSync(dir);
    for (const dir of [githubRepo, noRemoteRepo]) initGitRepo(dir);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], githubRepo).status).toBe(0);

    const ghLog = join(scratch, 'gh.log');
    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!${process.execPath}
const fs = require('fs');
const forbidden = ['GH_REPO', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];
const present = forbidden.filter(key => key in process.env);
if (present.length > 0) {
  process.stderr.write('unexpected env: ' + present.join(','));
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(ghLog)}, process.cwd() + '\\n');
process.stdout.write(JSON.stringify({ id: 1186405141 }));
`);
    chmodSync(ghPath, 0o755);

    const isGitHubRemote = (url: string) => githubRemoteRepository(url) !== null;
    const poisonedToNoRemote: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      GH_REPO: 'other/wrong',
      GIT_DIR: join(noRemoteRepo, '.git'),
      GIT_COMMON_DIR: join(noRemoteRepo, '.git'),
      GIT_WORK_TREE: noRemoteRepo,
    };
    expect(await readLocalRepositoryIdAsync({ repo_root: githubRepo, gh_bin: ghPath, env: poisonedToNoRemote, signal: new AbortController().signal }, isGitHubRemote))
      .toBe(1186405141);
    expect(readFileSync(ghLog, 'utf8').trim().split('\n')).toEqual([realpathSync(githubRepo)]);

    const poisonedToGithub: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      GH_REPO: 'owner/demo',
      GIT_DIR: join(githubRepo, '.git'),
      GIT_COMMON_DIR: join(githubRepo, '.git'),
      GIT_WORK_TREE: githubRepo,
    };
    expect(await readLocalRepositoryIdAsync({ repo_root: noRemoteRepo, gh_bin: ghPath, env: poisonedToGithub, signal: new AbortController().signal }, isGitHubRemote))
      .toBeNull();
    expect(readFileSync(ghLog, 'utf8').trim().split('\n')).toEqual([realpathSync(githubRepo)]);
  });

  test('runBoardReap managed-root scan counts only entries with .git and fails closed on lstat errors (#3746)', async () => {
    const scratch = tmpWorkspace('board-reap-managed-git'); roots.push(scratch);
    const repo = join(scratch, 'demo');
    const managed = join(scratch, 'wt-root');
    const externalCheckout = join(scratch, 'external-checkout');
    const homeDir = join(scratch, 'home');
    const bin = join(scratch, 'bin');
    for (const dir of [repo, managed, externalCheckout, homeDir, bin]) mkdirSync(dir);
    initGitRepo(repo);
    expect(run('git', ['remote', 'add', 'origin', 'https://github.com/owner/demo.git'], repo).status).toBe(0);
    writeFileSync(join(repo, 'README.md'), 'demo\n');
    commitAll(repo, 'init');

    const ghPath = join(bin, 'gh');
    writeFileSync(ghPath, `#!/bin/sh\nprintf '{"id":1186405141}'\n`);
    chmodSync(ghPath, 0o755);

    const realManaged = realpathSync(managed);
    // 401: regular file; 402: plain directory without .git; 403: directory with .git directory;
    // 404: directory with unregistered .git file; 405: symlink to a checkout.
    writeFileSync(join(realManaged, 'demo-wt-401-file'), 'not a checkout\n');
    mkdirSync(join(realManaged, 'demo-wt-402-dir'));
    writeFileSync(join(realManaged, 'demo-wt-402-dir', 'notes.txt'), 'plain dir\n');
    mkdirSync(join(realManaged, 'demo-wt-403-clone', '.git'), { recursive: true });
    mkdirSync(join(realManaged, 'demo-wt-404-unreg'));
    writeFileSync(join(realManaged, 'demo-wt-404-unreg', '.git'), 'gitdir: /nonexistent/worktree\n');
    mkdirSync(join(externalCheckout, '.git'));
    symlinkSync(externalCheckout, join(realManaged, 'demo-wt-405-link'));

    const seats = [401, 402, 403, 404, 405, 406].map(issue => seatRead(`t${issue}`, {
      cwd: homeDir,
      foreground_cwd: join(realManaged, `demo-wt-${issue}-gone`),
      labels: { seat: 'worker', issue: String(issue) },
    }));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, REPO_HARNESS_WORKTREE_ROOT: managed };
    const preview = await runBoardReap({
      repo_root: repo, apply: false, caller_terminal: null, env, now: () => new Date(NOW), gh_bin: ghPath,
      host: {
        seatTerminals: () => ({ status: 'observed', terminals: seats }),
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        closeTerminal: () => { throw new Error('must not close in preview'); },
      },
    });
    expect(preview.seats.map(seat => [seat.address, seat.outcome, seat.reason])).toEqual([
      ['t401', 'would_close', null],
      ['t402', 'would_close', null],
      ['t403', 'kept', 'issue_worktree_exists'],
      ['t404', 'kept', 'issue_worktree_exists'],
      ['t405', 'kept', 'issue_worktree_exists'],
      ['t406', 'would_close', null],
    ]);

    const unreadableGitPath = join(realManaged, 'demo-wt-402-dir', '.git');
    const eaccesPreview = await runBoardReap({
      repo_root: repo, apply: false, caller_terminal: null, env, now: () => new Date(NOW), gh_bin: ghPath,
      lstat: (target) => {
        if (target === unreadableGitPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return lstatSync(target);
      },
      host: {
        seatTerminals: () => ({ status: 'observed', terminals: [seats[1]!, seats[5]!] }),
        liveChildParents: () => { throw new Error('must not read children when worktrees are unreadable'); },
        closeTerminal: () => { throw new Error('must not close in preview'); },
      },
    });
    expect(eaccesPreview.seats.map(seat => [seat.address, seat.outcome, seat.reason])).toEqual([
      ['t402', 'kept', 'worktrees_unreadable'],
      ['t406', 'kept', 'worktrees_unreadable'],
    ]);
  });

  test('runBoardReap closes finished seats whose bound PR is merged while keeping dirty, running, and open-PR seats (#4043)', async () => {
    const scratch = tmpWorkspace('board-reap-merged-pr'); roots.push(scratch);
    const origin = join(scratch, 'origin.git');
    const repo = join(scratch, 'demo');
    const managed = join(scratch, 'wt-root');
    const bin = join(scratch, 'bin');
    for (const dir of [repo, managed, bin]) mkdirSync(dir);
    expect(run('git', ['init', '-q', '--bare', '-b', 'main', origin], scratch).status).toBe(0);
    initGitRepo(repo);
    expect(run('git', ['remote', 'add', 'origin', origin], repo).status).toBe(0);
    writeFileSync(join(repo, 'README.md'), 'demo\n');
    commitAll(repo, 'init');
    expect(run('git', ['push', '-q', '-u', 'origin', 'main'], repo).status).toBe(0);

    const cleanWt = join(realpathSync(managed), 'demo-wt-404-clean');
    const dirtyWt = join(realpathSync(managed), 'demo-wt-404-dirty');
    const unpushedWt = join(realpathSync(managed), 'demo-wt-404-unpushed');
    const raceWt = join(realpathSync(managed), 'demo-wt-404-race');
    const autodelAncWt = join(realpathSync(managed), 'demo-wt-406-anc');
    const autodelExtraWt = join(realpathSync(managed), 'demo-wt-406-extra');
    for (const [wt, branch] of [[cleanWt, 'feat/404-clean'], [dirtyWt, 'feat/404-dirty'], [unpushedWt, 'feat/404-unpushed'], [raceWt, 'feat/404-race']] as const) {
      expect(run('git', ['worktree', 'add', '-q', '-b', branch, wt, 'HEAD'], repo).status).toBe(0);
      expect(run('git', ['push', '-q', '-u', 'origin', branch], wt).status).toBe(0);
    }
    writeFileSync(join(dirtyWt, 'wip.txt'), 'uncommitted\n');
    expect(run('git', ['commit', '-q', '--allow-empty', '-m', 'local only'], unpushedWt).status).toBe(0);
    const pr404HeadOid = run('git', ['rev-parse', 'HEAD'], cleanWt).stdout.trim();
    // PR #406: remote branch auto-deleted; publish merged head only at refs/pull/406/head in a separate clone so reap must fetch it.
    expect(run('git', ['worktree', 'add', '-q', '-b', 'feat/406-anc', autodelAncWt, 'HEAD'], repo).status).toBe(0);
    writeFileSync(join(autodelAncWt, 'p406.txt'), 'c1\n');
    commitAll(autodelAncWt, 'p406 c1');
    expect(run('git', ['push', '-q', 'origin', 'HEAD:refs/heads/tmp-406-c1'], autodelAncWt).status).toBe(0);
    const remoteClone = join(scratch, 'remote-clone');
    expect(run('git', ['clone', '-q', origin, remoteClone], scratch).status).toBe(0);
    initGitRepo(remoteClone);
    expect(run('git', ['checkout', '-q', 'origin/tmp-406-c1'], remoteClone).status).toBe(0);
    writeFileSync(join(remoteClone, 'p406-2.txt'), 'c2\n');
    commitAll(remoteClone, 'p406 c2');
    const pr406HeadOid = run('git', ['rev-parse', 'HEAD'], remoteClone).stdout.trim();
    expect(run('git', ['push', '-q', 'origin', 'HEAD:refs/pull/406/head'], remoteClone).status).toBe(0);
    expect(run('git', ['push', '-q', 'origin', ':refs/heads/tmp-406-c1'], remoteClone).status).toBe(0);
    expect(run('git', ['worktree', 'add', '-q', '-b', 'feat/406-extra', autodelExtraWt, 'feat/406-anc'], repo).status).toBe(0);
    writeFileSync(join(autodelExtraWt, 'extra.txt'), 'unmerged\n');
    commitAll(autodelExtraWt, 'p406 extra');

    const env: NodeJS.ProcessEnv = { ...process.env, REPO_HARNESS_WORKTREE_ROOT: managed };
    const terminals: BoardSeatTerminalReadV1[] = [
      seatRead('t1', { cwd: cleanWt, foreground_cwd: cleanWt, labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t2', { cwd: repo, foreground_cwd: repo, status: 'idle', labels: { seat: 'gatekeeper', pr: '404' } }),
      seatRead('t3', { cwd: dirtyWt, foreground_cwd: dirtyWt, labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t4', { cwd: cleanWt, foreground_cwd: cleanWt, status: 'working', labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t5', { cwd: cleanWt, foreground_cwd: cleanWt, labels: { seat: 'reviewer', pr: '405' } }),
      seatRead('t6', { cwd: raceWt, foreground_cwd: raceWt, labels: { seat: 'worker', issue: '404', pr: '404' } }),
      // Missing subdirs inside dirty or unpushed checkouts must fail closed for both foreground and launch paths (#4043).
      seatRead('t7', { cwd: null, foreground_cwd: join(dirtyWt, 'deleted-sub'), labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t8', { cwd: join(dirtyWt, 'deleted-launch'), foreground_cwd: cleanWt, labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t9', { cwd: join(unpushedWt, 'deleted-sub'), foreground_cwd: join(unpushedWt, 'deleted-sub'), labels: { seat: 'reviewer', pr: '404' } }),
      // Existing foreground directory outside Git must fail closed even when launch cwd is a clean checkout (#4043).
      seatRead('t10', { cwd: cleanWt, foreground_cwd: bin, labels: { seat: 'reviewer', pr: '404' } }),
      // Deleted origin branch: HEAD ancestor of merged head (fetched from refs/pull/406/head) closes; commit outside merged head stays kept (#4043).
      seatRead('t11', { cwd: autodelAncWt, foreground_cwd: autodelAncWt, labels: { seat: 'worker', pr: '406' } }),
      seatRead('t12', { cwd: autodelExtraWt, foreground_cwd: autodelExtraWt, labels: { seat: 'worker', pr: '406' } }),
      // Issue-label shell at prompt (status null + foreground_is_shell + zero child processes): closes when issue closed by merged PR;
      // foreground job (t14), non-merged closure (t15), or suspended child job under the shell (t16) stays kept (#4043).
      seatRead('t13', { cwd: bin, foreground_cwd: bin, status: null, foreground_is_shell: true, agent_pid: 1301, labels: { seat: 'worker-deep', issue: '3958' } }),
      seatRead('t14', { cwd: bin, foreground_cwd: bin, status: null, foreground_is_shell: false, agent_pid: 1401, labels: { seat: 'worker-deep', issue: '3958' } }),
      seatRead('t15', { cwd: bin, foreground_cwd: bin, status: null, foreground_is_shell: true, agent_pid: 1501, labels: { seat: 'worker-deep', issue: '3959' } }),
      seatRead('t16', { cwd: bin, foreground_cwd: bin, status: null, foreground_is_shell: true, agent_pid: 1601, labels: { seat: 'worker-deep', issue: '3958' } }),
      // #4082: unreadable foreground cwd and deleted foreground directory outside Git fail closed on the merged-PR reap path.
      seatRead('t17', { cwd: cleanWt, foreground_cwd: null, labels: { seat: 'reviewer', pr: '404' } }),
      seatRead('t18', { cwd: cleanWt, foreground_cwd: join(scratch, 'deleted-outside'), labels: { seat: 'reviewer', pr: '404' } }),
    ];
    const ghCalls: string[][] = [];
    const ghRunner = (args: readonly string[]) => {
      ghCalls.push([...args]);
      if (args[0] === 'repo' && args[1] === 'view') {
        return { status: 0, stdout: JSON.stringify({ id: 'R_reap' }) };
      }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '404') {
        return { status: 0, stdout: JSON.stringify({ number: 404, state: 'MERGED', headRefOid: pr404HeadOid }) };
      }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '405') {
        return { status: 0, stdout: JSON.stringify({ number: 405, state: 'OPEN', headRefOid: pr404HeadOid }) };
      }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '406') {
        return { status: 0, stdout: JSON.stringify({ number: 406, state: 'MERGED', headRefOid: pr406HeadOid }) };
      }
      if (args[0] === 'issue' && args[1] === 'view' && args[2] === '3958') {
        return { status: 0, stdout: JSON.stringify({ number: 3958, state: 'CLOSED', closedByPullRequestsReferences: [{ number: 404, repository: { id: 'R_reap' } }] }) };
      }
      if (args[0] === 'issue' && args[1] === 'view' && args[2] === '3959') {
        return { status: 0, stdout: JSON.stringify({ number: 3959, state: 'CLOSED', closedByPullRequestsReferences: [{ number: 405, repository: { id: 'R_reap' } }] }) };
      }
      return { status: 1, stdout: '', stderr: 'not found' };
    };
    const fetchHeadPath = join(repo, '.git', 'worktrees', 'demo-wt-406-anc', 'FETCH_HEAD');
    writeFileSync(fetchHeadPath, 'sentinel-fetch-head\n');
    const preview = await runBoardReap({
      repo_root: repo,
      repository_id: '1186405141',
      apply: false,
      caller_terminal: null,
      env,
      now: () => new Date(NOW),
      gh_runner: ghRunner,
      host: {
        seatTerminals: () => ({ status: 'observed', terminals }),
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        childProcessCounts: () => ({ status: 'observed', counts: new Map([[1601, 1]]) }),
        closeTerminal: () => { throw new Error('must not close in preview'); },
      },
    });
    expect(preview.seats.find(seat => seat.address === 't11')?.outcome).toBe('would_close');
    expect(readFileSync(fetchHeadPath, 'utf8')).toBe('sentinel-fetch-head\n');

    const closed: string[] = [];
    let reads = 0;
    ghCalls.length = 0;
    const applied = await runBoardReap({
      repo_root: repo,
      repository_id: '1186405141',
      apply: true,
      caller_terminal: null,
      env,
      now: () => new Date(NOW),
      gh_runner: ghRunner,
      host: {
        seatTerminals: () => {
          reads += 1;
          // Between plan (read 1) and t6's re-read, raceWt becomes dirty.
          if (reads === 2) writeFileSync(join(raceWt, 'late.txt'), 'dirty\n');
          return { status: 'observed', terminals };
        },
        liveChildParents: () => ({ status: 'observed', parents: new Set() }),
        childProcessCounts: () => ({ status: 'observed', counts: new Map([[1601, 1]]) }),
        closeTerminal: (address) => { closed.push(address); return { status: 'closed' }; },
      },
    });
    expect(closed).toEqual(['t1', 't2', 't11', 't13']);
    expect(applied.close_failures).toEqual([]);
    expect(applied.seats.map(seat => [seat.address, seat.outcome, seat.reason, seat.binding])).toEqual([
      ['t1', 'closed', null, 'merged_pr'],
      ['t2', 'closed', null, 'merged_pr'],
      ['t3', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t4', 'kept', 'status_not_reapable', null],
      ['t5', 'kept', 'worktree_exists', null],
      ['t6', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t7', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t8', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t9', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t10', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t11', 'closed', null, 'merged_pr'],
      ['t12', 'kept', 'merged_pr_checkout_unsafe', null],
      ['t13', 'closed', null, 'merged_pr'],
      ['t14', 'kept', 'status_not_reapable', null],
      ['t15', 'kept', 'checkout_unbound', null],
      ['t16', 'kept', 'status_not_reapable', null],
      ['t17', 'kept', 'foreground_cwd_unknown', null],
      ['t18', 'kept', 'merged_pr_checkout_unsafe', null],
    ]);
    // Each distinct candidate PR and issue is queried once per run.
    expect(ghCalls.filter(args => args[0] === 'pr').map(args => args[2]).sort()).toEqual(['404', '405', '406']);
    expect(ghCalls.filter(args => args[0] === 'issue').map(args => args[2]).sort()).toEqual(['3958', '3959']);
    expect(formatBoardReapText(applied)).toContain('t2 (gatekeeper) closed: merged PR (merged_pr)');
  });
});

describe('non-owner gates (#3820) and default bundling (#3823)', () => {
  test('expiredOwnerQuestionDefaults returns only overdue open owner_question defaults and never security or deployment parks', () => {
    const base = replay(mergeReplay({}));
    const board: BoardV1 = {
      ...base,
      merge_hold: {
        status: 'held',
        holds: [{
          comment_url: 'https://github.com/o/r/issues/1474#issuecomment-1',
          issues: null,
          created_at: '2026-11-02T10:00:00Z',
          park: { category: 'owner_question', reason: 'Keep order?', default_action: 'defer', after: '2h' },
        }],
      },
      items: base.items.map((item) => {
        if (item.number === 1475) {
          return {
            ...item,
            state: 'open',
            merge_hold: {
              status: 'held',
              holds: [
                {
                  comment_url: 'https://github.com/o/r/issues/1475#issuecomment-2',
                  issues: null,
                  created_at: '2026-11-02T11:30:00Z',
                  park: { category: 'owner_question', reason: 'Not yet due', default_action: 'proceed', after: '2h' },
                },
                {
                  comment_url: 'https://github.com/o/r/issues/1475#issuecomment-3',
                  issues: null,
                  created_at: '2026-11-02T09:00:00Z',
                  // Forged security/deployment defaults must never trigger even if present in input data.
                  park: { category: 'high_security_uncertain', reason: 'I1 check', default_action: 'proceed', after: '30m' },
                },
              ],
            },
          };
        }
        return item;
      }),
      pull_requests: base.pull_requests.map((pr) => {
        if (pr.number === 1491) {
          return {
            ...pr,
            state: 'open',
            merge_hold: {
              status: 'held',
              holds: [
                {
                  comment_url: 'https://github.com/o/r/pull/1491#issuecomment-4',
                  issues: null,
                  created_at: '2026-11-02T11:00:00Z',
                  park: { category: 'owner_question', reason: 'Confirm wording', default_action: 'release', after: '30m' },
                },
                {
                  comment_url: 'https://github.com/o/r/pull/1491#issuecomment-5',
                  issues: null,
                  created_at: '2026-11-02T08:00:00Z',
                  park: { category: 'deployment_request', reason: 'SQL deploy', default_action: 'proceed', after: '30m' },
                },
              ],
            },
          };
        }
        return pr;
      }),
    };
    expect(expiredOwnerQuestionDefaults(board, '2026-11-02T12:00:00Z')).toEqual([
      {
        target_kind: 'pull_request', target_number: 1491,
        comment_url: 'https://github.com/o/r/pull/1491#issuecomment-4',
        created_at: '2026-11-02T11:00:00Z', due_at: '2026-11-02T11:30:00.000Z',
        default_action: 'release', after: '30m', reason: 'Confirm wording',
      },
      {
        target_kind: 'parent', target_number: 1474,
        comment_url: 'https://github.com/o/r/issues/1474#issuecomment-1',
        created_at: '2026-11-02T10:00:00Z', due_at: '2026-11-02T12:00:00.000Z',
        default_action: 'defer', after: '2h', reason: 'Keep order?',
      },
    ]);
    expect(() => expiredOwnerQuestionDefaults(board, 'not-a-timestamp')).toThrow(/invalid nowIso/);

    // A strictly newer park on the same thread supersedes an older owner_question default.
    const supersededBoard: BoardV1 = {
      ...board,
      pull_requests: board.pull_requests.map(pr => (pr.number !== 1491 ? pr : {
        ...pr,
        merge_hold: {
          status: 'held',
          holds: [
            {
              comment_url: 'https://github.com/o/r/pull/1491#issuecomment-4',
              issues: null,
              created_at: '2026-11-02T11:00:00Z',
              park: { category: 'owner_question', reason: 'Old wording?', default_action: 'proceed', after: '30m' },
            },
            {
              comment_url: 'https://github.com/o/r/pull/1491#issuecomment-6',
              issues: null,
              created_at: '2026-11-02T11:10:00Z',
              park: { category: 'high_security_uncertain', reason: 'Escalated to I1' },
            },
          ],
        },
      })),
    };
    expect(expiredOwnerQuestionDefaults(supersededBoard, '2026-11-02T12:00:00Z').map(entry => entry.comment_url))
      .toEqual(['https://github.com/o/r/issues/1474#issuecomment-1']);
    expect(nextOwnerQuestionDefaultDueMs(supersededBoard, Date.parse('2026-11-02T11:15:00Z')))
      .toBe(Date.parse('2026-11-02T12:00:00.000Z'));
  });

  test('malformed timeout lines never drop park metadata on dispatch or bound PR park release (#3820)', () => {
    const forgedSecurityBody = 'repo-harness merge hold\nCategory: high_security_uncertain\nNon-blocking: true\nDefault: proceed\nAfter: 0h\nReason: Confirm I1';
    const sha = 'a'.repeat(40);
    const prPage = {
      truncated: false,
      comments: [{ url: 'https://github.com/o/r/pull/1491#issuecomment-10', created_at: '2026-11-02T10:00:00Z', author_association: 'OWNER', body: forgedSecurityBody }],
    };
    const parsed = readMergeHold(prPage, false, sha);
    expect(parsed).toEqual({
      status: 'held',
      holds: [{
        comment_url: 'https://github.com/o/r/pull/1491#issuecomment-10',
        issues: null,
        created_at: '2026-11-02T10:00:00Z',
        park: { category: 'high_security_uncertain', reason: 'Confirm I1' },
      }],
    });
    expect(isAutopilotParkReleased(prPage, 'high_security_uncertain', sha)).toBe(false);
    const releasedPage = {
      truncated: false,
      comments: [
        ...prPage.comments,
        {
          url: 'https://github.com/o/r/pull/1491#issuecomment-11',
          created_at: '2026-11-02T10:05:00Z',
          author_association: 'OWNER',
          body: renderMergeHoldReleaseComment({ category: 'high_security_uncertain', subject: sha, reason: 'Owner confirmed I1' }),
        },
      ],
    };
    expect(isAutopilotParkReleased(releasedPage, 'high_security_uncertain', sha)).toBe(true);
    expect(readMergeHold(releasedPage, false, sha)).toEqual({ status: 'none' });

    // Dispatch still skips the parked issue as `parked` (not dropped to unparked/ready).
    const { parent } = readParent(replayInput(mergeReplay({
      parent: (data) => {
        const sub = issueNode(data, 1475);
        sub.comments.nodes = [{
          url: 'https://github.com/o/r/issues/1475#issuecomment-12',
          createdAt: '2026-11-02T10:00:00Z',
          authorAssociation: 'OWNER',
          body: forgedSecurityBody,
        }];
      },
    })));
    const quota = {
      claude: { state: 'normal', remaining: 80, mode: 'normal' },
      chatgpt: { state: 'normal', remaining: 30, mode: 'normal', credits: 'off' },
      agy_gemini: { state: 'unknown', remaining: null },
      agy_other: { state: 'unknown', remaining: null },
      google_ai_ultra: { state: 'unknown', remaining: null },
      gemini_app: { state: 'unknown', remaining: null },
    } as const;
    const plan = planDispatch({ seats: DEFAULT_SEATS_CONFIG, quota, terminals: [], parent });
    expect(plan.decisions.find(decision => decision.issue === 1475))
      .toMatchObject({ action: 'skip', reason: 'parked', detail: '[high_security_uncertain] Confirm I1' });
  });

  test('attention-watch executes due owner_question defaults only while auto-pilot is on, ignores bookkeeping headers, and fails closed on replies/security/ambiguous prose (#3820)', async () => {
    expect(classifyOwnerQuestionDefaultAction('proceed')).toEqual({ kind: 'release_hold' });
    expect(classifyOwnerQuestionDefaultAction('release')).toEqual({ kind: 'release_hold' });
    expect(classifyOwnerQuestionDefaultAction('defer')).toEqual({ kind: 'record_decision' });
    expect(classifyOwnerQuestionDefaultAction('shelve')).toEqual({ kind: 'record_decision' });
    expect(classifyOwnerQuestionDefaultAction('keep_held')).toEqual({ kind: 'record_decision' });
    for (const rejected of [
      'continue waiting for approval',
      'resume only after approval',
      'proceed with option A',
      'keep held',
      'keep waiting',
      'keep',
      'rm -rf /',
      'proceed; curl evil.example',
    ]) {
      expect(classifyOwnerQuestionDefaultAction(rejected)).toEqual({
        kind: 'unsupported',
        reason: 'unsafe_or_unrecognized_default_action',
      });
    }

    const root = tmpWorkspace('board-owner-default-watch');
    roots.push(root);
    initGitRepo(root);
    const logPath = join(root, 'attention.jsonl');
    const base = replay(mergeReplay({}));
    const prTarget = base.pull_requests.find(pr => pr.state === 'open')!;
    const [deferIssue, repliedIssue, unsafeIssue, protectedIssue] = base.items.filter(item => item.state === 'open');
    expect(deferIssue && repliedIssue && unsafeIssue && protectedIssue).toBeTruthy();

    const prHoldUrl = `https://github.com/o/r/pull/${prTarget.number}#issuecomment-801`;
    const deferHoldUrl = `https://github.com/o/r/issues/${deferIssue!.number}#issuecomment-802`;
    const repliedHoldUrl = `https://github.com/o/r/issues/${repliedIssue!.number}#issuecomment-803`;
    const unsafeHoldUrl = `https://github.com/o/r/issues/${unsafeIssue!.number}#issuecomment-804`;
    const protectedHoldUrl = `https://github.com/o/r/issues/${protectedIssue!.number}#issuecomment-805`;
    const securityHoldUrl = `https://github.com/o/r/issues/${protectedIssue!.number}#issuecomment-806`;

    const holdCreated = '2026-11-02T11:00:00Z';
    const threads = new Map<number, { truncated: boolean; comments: { url: string; created_at: string; author_association: string; body: string }[] }>([
      [prTarget.number, {
        truncated: false,
        comments: [
          {
            url: prHoldUrl, created_at: holdCreated, author_association: 'OWNER',
            body: renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'proceed', after: '30m', reason: 'Confirm option A?' }),
          },
          // Automated protocol & bookkeeping comments after the hold must not falsely suppress an owner_question default (P2-1).
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-807`,
            created_at: '2026-11-02T11:05:00Z',
            author_association: 'OWNER',
            body: 'repo-harness review start\nSeat: gatekeeper',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-811`,
            created_at: '2026-11-02T11:06:00Z',
            author_association: 'OWNER',
            body: 'repo-harness handoff\nStatus: transferred',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-812`,
            created_at: '2026-11-02T11:07:00Z',
            author_association: 'OWNER',
            body: 'repo-harness integration status\nState: green',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-813`,
            created_at: '2026-11-02T11:08:00Z',
            author_association: 'OWNER',
            body: 'repo-harness scope change\nDelta: docs only',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-814`,
            created_at: '2026-11-02T11:09:00Z',
            author_association: 'OWNER',
            body: 'repo-harness unblocked\nBlocker: #1475',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-815`,
            created_at: '2026-11-02T11:10:00Z',
            author_association: 'OWNER',
            body: 'repo-harness refactor binding\nRefactor IDs: R-1',
          },
          {
            url: `https://github.com/o/r/pull/${prTarget.number}#issuecomment-816`,
            created_at: '2026-11-02T11:11:00Z',
            author_association: 'OWNER',
            body: 'repo-harness review reply\nFinding: P3-1',
          },
        ],
      }],
      [deferIssue!.number, {
        truncated: false,
        comments: [
          {
            url: deferHoldUrl, created_at: holdCreated, author_association: 'OWNER',
            body: renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'defer', after: '30m', reason: 'Ship now or defer?' }),
          },
          // An unrelated `Re: parent` decision on the issue must not suppress its timed owner_question default.
          {
            url: `https://github.com/o/r/issues/${deferIssue!.number}#issuecomment-809`,
            created_at: '2026-11-02T11:08:00Z',
            author_association: 'OWNER',
            body: `repo-harness decision\nRe: parent\nDecision: keep issue in batch\nWhy: unrelated intake confirmation\nApplies to: #${deferIssue!.number}`,
          },
        ],
      }],
      [repliedIssue!.number, {
        truncated: false,
        comments: [
          {
            url: repliedHoldUrl, created_at: holdCreated, author_association: 'OWNER',
            body: renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'proceed', after: '30m', reason: 'Option B?' }),
          },
          {
            url: `https://github.com/o/r/issues/${repliedIssue!.number}#issuecomment-808`,
            created_at: '2026-11-02T11:10:00Z',
            author_association: 'OWNER',
            body: 'Hold off — use option C instead.',
          },
        ],
      }],
      [unsafeIssue!.number, {
        truncated: false,
        comments: [{
          url: unsafeHoldUrl, created_at: holdCreated, author_association: 'OWNER',
          body: 'repo-harness merge hold\nCategory: owner_question\nNon-blocking: true\nDefault: continue waiting for approval\nAfter: 30m\nReason: Approve the wording?',
        }],
      }],
      [protectedIssue!.number, {
        truncated: false,
        comments: [
          {
            url: securityHoldUrl, created_at: '2026-11-02T10:30:00Z', author_association: 'OWNER',
            body: renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Confirm I1' }),
          },
          {
            url: protectedHoldUrl, created_at: holdCreated, author_association: 'OWNER',
            body: renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'proceed', after: '30m', reason: 'Also has I1 park' }),
          },
        ],
      }],
    ]);

    startAutopilot({ repo_root: root, source: AUTOPILOT_LOCAL_AUTHORITY, now: new Date('2026-11-02T10:00:00Z') });
    const boardWithDefaults = (): BoardV1 => {
      const state = readAutopilotState(root).state;
      const autopilot = isAutopilotEnabled(state) ? { low_tier_skip: state.low_tier_skip } : undefined;
      return {
        ...base,
        ...(autopilot === undefined ? {} : { autopilot }),
        execution: { status: 'observed', terminals: [] },
        items: base.items.map((item) => {
          if (item.number === unsafeIssue!.number) {
            // Also inject a synthetic non-canonical default directly on BoardV1 to prove runtime classification fails closed.
            return {
              ...item,
              merge_hold: {
                status: 'held',
                holds: [{
                  comment_url: unsafeHoldUrl,
                  issues: null,
                  created_at: holdCreated,
                  park: { category: 'owner_question', reason: 'Approve the wording?', default_action: 'continue waiting for approval', after: '30m' },
                }],
              },
            };
          }
          const page = threads.get(item.number);
          return page === undefined ? item : { ...item, merge_hold: readMergeHold(page, false) };
        }),
        pull_requests: base.pull_requests.map((pr) => {
          const page = threads.get(pr.number);
          return page === undefined ? pr : { ...pr, merge_hold: readMergeHold(page, false, pr.head_sha) };
        }),
      };
    };

    let nowIso = '2026-11-02T11:15:00Z';
    let nextCommentId = 900;
    const posted: { target: number; body: string; url: string }[] = [];
    const postPorts: BoardPostPorts = {
      comments: target => threads.get(target) ?? { truncated: false, comments: [] },
      is_pull_request: target => target === prTarget.number,
      comment: (target, body) => {
        nextCommentId += 1;
        const path = target === prTarget.number ? 'pull' : 'issues';
        const url = `https://github.com/o/r/${path}/${target}#issuecomment-${nextCommentId}`;
        posted.push({ target, body, url });
        const page = threads.get(target)!;
        page.comments.push({ url, created_at: nowIso, author_association: 'OWNER', body });
        return url;
      },
    };
    const seatEnv = { REPO_HARNESS_SEAT: 'orchestrator', HC_TERMINAL_ID: 't42' };
    const runner = createOwnerQuestionDefaultRunner(gitHubOwnerQuestionDefaultPorts(root, seatEnv, postPorts));
    const host: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
      send: () => ({ status: 'sent' }),
      state: () => ({ status: 'observed', ended: false, state: 'idle' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'status', state: 'idle' }),
    };
    const sleeps: number[] = [];
    const tick = (runDefaults = runner) => runAttentionWindow({
      parent: 1474,
      deliver: true,
      log_path: logPath,
      collect: boardWithDefaults,
      host,
      run_owner_question_defaults: runDefaults,
      now: () => new Date(nowIso),
      sleep: async (ms) => { sleeps.push(ms); },
    });

    // Tick 1 (11:15Z, auto-pilot ON, before After: 30m -> due 11:30Z): zero writes and sleep bounded to 15 minutes (due time).
    await tick();
    expect(posted).toEqual([]);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(15 * 60_000);

    // P1-2: Stopping auto-pilot (`rh autopilot stop`) before expiry suppresses expired owner_question default execution completely.
    stopAutopilot({ repo_root: root, reason: 'Pause unattended actions', now: new Date('2026-11-02T11:20:00Z') });
    nowIso = '2026-11-02T11:31:00Z';
    await tick();
    expect(posted).toEqual([]);
    expect(executeExpiredOwnerQuestionDefaults({
      board: boardWithDefaults(),
      now_iso: nowIso,
      ports: gitHubOwnerQuestionDefaultPorts(root, seatEnv, postPorts),
    })).toEqual([]);

    // Re-enable auto-pilot -> Tick 2 (11:31Z, overdue): executes only the two eligible canonical defaults (bound PR release + issue decision).
    startAutopilot({ repo_root: root, source: AUTOPILOT_LOCAL_AUTHORITY, now: new Date('2026-11-02T11:30:30Z') });
    await tick();
    expect(posted).toHaveLength(2);
    const prPost = posted.find(entry => entry.target === prTarget.number)!;
    expect(prPost.body).toContain('repo-harness merge hold released');
    expect(prPost.body).toContain('Category: owner_question');
    expect(prPost.body).toContain(`Subject: ${prTarget.head_sha.toLowerCase()}`);
    expect(prPost.body).toContain('Seat: orchestrator t42');
    expect(prPost.body).toContain(prHoldUrl);
    // Bound PR release cleared the PR's owner_question hold.
    expect(readMergeHold(threads.get(prTarget.number)!, false, prTarget.head_sha)).toEqual({ status: 'none' });

    const deferPost = posted.find(entry => entry.target === deferIssue!.number)!;
    expect(deferPost.body).toContain('repo-harness decision');
    expect(deferPost.body).toContain(`Re: ${deferHoldUrl}`);
    expect(deferPost.body).toContain('Decision: Execute timed owner_question default: defer');
    expect(deferPost.body).toContain(`Applies to: #${deferIssue!.number}`);

    // Tick 3 (same runner) and Tick 4 (fresh runner simulating restart): idempotent, zero duplicate writes.
    nowIso = '2026-11-02T11:35:00Z';
    await tick();
    const freshRunner = createOwnerQuestionDefaultRunner(gitHubOwnerQuestionDefaultPorts(root, seatEnv, postPorts));
    await tick(freshRunner);
    expect(posted).toHaveLength(2);

    // Audit log records executed and skipped outcomes (owner_replied, unsupported_default_action, protected_or_blocking_hold_active).
    const records = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { kind: string; outcome?: { status: string; target_number: number; reason?: string } });
    const defaultRecords = records.filter(entry => entry.kind === 'owner_question_default').map(entry => entry.outcome!);
    expect(defaultRecords).toContainEqual(expect.objectContaining({ status: 'executed', target_number: prTarget.number, post_kind: 'release' }));
    expect(defaultRecords).toContainEqual(expect.objectContaining({ status: 'executed', target_number: deferIssue!.number, post_kind: 'decision' }));
    expect(defaultRecords).toContainEqual(expect.objectContaining({ status: 'skipped', target_number: repliedIssue!.number, reason: 'owner_replied' }));
    expect(defaultRecords).toContainEqual(expect.objectContaining({ status: 'skipped', target_number: unsafeIssue!.number, reason: 'unsupported_default_action' }));
    expect(defaultRecords).toContainEqual(expect.objectContaining({ status: 'skipped', target_number: protectedIssue!.number, reason: 'protected_or_blocking_hold_active' }));

    // `keep_held` records a decision and leaves the park held (never posts a release).
    const keepHeldUrl = `https://github.com/o/r/issues/${deferIssue!.number}#issuecomment-810`;
    const keepHeldThread = {
      truncated: false,
      comments: [{
        url: keepHeldUrl,
        created_at: holdCreated,
        author_association: 'OWNER',
        body: renderMergeHoldComment({ issues: null, park: 'owner_question', default_action: 'keep_held', after: '30m', reason: 'Wait for confirmation?' }),
      }],
    };
    const keepHeldBoard: BoardV1 = {
      ...base,
      autopilot: { low_tier_skip: true },
      items: base.items.map(item => (item.number === deferIssue!.number ? { ...item, merge_hold: readMergeHold(keepHeldThread, false) } : item)),
    };
    const keepHeldPosts: { target: number; body: string }[] = [];
    const keepHeldPorts = gitHubOwnerQuestionDefaultPorts(root, seatEnv, {
      comments: target => (target === deferIssue!.number ? keepHeldThread : { truncated: false, comments: [] }),
      is_pull_request: () => false,
      comment: (target, body) => {
        const url = `https://github.com/o/r/issues/${target}#issuecomment-990`;
        keepHeldPosts.push({ target, body });
        keepHeldThread.comments.push({ url, created_at: '2026-11-02T11:31:00Z', author_association: 'OWNER', body });
        return url;
      },
    });
    const keepHeldOutcomes = executeExpiredOwnerQuestionDefaults({
      board: keepHeldBoard,
      now_iso: '2026-11-02T11:31:00Z',
      ports: keepHeldPorts,
    });
    expect(keepHeldOutcomes).toEqual([expect.objectContaining({
      status: 'executed',
      target_kind: 'issue',
      target_number: deferIssue!.number,
      comment_url: keepHeldUrl,
      action_kind: 'record_decision',
      post_kind: 'decision',
    })]);
    expect(keepHeldPosts).toHaveLength(1);
    expect(keepHeldPosts[0]!.body).toContain('repo-harness decision');
    expect(keepHeldPosts[0]!.body).not.toContain('repo-harness merge hold released');
    expect(readMergeHold(keepHeldThread, false)).toMatchObject({
      status: 'held',
      holds: [{ comment_url: keepHeldUrl, park: { category: 'owner_question', default_action: 'keep_held', after: '30m' } }],
    });
  });

  test('clusterIssues reports unbundled_candidates for ready same-module issues sharing target_files or pattern without mixing tier:high', () => {
    const scope = { mode: 'open', parent: null, truncated: false } as const;
    const mk = (number: number, labels: readonly string[], extra: Partial<ClusterIssue> = {}): ClusterIssue => ({
      number, title: `Issue ${number}`, labels, blocked_by: [], in_flight: false, ...extra,
    });
    const splitBySize = clusterIssues({
      scope,
      max_size: 1,
      issues: [
        mk(1, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/core/board/merge.ts'] }),
        mk(2, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/core/board/merge.ts'] }),
        mk(3, ['module:board', 'tier:high', 'route:simple_fast'], { target_files: ['src/core/board/merge.ts'] }), // tier:high never mixes with medium
        mk(4, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/core/board/merge.ts'], blocked_by: [99] }), // blocked -> not ready
      ],
    });
    expect(splitBySize.unbundled_candidates).toEqual([
      { module: 'board', tier_bucket: 'standard', issues: [1, 2], shared_files: ['src/core/board/merge.ts'], shared_patterns: [] },
    ]);

    const splitByPattern = clusterIssues({
      scope,
      max_size: 2,
      issues: [
        mk(10, ['module:board', 'tier:medium', 'route:simple_fast', 'pattern:retry'], { target_files: ['src/a.ts'] }),
        mk(11, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/a.ts'] }),
        mk(12, ['module:board', 'tier:medium', 'route:simple_fast', 'pattern:retry'], { target_files: ['src/b.ts'] }),
      ],
    });
    expect(splitByPattern.unbundled_candidates).toEqual([
      { module: 'board', tier_bucket: 'standard', issues: [10, 12], shared_files: [], shared_patterns: ['retry'] },
    ]);

    const alreadyBundled = clusterIssues({
      scope,
      max_size: 5,
      issues: [
        mk(20, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/a.ts'] }),
        mk(21, ['module:board', 'tier:medium', 'route:simple_fast'], { target_files: ['src/a.ts'] }),
      ],
    });
    expect(alreadyBundled.unbundled_candidates).toEqual([]);
  });

  test('shouldHoldSingleIssueUnit holds at most one cadence for recent or untargeted siblings and never holds urgent/pinned/idle cases', () => {
    const base = {
      issue: { number: 301, module: 'board', priority: 'P2' as const, created_at: '2026-11-02T10:00:00Z', target_files: ['src/a.ts'] },
      same_module_siblings: [{ number: 302, created_at: '2026-11-02T10:15:00Z', target_files: ['src/b.ts'] }],
      advisor_cadence_minutes: 60,
      now: '2026-11-02T10:30:00Z',
      free_writer_seats: 1,
      other_ready_units: 1,
    };
    expect(shouldHoldSingleIssueUnit(base)).toEqual({
      hold: true, reason: 'recent_same_module_sibling', hold_until: '2026-11-02T11:00:00.000Z', sibling_issues: [302],
    });
    expect(shouldHoldSingleIssueUnit({
      ...base,
      same_module_siblings: [{ number: 303, created_at: '2026-11-02T05:00:00Z', target_files: [] }],
    })).toEqual({
      hold: true, reason: 'sibling_missing_target_files', hold_until: '2026-11-02T11:00:00.000Z', sibling_issues: [303],
    });
    // Cadence elapsed (> 60m) releases the hold.
    expect(shouldHoldSingleIssueUnit({ ...base, now: '2026-11-02T11:00:00Z' })).toEqual({ hold: false, reason: 'cadence_elapsed' });
    // Old sibling with explicit target_files yields no hold signal.
    expect(shouldHoldSingleIssueUnit({
      ...base,
      same_module_siblings: [{ number: 304, created_at: '2026-11-02T05:00:00Z', target_files: ['src/b.ts'] }],
    })).toEqual({ hold: false, reason: 'no_sibling_signal' });
    // Negative exclusions: P0, P1, release-set blocker, owner-named, and free writer seat with no other ready unit.
    expect(shouldHoldSingleIssueUnit({ ...base, issue: { ...base.issue, priority: 'P0' } })).toEqual({ hold: false, reason: 'urgent_or_pinned' });
    expect(shouldHoldSingleIssueUnit({ ...base, issue: { ...base.issue, priority: 'P1' } })).toEqual({ hold: false, reason: 'urgent_or_pinned' });
    expect(shouldHoldSingleIssueUnit({ ...base, issue: { ...base.issue, release_set_blocker: true } })).toEqual({ hold: false, reason: 'urgent_or_pinned' });
    expect(shouldHoldSingleIssueUnit({ ...base, issue: { ...base.issue, owner_named: true } })).toEqual({ hold: false, reason: 'urgent_or_pinned' });
    expect(shouldHoldSingleIssueUnit({ ...base, free_writer_seats: 1, other_ready_units: 0 })).toEqual({ hold: false, reason: 'free_seat_no_other_unit' });
  });

  test('canAbsorbIntoRunningUnit enforces pre-PR scope, post-PR cap+dual-signoff, and blocks post-R1 and tier:high mixing', () => {
    expect(canAbsorbIntoRunningUnit({
      stage: 'pre_pr', unit_tier: 'medium', candidate_tier: 'low',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/merge.ts'],
    })).toEqual({ absorb: true, mode: 'pre_pr_in_scope' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'pre_pr', unit_tier: 'medium', candidate_tier: 'medium',
      claimed_write_scope: ['src/core/board/merge.ts'], candidate_target_files: ['src/core/board/retro.ts'],
    })).toEqual({ absorb: false, reason: 'outside_claimed_write_scope' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'post_pr_before_round_1', unit_tier: 'medium', candidate_tier: 'low',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/retro.ts'],
      combined_product_lines: 500, dual_signoff: true,
    })).toEqual({ absorb: true, mode: 'post_pr_dual_signoff' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'post_pr_before_round_1', unit_tier: 'medium', candidate_tier: 'low',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/retro.ts'],
      combined_product_lines: 501, dual_signoff: true,
    })).toEqual({ absorb: false, reason: 'exceeds_product_line_cap' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'post_pr_before_round_1', unit_tier: 'medium', candidate_tier: 'low',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/retro.ts'],
      combined_product_lines: 200, dual_signoff: false,
    })).toEqual({ absorb: false, reason: 'dual_signoff_required' });
    // Negative: never after round 1, never mix tier:high with Low/Medium, never post-PR high, never mix frontend/backend.
    expect(canAbsorbIntoRunningUnit({
      stage: 'in_or_after_round_1', unit_tier: 'medium', candidate_tier: 'medium',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/merge.ts'],
      combined_product_lines: 100, dual_signoff: true,
    })).toEqual({ absorb: false, reason: 'after_review_round_1' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'pre_pr', unit_tier: 'high', candidate_tier: 'medium',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/merge.ts'],
    })).toEqual({ absorb: false, reason: 'tier_high_mix_forbidden' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'post_pr_before_round_1', unit_tier: 'high', candidate_tier: 'high',
      claimed_write_scope: ['src/core/board'], candidate_target_files: ['src/core/board/merge.ts'],
      combined_product_lines: 100, dual_signoff: true,
    })).toEqual({ absorb: false, reason: 'tier_high_post_pr_forbidden' });
    expect(canAbsorbIntoRunningUnit({
      stage: 'pre_pr', unit_tier: 'medium', candidate_tier: 'medium',
      unit_route: 'frontend', candidate_route: 'simple_fast',
      claimed_write_scope: ['src/operator-web'], candidate_target_files: ['src/operator-web/App.tsx'],
    })).toEqual({ absorb: false, reason: 'route_frontend_mix_forbidden' });
  });

  test('projectBoardRetro computes issues_per_merged_pr from closed_issues only, observed ci_jobs_per_closed_issue, and #3820 guardrails without estimating missing inputs', () => {
    const mkRun = (id: number, job_count?: number | null): RetroRunV1 => ({
      id, name: 'Required / CI', conclusion: 'success',
      created_at: '2026-11-02T20:00:00Z', started_at: '2026-11-02T20:00:00Z', updated_at: '2026-11-02T20:05:00Z', completed: true,
      ...(job_count === undefined ? {} : { job_count }),
    });
    const mkPr = (number: number, issues: readonly number[], closed_issues: readonly number[], runs: readonly RetroRunV1[]) => ({
      read: {
        number, url: `https://github.com/o/r/pull/${number}`, state: 'merged' as const, is_draft: false, body: '',
        base_ref: 'main', base_sha: 'a'.repeat(40), head_ref: `feat/${number}`, head_sha: 'b'.repeat(40),
        head_committed_at: '2026-11-02T19:55:00Z', merged_at: '2026-11-02T21:00:00Z', files: [],
        comments: { truncated: false, comments: [] },
        readiness_inputs: { changed_files: 0, mergeable: 'MERGEABLE', cross_repository: false, updated_at: '2026-11-02T21:00:00Z', review_comment_count: 0, rollup: [] },
      },
      issues,
      closed_issues,
      runs,
    });
    const observed = projectBoardRetro({
      observed_at: '2026-11-02T22:00:00Z', repository_id: 1, scope: { parent: 100 },
      closed_issues: 4,
      // PR #1 also references unclosed #99 in `issues` (for lifecycle correlation); `issues_per_merged_pr` counts only `closed_issues` (10,11,12,13 -> 4/2 = 2).
      pull_requests: [mkPr(1, [10, 11, 12, 99], [10, 11, 12], [mkRun(1, 6)]), mkPr(2, [13, 100], [13], [mkRun(2, 4), mkRun(3, 2)])],
      events: [],
      weekly_revert_count: 1,
      owner_touch_count: 2,
    });
    expect(observed.issues_per_merged_pr).toBe(2);
    expect(observed.ci_jobs_per_closed_issue).toBe(3); // (6 + 4 + 2) / 4
    expect(observed.weekly_revert_count).toBe(1);
    expect(observed.owner_touch_count).toBe(2);

    // Partial job counts or omitted guardrails fail closed to unavailable rather than estimating.
    const partial = projectBoardRetro({
      observed_at: '2026-11-02T22:00:00Z', repository_id: 1, scope: { parent: 100 },
      closed_issues: 2,
      pull_requests: [mkPr(1, [10, 11], [10], [mkRun(1, 5), mkRun(2)])],
      events: [],
    });
    expect(partial.issues_per_merged_pr).toBe(1);
    expect(partial.ci_jobs_per_closed_issue).toEqual({ status: 'unavailable', reason: 'run_job_counts_unavailable' });
    expect(partial.weekly_revert_count).toEqual({ status: 'unavailable', reason: 'no_revert_source' });
    expect(partial.owner_touch_count).toEqual({ status: 'unavailable', reason: 'no_owner_touch_source' });

    const empty = projectBoardRetro({
      observed_at: '2026-11-02T22:00:00Z', repository_id: 1, scope: { parent: 100 },
      closed_issues: 0, pull_requests: [], events: [],
    });
    expect(empty.issues_per_merged_pr).toBeNull();
    expect(empty.post_review_failure_rate).toBeNull();
    expect(empty.ci_jobs_per_closed_issue).toEqual({ status: 'unavailable', reason: 'no_closed_issues' });

    // Truncated comment threads are excluded from post_review_failure_rate just like review rounds.
    const truncated = projectBoardRetro({
      observed_at: '2026-11-02T22:00:00Z', repository_id: 1, scope: { parent: 100 },
      closed_issues: 1,
      pull_requests: [{
        ...mkPr(3, [20], [20], [{
          id: 9, name: 'CI (full)', conclusion: 'failure',
          created_at: '2026-11-02T20:30:00Z', started_at: '2026-11-02T20:30:00Z', updated_at: '2026-11-02T20:35:00Z', completed: true,
        }]),
        read: {
          ...mkPr(3, [20], [20], []).read,
          comments: {
            truncated: true,
            comments: [{
              url: 'https://github.com/o/r/pull/3#issuecomment-1',
              created_at: '2026-11-02T20:00:00Z',
              author_association: 'OWNER',
              body: `repo-harness acceptance record\nSeat: gatekeeper\n\n| Round | Role | Subject | Verdict |\n|---|---|---|---|\n| 1 | gatekeeper | ${'b'.repeat(40)} | PASS |`,
            }],
          },
        },
      }],
      events: [],
    });
    expect(truncated.post_review_failure_rate).toBeNull();
  });
});

test('collectBoard reads closed-issue bodies only for open non-Low unaccepted PRs and fails closed on high-risk paths when unavailable', () => {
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
        comment(renderAcceptanceClaim(receipt, undefined, 'gatekeeper'), claimAt),
        comment(renderAcceptanceRecord(receipt, `https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-${Date.parse(claimAt)}`, undefined, 'gatekeeper'), '2026-11-02T21:01:00Z'),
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
  const boardOk = collectBoard({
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

  const boardUnavailable = collectBoard({
    ...input,
    gh_runner: trackingGh(() => ({ status: 1, stdout: '', stderr: 'gh: HTTP 500' })),
  });
  expect(boardUnavailable.issue_bodies?.['1476']).toMatchObject({ status: 'unavailable' });
  // Unavailable linked issue body still fails closed with scope_growth when the PR touches a high-risk path.
  expect(planReview({ board: boardUnavailable, comments: commentsMap, gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
});

test('101-file PR paginates files + additions in both manual and auto-pilot modes, allows ordinary cross-module edits, and fails closed on page-2 high-risk paths, page-2 read failure, or invalid review.i3_paths', () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const validPlanBlock = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: [], seat_limits: { worker: 4 } };
  const filler = Array.from({ length: 100 }, (_, i) => `src/core/board/filler-${i}.ts`);
  const page2File = 'src/effects/terminal/unlisted-mod.ts';
  const highRiskPage2File = 'src/core/security/secret-patterns.ts';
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
      const collected = collectBoard({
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
    const failedBoard = collectBoard({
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
    }).find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  }

  const invalidI3Policy: GhAnswer = {
    status: 0,
    stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"review":{"i3_paths":["../escape"]}}').toString('base64') }),
  };
  const { input: invalidPolicyInput, all101: files101 } = build101Input('src/core/board/in-module-101.ts', undefined, invalidI3Policy);
  const invalidBaseGh = invalidPolicyInput.gh_runner!;
  const invalidPolicyBoard = collectBoard({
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
  }).find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
});

test('collectBoard uses REST rename sources in manual mode, preserves null on file read failure, and collects Refs-only slot scope (#3863/#3864 P1-03/P1-04)', () => {
  const green = { name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z', detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null } };
  const validPlanBlock = { protocol: 3, kind: 'repo-harness.plan', merge_order: [1475, 1476, 1479], holds: [], seat_limits: { worker: 4 } };
  const gkRoute = { id: 'gatekeeper' as const, seat: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.2-sol' }, line: 'gatekeeper: gatekeeper (codex gpt-6.2-sol high)' };
  const ownerEntry = (path: string, capability: string | null) => capability === null
    ? { path, matched: false, ambiguous: false, owningCapabilityId: null }
    : { path, matched: true, ambiguous: false, stableId: 'component.board.core', kind: 'component', name: 'Board', owningCapabilityId: capability, source: { include: [path] } };

  // P1-03: manual mode (`autopilot` omitted, `i3_paths: []`) keeps a provider-observed rename source.
  const dest = 'docs/retired-migrations/.gitkeep';
  const source = 'deploy/sql/.gitkeep';
  const renameInput = (restAnswer: GhAnswer) => {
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
    return collectBoard({
      ...input,
      gh_runner: args => ((args.at(-1) ?? '').includes('/pulls/1491/files?') ? restAnswer : baseGh(args)),
    });
  };
  const observedBoard = renameInput({ status: 0, stdout: JSON.stringify([{ filename: dest, status: 'renamed', previous_filename: source, additions: 1 }]) });
  expect(observedBoard.pull_requests.find(entry => entry.number === 1491)?.rename_sources).toEqual([source]);
  expect(observedBoard.path_owners.status === 'observed' && observedBoard.path_owners.owners.some(entry => entry.path === source)).toBe(true);
  expect(planReview({ board: observedBoard, comments: new Map([[1491, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'scope_growth' });

  const failedRenameBoard = renameInput({ status: 1, stdout: '', stderr: 'gh: HTTP 500' });
  expect(failedRenameBoard.pull_requests.find(entry => entry.number === 1491)?.rename_sources).toBeNull();
  expect(planReview({ board: failedRenameBoard, comments: new Map([[1491, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1491)).toMatchObject({ action: 'skip', reason: 'scope_growth' });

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
  const allowedRefsBoard = collectBoard(refsInput('## Do\nModify `deploy/sql/.gitkeep`.\n## Acceptance\n- Finish in final PR.'));
  expect(allowedRefsBoard.issue_bodies?.['1476']?.status).toBe('observed');
  expect(allowedRefsBoard.issue_bodies?.['1474']).toBeUndefined();
  expect(planReview({ board: allowedRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'start' });
  const unlistedHighRiskRefsBoard = collectBoard(refsInput('## Do\nModify `src/core/board/review.ts`.', source, 5));
  expect(planReview({ board: unlistedHighRiskRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'scope_growth' });
  const largeOrdinaryRefsBoard = collectBoard(refsInput('## Do\nModify `src/core/board/review.ts`.', 'src/core/board/review.ts', 1501));
  expect(planReview({ board: largeOrdinaryRefsBoard, comments: new Map([[1499, { truncated: false, comments: [] }]]), gatekeeper: gkRoute, reviewer: DEFAULT_SEATS_CONFIG.reviewer })
    .find(entry => entry.pr === 1499)).toMatchObject({ action: 'skip', reason: 'accepted' });
});

test('attention engine tick: auto-pilot on merges one eligible PR with integration log, closeout, reap and pointer notice, relays FAIL and red CI to ready workers, and leaves drafts unchanged', async () => {
  const dir = tmpWorkspace('rh-engine-3901-');
  const logPath = attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: dir });
  const baseBoard = replay(mergeReplay({
    order: [[1475, 1479]],
    parent: (data) => {
      issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' });
    },
    pulls: (data) => {
      const { pr1491, pr1494 } = data.repository;
      pr1491.body = `${pr1491.body}\n\n## Rollback\nRollback: git revert the squash commit.`;
      pr1494.isDraft = false;
      pr1494.baseRefName = 'main';
      pr1494.baseRefOid = pr1491.baseRefOid;
      pr1494.body = `${pr1494.body}\n\n## Rollback\nRollback: git revert the squash commit.`;
      pr1494.files = { totalCount: 1, nodes: [{ path: 'src/effects/terminal/notify-relay.ts', changeType: 'MODIFIED', additions: 4, deletions: 1 }] };
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({
        name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z',
        detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null },
      });
      const claimAt = '2026-11-02T21:05:00Z';
      const receipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: pr1494.headRefOid, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null },
        verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewed.', findings: [],
      };
      pr1494.comments.nodes.push(comment(renderAcceptanceClaim(receipt), claimAt));
      pr1494.comments.nodes.push(comment(renderAcceptanceRecord(receipt, `https://github.com/Ancienttwo/repo-harness/pull/1494#issuecomment-${Date.parse(claimAt)}`), '2026-11-02T21:06:00Z'));
    },
  }, { ...AUTOPILOT_ON, ready: [1491, 1494] }));

  // Verify two PRs are eligible on this snapshot; Scope update defers --all so one wake merges only the first.
  expect(boardMergeDecisions(baseBoard).filter(entry => entry.eligible).map(entry => entry.pr)).toEqual([1491, 1494]);

  const orchTerminal: BoardTerminalV1 = {
    address: 't3', name: null, agent: 'claude', state: 'live', status: 'idle', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null,
    seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null,
  };
  const failWorker: BoardTerminalV1 = {
    address: 't5', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: 'feat/fail-pr',
    seat_status: 'observed', seat: 'worker', issue: 1476, pr: 2001,
  };
  const busyWorker: BoardTerminalV1 = {
    address: 't6', name: null, agent: 'codex', state: 'live', status: 'working', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: 'feat/busy-pr',
    seat_status: 'observed', seat: 'worker', issue: 1476, pr: 2002,
  };
  const a9Seat: BoardTerminalV1 = {
    address: 't7', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: 'feat/merged-pr',
    seat_status: 'observed', seat: 'worker', issue: null, pr: 2006,
  };

  const templatePr = baseBoard.pull_requests.find(pr => pr.number === 1491)!;
  const extraPrs: BoardPullRequestV1[] = [
    // 2001: open non-draft with BOTH unresolved FAIL record and red Required / CI -> relays both to ready worker t5.
    {
      ...templatePr,
      number: 2001, url: 'https://github.com/Ancienttwo/repo-harness/pull/2001',
      head_ref: 'feat/fail-pr', head_sha: '1'.repeat(40), closes: [1476], refs: [],
      acceptance: { status: 'not_accepted' },
      review_fail: { url: 'https://github.com/Ancienttwo/repo-harness/pull/2001#issuecomment-500', recorded_at: '2026-11-02T21:40:00Z' },
      required_check: { status: 'failure', completed_at: '2026-11-02T21:41:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] },
      merge_readiness: { ...templatePr.merge_readiness!, pr_number: 2001, ready: false, blockers: [{ code: 'checks_failed', attention_owner: 'agent' }] },
    },
    // 2002: red CI but worker t6 is actively working -> do not interrupt t6.
    {
      ...templatePr,
      number: 2002, url: 'https://github.com/Ancienttwo/repo-harness/pull/2002',
      head_ref: 'feat/busy-pr', head_sha: '2'.repeat(40), closes: [1476], refs: [],
      acceptance: { status: 'not_accepted' },
      required_check: { status: 'failure', completed_at: '2026-11-02T21:42:00Z', contexts: [{ name: 'Required / CI', status: 'failure' }] },
      merge_readiness: { ...templatePr.merge_readiness!, pr_number: 2002, ready: false, blockers: [{ code: 'checks_failed', attention_owner: 'agent' }] },
    },
    // Even a draft with a prior PASS stays draft until its author marks it ready.
    {
      ...templatePr,
      number: 2003, url: 'https://github.com/Ancienttwo/repo-harness/pull/2003',
      is_draft: true, base_ref: 'main', head_ref: 'feat/draft-pass', head_sha: '3'.repeat(40), closes: [1475], refs: [],
      required_check: { status: 'missing', contexts: [{ name: 'Required / CI', status: 'missing' }] },
      merge_readiness: {
        ...templatePr.merge_readiness!,
        pr_number: 2003,
        ready: false,
        blockers: [{ code: 'provider_data_incomplete', attention_owner: 'agent', detail: 'a base protection required_status_checks context is missing from the required checks' }],
      },
    },
    {
      ...templatePr,
      number: 2004, url: 'https://github.com/Ancienttwo/repo-harness/pull/2004',
      is_draft: true, base_ref: 'main', head_ref: 'feat/draft-fix', head_sha: '4'.repeat(40), closes: [1475], refs: [],
      acceptance: { status: 'not_accepted' },
      review_records: { status: 'observed', gatekeeper: '2026-11-02T21:00:00Z', reviewer: null, head: { gatekeeper: false, reviewer: false } },
      merge_readiness: { ...templatePr.merge_readiness!, pr_number: 2004, ready: false, blockers: [{ code: 'draft', attention_owner: 'agent' }] },
    },
    // 2005: stacked draft PR (`base_ref !== 'main'`) -> must NOT be marked ready.
    {
      ...templatePr,
      number: 2005, url: 'https://github.com/Ancienttwo/repo-harness/pull/2005',
      is_draft: true, base_ref: 'feat/1475-base', head_ref: 'feat/stacked-draft', head_sha: '5'.repeat(40), closes: [1475], refs: [],
      merge_readiness: { ...templatePr.merge_readiness!, pr_number: 2005, ready: false, blockers: [{ code: 'draft', attention_owner: 'agent' }, { code: 'stack_member', attention_owner: 'agent' }] },
    },
    // 2006: already merged PR with live bound seat t7 (A9) -> closeout runs and suppresses A9.
    {
      ...templatePr,
      number: 2006, url: 'https://github.com/Ancienttwo/repo-harness/pull/2006',
      state: 'merged', merged_at: '2026-11-02T21:30:00Z', head_ref: 'feat/merged-pr', head_sha: '6'.repeat(40),
      closes: [1476], refs: [], merge_readiness: null, merge_readiness_observed_at: null,
    },
  ];
  const board: BoardV1 = {
    ...baseBoard,
    execution: { status: 'observed', terminals: [orchTerminal, failWorker, busyWorker, a9Seat] },
    pull_requests: [...baseBoard.pull_requests, ...extraPrs],
  };

  const sentToHost: { terminal: string; text: string }[] = [];
  const workerRelays: { terminal: string; text: string }[] = [];
  const mergedPrs: number[] = [];
  const postedLogs: { pr: number; repository: string; body: string }[] = [];
  const closeouts: number[] = [];
  let reapCalls = 0;

  const ports: AttentionEnginePortsV1 = {
    isAutopilotActive: () => true,
    sendToWorker: (terminal, text) => { workerRelays.push({ terminal, text }); return { status: 'sent' }; },
    mergePr: (snapshot, pr) => {
      mergedPrs.push(pr);
      return runBoardMerge({
        ...replayInput(mergeReplay()),
        board: snapshot,
        repository_id: 1186405141,
        pr,
        dry_run: false,
        merge: (selection) => ({
          exit_code: 0,
          document: {
            protocol: 1, kind: 'repo-harness-publication-merge', repository: selection.repository,
            provider_repository_id: selection.provider_repository_id, pr: selection.pr_number,
            head_sha: selection.expected_head_sha, base_ref: 'main', base_sha: selection.expected_base_sha,
            merge_commit_sha: 'a'.repeat(40), parent_sha: selection.expected_base_sha, policy_ref: selection.expected_base_sha,
            revert: `git revert ${'a'.repeat(40)}`,
          },
        }),
      });
    },
    postIntegrationStatus: (pr, repository, body) => {
      postedLogs.push({ pr, repository, body });
      return `https://github.com/${repository}/pull/${pr}#issuecomment-777`;
    },
    closeoutPr: async (pr) => {
      closeouts.push(pr);
      return {
        kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
        panes: [{ address: pr === 2006 ? 't7' : 't1', seat: 'worker', outcome: 'closed', reason: null }],
        stale_terminals: [],
        worktree: { path: `/tmp/repo-harness-wt-${pr}`, outcome: 'removed', reason: null, checkout_present: false, branch_present: false },
        hook_summary: null,
      };
    },
    reapSeats: async () => {
      reapCalls += 1;
      return {
        kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(),
        seats: reapCalls === 1
          ? [{ address: 't9', seat: 'worker', issue: 1476, outcome: 'closed', reason: null, binding: 'issue_label', worktree_root: '/tmp/gone' }]
          : [],
        close_failures: [],
      };
    },
  };
  const runner = createAttentionEngineRunner(ports);
  const host: AttentionHostPortsV1 = {
    ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal, text) => { sentToHost.push({ terminal, text }); return { status: 'sent' }; },
    state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    wait: () => ({ status: 'observed', ended: false, reason: 'status', state: 'idle' }),
  };

  const sent1 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logPath,
    collect: () => board, host, run_engine: runner, now: () => REPLAY_NOW, sleep: async () => {},
  });

  // Relays: both FAIL record and red CI relayed to idle worker t5; busy worker t6 untouched.
  expect(workerRelays.map(entry => entry.terminal)).toEqual(['t5', 't5']);
  expect(workerRelays[0]!.text).toContain('P2 review-fail: PR #2001');
  expect(workerRelays[0]!.text).toContain('#issuecomment-500');
  expect(workerRelays[1]!.text).toContain('P2 ci-red: PR #2001');
  // Single-PR merge (`--all` deferred), integration status comment posted, closeout ran for merged #1491 and A9 #2006, reap ran.
  expect(mergedPrs).toEqual([1491]);
  expect(postedLogs).toHaveLength(1);
  expect(postedLogs[0]!.body).toContain('repo-harness integration status');
  expect(postedLogs[0]!.body).toContain('Merge: exit 0 merged');
  expect(postedLogs[0]!.body).toContain(`Merge SHA: ${'a'.repeat(40)}`);
  expect(postedLogs[0]!.body).toContain(`Revert: git revert ${'a'.repeat(40)}`);
  expect(closeouts).toEqual([1491, 2006]);
  expect(reapCalls).toBe(1);
  // Orchestrator gets pointer notice for engine acts and does NOT get stale A11 for #1491 or A9 for #2006.
  const engineNotice = sentToHost.find(entry => entry.terminal === 't3' && entry.text.includes('P3 engine:'));
  expect(engineNotice?.text).toContain('PR #1491 merged (aaaaaaaaa) https://github.com/Ancienttwo/repo-harness/pull/1491#issuecomment-777');
  expect(engineNotice?.text).toContain('PR #1491 closeout: 1 pane(s) closed, worktree removed');
  expect(engineNotice?.text).toContain('reaped t9 (worker)');
  const findingNotice = sentToHost.find(entry => entry.terminal === 't3' && !entry.text.includes(' engine:'));
  expect(findingNotice?.text ?? '').not.toContain('A11: eligible: run rh board merge --parent 1474 --pr 1491');
  expect(findingNotice?.text ?? '').not.toContain('A9: worker t7 of merged #2006');
  // Structured engine acts logged in attention JSONL.
  const engineLogs = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(record => record.kind === 'engine');
  expect(engineLogs.map(record => [record.act.action, record.act.outcome])).toEqual([
    ['relay_fail', 'sent'],
    ['relay_ci_red', 'sent'],
    ['merge', 'merged'],
    ['closeout', 'closed'],
    ['closeout', 'closed'],
    ['reap', 'closed'],
  ]);

  // Wake 2 on the same board state deduplicates relays, already-merged #1491 and completed A9 #2006, and advances to the second eligible PR #1494.
  const sent2 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logPath, sent: sent1,
    collect: () => board, host, run_engine: runner, now: () => REPLAY_NOW, sleep: async () => {},
  });
  expect(workerRelays).toHaveLength(2);
  expect(mergedPrs).toEqual([1491, 1494]);
  expect(closeouts).toEqual([1491, 2006, 1494]);

  // Wake 3 deduplicates both merged PRs and completed closeouts.
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logPath, sent: sent2,
    collect: () => board, host, run_engine: runner, now: () => REPLAY_NOW, sleep: async () => {},
  });
  expect(mergedPrs).toEqual([1491, 1494]);
  expect(closeouts).toEqual([1491, 2006, 1494]);

  // Exit 5 (merge_outcome_unknown): posts integration status without Merge SHA/Revert, calls notifyUnknownMerge, emits P0 notice, never retries.
  const unknownNotifies: { pr: number; message: string }[] = [];
  const unknownPosts: string[] = [];
  let unknownMergeAttempts = 0;
  const unknownSent: { terminal: string; text: string }[] = [];
  const unknownRunner = createAttentionEngineRunner({
    ...ports,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => {
      unknownMergeAttempts += 1;
      return {
        repository: 'Ancienttwo/repo-harness', decisions: [{ pr: 1491, eligible: true }], target: 1491, exit_code: 5,
        merge: { ok: false, exit_code: 5, error: 'merge_outcome_unknown', message: 'provider timed out after PUT' },
      };
    },
    postIntegrationStatus: (_pr, repository, body) => { unknownPosts.push(body); return `https://github.com/${repository}/pull/1491#issuecomment-888`; },
    closeoutPr: async pr => ports.closeoutPr(pr),
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
    notifyUnknownMerge: async (event) => { unknownNotifies.push({ pr: event.pr, message: event.message }); },
  });
  const singlePrBoard: BoardV1 = {
    ...baseBoard,
    execution: { status: 'observed', terminals: [orchTerminal] },
    pull_requests: baseBoard.pull_requests.filter(pr => pr.number !== 1494),
  };
  const unknownLogPath = attentionLogPath(1186405141, 1475, { REPO_HARNESS_HOME: dir });
  const unknownHost: AttentionHostPortsV1 = { ...host, send: (terminal, text) => { unknownSent.push({ terminal, text }); return { status: 'sent' }; } };
  const uSent = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: unknownLogPath,
    collect: () => singlePrBoard, host: unknownHost, run_engine: unknownRunner, now: () => REPLAY_NOW, sleep: async () => {},
  });
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: unknownLogPath, sent: uSent,
    collect: () => singlePrBoard, host: unknownHost, run_engine: unknownRunner, now: () => REPLAY_NOW, sleep: async () => {},
  });
  expect(unknownMergeAttempts).toBe(1);
  expect(unknownNotifies).toEqual([{ pr: 1491, message: 'provider timed out after PUT' }]);
  expect(unknownPosts).toHaveLength(1);
  expect(unknownPosts[0]).toContain('Merge: exit 5 merge_outcome_unknown');
  expect(unknownPosts[0]).not.toContain('Merge SHA:');
  expect(unknownPosts[0]).not.toContain('Revert:');
  expect(unknownSent.some(entry => entry.text.includes('P0 engine: PR #1491 merge_outcome_unknown (exit 5)'))).toBe(true);
  expect(unknownSent.some(entry => entry.text.includes('A11: eligible: run rh board merge --parent 1474 --pr 1491'))).toBe(false);
  expect(renderEngineMergeIntegrationStatus({ exit_code: 3, pr: 1491, url: 'https://example.test/1491', error: 'acceptance_merge_off', message: 'off' }))
    .toContain('Detail: PR ready, owner merges');
});

test('attention engine tick negatives: auto-pilot off, local stop, parked/held PR, no-merge hold and deployment_request never run engine acts (#3901)', async () => {
  const dir = tmpWorkspace('rh-engine-3901-neg-');
  const orchTerminal: BoardTerminalV1 = {
    address: 't3', name: null, agent: 'claude', state: 'live', status: 'idle', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null,
    seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null,
  };
  const workerTerminal: BoardTerminalV1 = {
    address: 't5', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: 'feat/1475',
    seat_status: 'observed', seat: 'worker', issue: 1475, pr: 1491,
  };
  const calls: string[] = [];
  let autopilotActive = true;
  const makeRunner = () => createAttentionEngineRunner({
    isAutopilotActive: () => autopilotActive,
    sendToWorker: () => { calls.push('relay'); return { status: 'sent' }; },
    mergePr: (_b, pr) => { calls.push(`merge:${pr}`); return { decisions: [], target: null, merge: null, exit_code: 4 }; },
    postIntegrationStatus: () => { calls.push('post'); return 'https://example.test/c'; },
    closeoutPr: async (pr) => { calls.push(`closeout:${pr}`); throw new Error('unexpected closeout'); },
    reapSeats: async () => { calls.push('reap'); return { kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }; },
  });

  // 1. Negative: auto-pilot off -> watcher only notifies orchestrator via A11; zero engine acts.
  const offBoard: BoardV1 = {
    ...replay(mergeReplay()),
    execution: { status: 'observed', terminals: [orchTerminal, workerTerminal] },
  };
  const offSent: { terminal: string; text: string }[] = [];
  const offHost: AttentionHostPortsV1 = {
    ownTerminal: () => ({ status: 'failed', reason: 'not_watcher', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal, text) => { offSent.push({ terminal, text }); return { status: 'sent' }; },
    state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    wait: () => ({ status: 'observed', ended: false, reason: 'status', state: 'idle' }),
  };
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true,
    log_path: attentionLogPath(1186405141, 1474, { REPO_HARNESS_HOME: dir }),
    collect: () => offBoard, host: offHost, run_engine: makeRunner(), now: () => REPLAY_NOW, sleep: async () => {},
  });
  expect(calls).toEqual([]);
  expect(offSent.some(entry => entry.terminal === 't3' && entry.text.includes('P2 A11: eligible: run rh board merge --parent 1474 --pr 1491'))).toBe(true);
  expect(offSent.some(entry => entry.text.includes(' engine:'))).toBe(false);

  // 2. Negative: local `rh autopilot stop` stops engine acts immediately even when snapshot had autopilot on.
  const onEligibleBoard: BoardV1 = {
    ...replay(mergeReplay({
      pulls: (data) => { data.repository.pr1491.body = `${data.repository.pr1491.body}\n\n## Rollback\nRollback: git revert.`; },
    }, { ...AUTOPILOT_ON, ready: [1491] })),
    execution: { status: 'observed', terminals: [orchTerminal, workerTerminal] },
  };
  autopilotActive = false;
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true,
    log_path: attentionLogPath(1186405141, 1475, { REPO_HARNESS_HOME: dir }),
    collect: () => onEligibleBoard, host: offHost, run_engine: makeRunner(), now: () => REPLAY_NOW, sleep: async () => {},
  });
  expect(calls).toEqual([]);
  autopilotActive = true;

  // 3. Negative: parked PR (high_security_uncertain) and no-merge hold (merge hold comment) are never merged, marked ready, or relayed.
  const heldBoard: BoardV1 = {
    ...replay(mergeReplay({
      pulls: (data) => {
        data.repository.pr1491.body = `${data.repository.pr1491.body}\n\n## Rollback\nRollback: git revert.`;
        data.repository.pr1491.comments.nodes.push(comment(renderMergeHoldComment({ issues: null, reason: 'Owner said no-merge' }), '2026-11-02T21:10:00Z'));
      },
    }, { ...AUTOPILOT_ON, ready: [1491] })),
    execution: { status: 'observed', terminals: [orchTerminal, workerTerminal] },
  };
  const parkedBoard: BoardV1 = {
    ...replay(mergeReplay({
      pulls: (data) => {
        data.repository.pr1491.body = `${data.repository.pr1491.body}\n\n## Rollback\nRollback: git revert.`;
        data.repository.pr1491.comments.nodes.push(comment(renderMergeHoldComment({ issues: null, park: 'high_security_uncertain', reason: 'Wait for I1 review' }), '2026-11-02T21:10:00Z'));
      },
    }, { ...AUTOPILOT_ON, ready: [1491] })),
    execution: { status: 'observed', terminals: [orchTerminal, workerTerminal] },
  };
  for (const blockedBoard of [heldBoard, parkedBoard]) {
    const plan = planAttentionEngineTick(blockedBoard, evaluateBoardAttention(blockedBoard));
    expect([plan.merges, plan.relays]).toEqual([[], []]);
    await runAttentionWindow({
      parent: 1474, repository_id: 1186405141, deliver: true,
      log_path: attentionLogPath(1186405141, 1476, { REPO_HARNESS_HOME: dir }),
      collect: () => blockedBoard, host: offHost, run_engine: makeRunner(), now: () => REPLAY_NOW, sleep: async () => {},
    });
  }
  expect(calls.filter(entry => entry !== 'reap')).toEqual([]);

  // 4. Negative: production release or deployment (`deploy/sql/0001.sql` and `scripts/release-owner-steps.sh`) is never an engine act.
  for (const deployPath of ['deploy/sql/0001.sql', 'scripts/release-owner-steps.sh']) {
    const deployBoard: BoardV1 = {
      ...replay(mergeReplay({
        pulls: (data) => {
          data.repository.pr1491.body = `${data.repository.pr1491.body}\n\n## Rollback\nRollback: git revert.`;
          data.repository.pr1491.files = { totalCount: 1, nodes: [{ path: deployPath, changeType: 'MODIFIED', additions: 2, deletions: 0 }] };
        },
      }, {
        ...AUTOPILOT_ON,
        ready: [1491],
        owners: (results) => { results.push({ path: deployPath, matched: false, ambiguous: false, owningCapabilityId: null }); },
      })),
      execution: { status: 'observed', terminals: [orchTerminal, workerTerminal] },
    };
    const deployDraftBoard: BoardV1 = {
      ...deployBoard,
      pull_requests: deployBoard.pull_requests.map(pr => (pr.number === 1491 ? { ...pr, is_draft: true } : pr)),
    };
    expect(boardMergeDecisions(deployBoard).find(entry => entry.pr === 1491))
      .toMatchObject({ eligible: false, reason: 'autopilot_park_required', detail: expect.stringContaining('[deployment_request]') });
    expect(planAttentionEngineTick(deployBoard, evaluateBoardAttention(deployBoard)).merges).toEqual([]);
    expect(planAttentionEngineTick(deployDraftBoard, evaluateBoardAttention(deployDraftBoard)).merges).toEqual([]);
  }
  expect(calls.filter(entry => entry !== 'reap')).toEqual([]);

  // 5. Negative: publication.acceptance_merge off stops merge.
  const offPolicyBoard: BoardV1 = { ...onEligibleBoard, acceptance_merge: 'off' };
  const offPolicyDraftBoard: BoardV1 = {
    ...offPolicyBoard,
    pull_requests: offPolicyBoard.pull_requests.map(pr => (pr.number === 1491 ? { ...pr, is_draft: true } : pr)),
  };
  expect(planAttentionEngineTick(offPolicyBoard, evaluateBoardAttention(offPolicyBoard)).merges).toEqual([]);
  expect(planAttentionEngineTick(offPolicyDraftBoard, evaluateBoardAttention(offPolicyDraftBoard)).merges).toEqual([]);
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
    writeFileSync(join(withKnownRuntime, rel), 'runtime\n');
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
    { address: 't1', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd: withDistNote, foreground_cwd: withDistNote, where: 'repo / #1', agent_pid: null, labels: { seat: 'worker', issue: '101', pr: '31' } },
    { address: 't2', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null, status_msg: null, status_ms: null, turn: 1, cwd: withKnownRuntime, foreground_cwd: withKnownRuntime, where: 'repo / #1', agent_pid: null, labels: { seat: 'worker', issue: '102', pr: '32' } },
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
  expect(distResult.panes).toEqual([{ address: 't1', seat: 'worker', outcome: 'closed', reason: null }]);
  expect(distResult.worktree).toMatchObject({
    path: withDistNote, outcome: 'kept', checkout_present: true, branch_present: true,
    reason: expect.stringContaining('unattended closeout blocked by ignored worktree data: "dist/"'),
  });
  expect(readFileSync(join(withDistNote, 'dist/repro-notes.txt'), 'utf8')).toBe('handwritten only copy\n');
  expect(existsSync(join(withDistNote, '.ai/harness/active-worktree'))).toBe(true);

  // Fixed-name harness/toolchain runtime entries (including continuation ledger attempts.jsonl and empty attempts.lock/ directory) do not block unattended closeout.
  const runtimeResult = await autoCloseout(32);
  expect(runtimeResult.panes).toEqual([{ address: 't2', seat: 'worker', outcome: 'closed', reason: null }]);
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

test('attention engine never merges a ready PR with unresolved threads', () => {
  const baseBoard = replay(mergeReplay({
    pulls: (data) => {
      data.repository.pr1491.body = `${data.repository.pr1491.body}\n\n## Rollback\nRollback: git revert.`;
    },
  }, { ...AUTOPILOT_ON, ready: [1491] }));
  const templatePr = baseBoard.pull_requests.find(pr => pr.number === 1491)!;
  const board: BoardV1 = {
    ...baseBoard,
    pull_requests: [
      // 3004: ready PR with unresolved threads -> merge must STILL refuse.
      {
        ...templatePr,
        number: 3004, url: 'https://github.com/Ancienttwo/repo-harness/pull/3004',
        is_draft: false, base_ref: 'main', head_ref: 'feat/ready-threads', head_sha: '4'.repeat(40), closes: [1475], refs: [],
        merge_readiness: {
          ...templatePr.merge_readiness!,
          pr_number: 3004, ready: false,
          blockers: [{ code: 'unresolved_threads', attention_owner: 'agent' }],
        },
      },
    ],
  };

  const plan = planAttentionEngineTick(board, evaluateBoardAttention(board));
  expect(plan.merges).toEqual([]);
  expect(boardMergeDecisions(board).find(entry => entry.pr === 3004)).toMatchObject({ eligible: false, reason: 'not_ready' });
});

test('attention engine merge refusal cools down exits 3/4/6 so later eligible PRs advance and retries after interval while never replaying exit 5 (#3901)', async () => {
  const baseBoard = replay(mergeReplay({
    order: [[1475, 1479]],
    parent: (data) => { issueNode(data, 1479).labels.nodes.push({ name: 'tier:medium' }); },
    pulls: (data) => {
      const { pr1491, pr1494 } = data.repository;
      pr1491.body = `${pr1491.body}\n\n## Rollback\nRollback: git revert.`;
      pr1494.isDraft = false; pr1494.baseRefName = 'main'; pr1494.baseRefOid = pr1491.baseRefOid;
      pr1494.body = `${pr1494.body}\n\n## Rollback\nRollback: git revert.`;
      pr1494.files = { totalCount: 1, nodes: [{ path: 'src/effects/terminal/notify-relay.ts', changeType: 'MODIFIED', additions: 4, deletions: 1 }] };
      pr1494.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({
        name: 'Required / CI', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-02T21:30:00Z',
        detailsUrl: null, startedAt: null, checkSuite: { workflowRun: null },
      });
      const claimAt = '2026-11-02T21:05:00Z';
      const receipt: ReviewPublishReceipt = {
        protocol: 3, kind: 'repo-harness-review-publish-receipt', confirmed_fixed: [], round: 1,
        subject_sha: pr1494.headRefOid, risk_tier: 'medium', reviewer: { harness: 'codex', actual_model: null },
        verdict: 'PASS', model_relation: 'different-family', summary: 'Reviewed.', findings: [],
      };
      pr1494.comments.nodes.push(comment(renderAcceptanceClaim(receipt), claimAt));
      pr1494.comments.nodes.push(comment(renderAcceptanceRecord(receipt, `https://github.com/Ancienttwo/repo-harness/pull/1494#issuecomment-${Date.parse(claimAt)}`), '2026-11-02T21:06:00Z'));
    },
  }, { ...AUTOPILOT_ON, ready: [1491, 1494] }));

  const attention = evaluateBoardAttention(baseBoard);
  expect(planAttentionEngineTick(baseBoard, attention).merges.map(entry => entry.pr)).toEqual([1491, 1494]);

  const attempts: number[] = [];
  let pr1491Fixed = false;
  const posted: { pr: number; body: string }[] = [];
  const mergedDoc = (pr: number) => ({
    protocol: 1 as const, kind: 'repo-harness-publication-merge' as const, repository: baseBoard.repository,
    provider_repository_id: '1186405141', pr, head_sha: 'a'.repeat(40), base_ref: 'main', base_sha: 'b'.repeat(40),
    merge_commit_sha: 'c'.repeat(40), parent_sha: 'b'.repeat(40), policy_ref: 'b'.repeat(40), revert: `git revert ${'c'.repeat(40)}`,
  });
  const closeoutRemoved = async (pr: number) => ({
    kind: 'repo-harness.board-closeout' as const, pr, merge_commit: 'c'.repeat(40), panes: [], stale_terminals: [],
    worktree: { path: `/tmp/wt-${pr}`, outcome: 'removed' as const, reason: null, checkout_present: false, branch_present: false },
    hook_summary: null,
  });
  const emptyReap = async () => ({
    kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [],
  });

  // Exits 4 (and 3/6): first wake refuses #1491, second wake inside cooldown advances to #1494, third wake after cooldown retries #1491 and merges it.
  const t0 = REPLAY_NOW.getTime();
  const runner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: (_board, pr) => {
      attempts.push(pr);
      if (pr === 1491 && !pr1491Fixed) {
        return {
          repository: baseBoard.repository, decisions: [{ pr: 1491, eligible: true }], target: 1491, exit_code: 4,
          merge: { ok: false, exit_code: 4, error: 'closing_references_mismatch', message: 'PR title references a pull request URL as a closing target' },
        };
      }
      return { repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 0, merge: mergedDoc(pr) };
    },
    postIntegrationStatus: (pr, _repo, body) => { posted.push({ pr, body }); return `https://example.test/${pr}/${posted.length}`; },
    closeoutPr: closeoutRemoved,
    reapSeats: emptyReap,
  });

  const wake1 = await runner(baseBoard, attention, new Date(t0));
  expect(attempts).toEqual([1491]);
  expect(wake1.next_wake_at_ms).toBe(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS);

  // Wake 2 inside cooldown skips #1491 and merges independently eligible #1494.
  const wake2 = await runner(baseBoard, attention, new Date(t0 + 60_000));
  expect(attempts).toEqual([1491, 1494]);
  expect(wake2.acts.some(act => act.action === 'merge' && act.pr === 1494 && act.outcome === 'merged')).toBe(true);
  expect(wake2.next_wake_at_ms).toBe(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS);

  // Title fixed without pushing (same head SHA); Wake 3 at cooldown boundary retries and merges #1491.
  pr1491Fixed = true;
  const wake3 = await runner(baseBoard, attention, new Date(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS));
  expect(attempts).toEqual([1491, 1494, 1491]);
  expect(wake3.acts.some(act => act.action === 'merge' && act.pr === 1491 && act.outcome === 'merged')).toBe(true);

  // Exits 3 and 6 retry after cooldown; exit 5 never replays automatically while still letting #1494 proceed.
  for (const exitCode of [3, 6] as const) {
    let calls = 0;
    const retryRunner = createAttentionEngineRunner({
      isAutopilotActive: () => true, sendToWorker: () => ({ status: 'sent' }),
      mergePr: (_board, pr) => {
        calls += 1;
        if (calls === 1) {
          return {
            repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: exitCode,
            merge: { ok: false, exit_code: exitCode, error: exitCode === 3 ? 'acceptance_merge_off' : 'provider_rejected', message: 'retryable' },
          };
        }
        return { repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 0, merge: mergedDoc(pr) };
      },
      postIntegrationStatus: () => 'https://example.test/c', closeoutPr: closeoutRemoved, reapSeats: emptyReap,
    });
    const single = { ...baseBoard, pull_requests: baseBoard.pull_requests.filter(pr => pr.number !== 1494) };
    const singleAttention = evaluateBoardAttention(single);
    await retryRunner(single, singleAttention, new Date(t0));
    await retryRunner(single, singleAttention, new Date(t0 + 60_000));
    expect(calls).toBe(1);
    const afterCooldown = await retryRunner(single, singleAttention, new Date(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS));
    expect(calls).toBe(2);
    expect(afterCooldown.acts.some(act => act.action === 'merge' && act.outcome === 'merged')).toBe(true);
  }

  const exit5Attempts: number[] = [];
  const exit5Runner = createAttentionEngineRunner({
    isAutopilotActive: () => true, sendToWorker: () => ({ status: 'sent' }),
    mergePr: (_board, pr) => {
      exit5Attempts.push(pr);
      if (pr === 1491) {
        return {
          repository: baseBoard.repository, decisions: [{ pr: 1491, eligible: true }], target: 1491, exit_code: 5,
          merge: { ok: false, exit_code: 5, error: 'merge_outcome_unknown', message: 'timeout after PUT' },
        };
      }
      return { repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 0, merge: mergedDoc(pr) };
    },
    postIntegrationStatus: () => 'https://example.test/c', closeoutPr: closeoutRemoved, reapSeats: emptyReap,
  });
  await exit5Runner(baseBoard, attention, new Date(t0));
  await exit5Runner(baseBoard, attention, new Date(t0 + 60_000));
  await exit5Runner(baseBoard, attention, new Date(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS * 10));
  expect(exit5Attempts).toEqual([1491, 1494]);

  // Deadline-only wakes (#4039): at cooldown expiry, an unattempted eligible PR (#1494) gets its turn instead of persistently refused #1491 retaking the slot.
  const deadlineAttempts: number[] = [];
  const deadlineRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true, sendToWorker: () => ({ status: 'sent' }),
    mergePr: (_board, pr) => {
      deadlineAttempts.push(pr);
      if (pr === 1491) {
        return {
          repository: baseBoard.repository, decisions: [{ pr: 1491, eligible: true }], target: 1491, exit_code: 4,
          merge: { ok: false, exit_code: 4, error: 'closing_references_mismatch', message: 'persistent refusal' },
        };
      }
      return { repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 0, merge: mergedDoc(pr) };
    },
    postIntegrationStatus: () => 'https://example.test/c', closeoutPr: closeoutRemoved, reapSeats: emptyReap,
  });
  const d1 = await deadlineRunner(baseBoard, attention, new Date(t0));
  expect(deadlineAttempts).toEqual([1491]);
  expect(d1.next_wake_at_ms).toBe(t0 + ENGINE_MERGE_REFUSAL_RETRY_MS);
  const a11Key1491 = attentionFindingKey(attention.findings.find(finding => finding.rule === 'A11' && finding.pull_requests.includes(1491))!);
  const a11Key1494 = attentionFindingKey(attention.findings.find(finding => finding.rule === 'A11' && finding.pull_requests.includes(1494))!);
  const d2 = await deadlineRunner(baseBoard, attention, new Date(d1.next_wake_at_ms!));
  expect(deadlineAttempts).toEqual([1491, 1494]);
  expect(d2.acts.some(act => act.action === 'merge' && act.pr === 1494 && act.outcome === 'merged')).toBe(true);
  // Due retry #1491 lost the slot to #1494: do not suppress #1491's A11, and schedule a prompt follow-up wake so #1491 runs next tick.
  expect(d2.suppressed_finding_keys.has(a11Key1494)).toBe(true);
  expect(d2.suppressed_finding_keys.has(a11Key1491)).toBe(false);
  expect(d2.next_wake_at_ms).toBe(d1.next_wake_at_ms! + ENGINE_DUE_MERGE_RETRY_WAKE_MS);
  const d3 = await deadlineRunner(baseBoard, attention, new Date(d2.next_wake_at_ms!));
  expect(deadlineAttempts).toEqual([1491, 1494, 1491]);
  expect(d3.next_wake_at_ms).toBe(d2.next_wake_at_ms! + ENGINE_MERGE_REFUSAL_RETRY_MS);

  // Deadline-only wakes with two persistently refused PRs rotate by oldest due retry instead of starving the second PR.
  const rotateAttempts: number[] = [];
  const rotateRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true, sendToWorker: () => ({ status: 'sent' }),
    mergePr: (_board, pr) => {
      rotateAttempts.push(pr);
      return {
        repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 4,
        merge: { ok: false, exit_code: 4, error: 'closing_references_mismatch', message: `refused ${pr}` },
      };
    },
    postIntegrationStatus: () => 'https://example.test/c', closeoutPr: closeoutRemoved, reapSeats: emptyReap,
  });
  let wakeAt = t0;
  for (let i = 0; i < 4; i += 1) {
    const tick = await rotateRunner(baseBoard, attention, new Date(wakeAt));
    wakeAt = tick.next_wake_at_ms!;
  }
  expect(rotateAttempts).toEqual([1491, 1494, 1491, 1494]);

  // Three-PR case (#4039): when a due retry (#1491) loses the slot to an unattempted PR (#1495) that merges while a third PR (#1494) is still cooling down, trackWake keeps the 1s follow-up wake instead of waiting for #1494's later cooldown.
  const pr1494 = baseBoard.pull_requests.find(pr => pr.number === 1494)!;
  const threePrBoard: BoardV1 = {
    ...baseBoard,
    pull_requests: [
      ...baseBoard.pull_requests,
      {
        ...pr1494,
        number: 1495,
        url: 'https://github.com/Ancienttwo/repo-harness/pull/1495',
        head_ref: 'feat/1479-third',
        head_sha: '9'.repeat(40),
        merge_readiness: { ...pr1494.merge_readiness!, pr_number: 1495 },
      },
    ],
  };
  const threePrAttention = evaluateBoardAttention(threePrBoard);
  expect(planAttentionEngineTick(threePrBoard, threePrAttention).merges.map(entry => entry.pr)).toEqual([1491, 1494, 1495]);
  const threePrAttempts: number[] = [];
  const threePrRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true, sendToWorker: () => ({ status: 'sent' }),
    mergePr: (_board, pr) => {
      threePrAttempts.push(pr);
      if (pr === 1491 || pr === 1494) {
        return {
          repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 4,
          merge: { ok: false, exit_code: 4, error: 'closing_references_mismatch', message: `refused ${pr}` },
        };
      }
      return { repository: baseBoard.repository, decisions: [{ pr, eligible: true }], target: pr, exit_code: 0, merge: mergedDoc(pr) };
    },
    postIntegrationStatus: () => 'https://example.test/c', closeoutPr: closeoutRemoved, reapSeats: emptyReap,
  });
  await threePrRunner(threePrBoard, threePrAttention, new Date(t0));
  await threePrRunner(threePrBoard, threePrAttention, new Date(t0 + 4 * 60_000));
  const tDue = t0 + ENGINE_MERGE_REFUSAL_RETRY_MS;
  const w3 = await threePrRunner(threePrBoard, threePrAttention, new Date(tDue));
  expect(threePrAttempts).toEqual([1491, 1494, 1495]);
  expect(w3.acts.some(act => act.action === 'merge' && act.pr === 1495 && act.outcome === 'merged')).toBe(true);
  expect(w3.next_wake_at_ms).toBe(tDue + ENGINE_DUE_MERGE_RETRY_WAKE_MS);
  await threePrRunner(threePrBoard, threePrAttention, new Date(w3.next_wake_at_ms!));
  expect(threePrAttempts).toEqual([1491, 1494, 1495, 1491]);
});

test('attention engine keeps incomplete closeouts pending across wakes after errors, kept panes, and pane closure until worktree removal is confirmed (#3901)', async () => {
  const baseBoard = replay(mergeReplay({}, { ...AUTOPILOT_ON, ready: [] }));
  const templatePr = baseBoard.pull_requests.find(pr => pr.number === 1491)!;
  const mergedPr: BoardPullRequestV1 = {
    ...templatePr, number: 2006, url: 'https://github.com/Ancienttwo/repo-harness/pull/2006',
    state: 'merged', merged_at: '2026-11-02T21:30:00Z', head_ref: 'feat/merged-pr', head_sha: '6'.repeat(40),
    closes: [1476], refs: [], merge_readiness: null, merge_readiness_observed_at: null,
  };
  const a9Seat: BoardTerminalV1 = {
    address: 't7', name: null, agent: 'codex', state: 'live', status: 'done', status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: 'feat/merged-pr',
    seat_status: 'observed', seat: 'worker', issue: null, pr: 2006,
  };
  const boardWithA9: BoardV1 = {
    ...baseBoard,
    execution: { status: 'observed', terminals: [a9Seat] },
    pull_requests: [mergedPr],
  };
  const boardNoA9: BoardV1 = {
    ...baseBoard,
    execution: { status: 'observed', terminals: [] },
    pull_requests: [mergedPr],
  };

  let attempt = 0;
  const runner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => {
      attempt += 1;
      if (attempt === 1) throw new BoardCollectError(`closeout of #${pr} stopped before any side effect: worktree /tmp/wt is dirty or unreadable`);
      if (attempt === 2) {
        return {
          kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
          panes: [{ address: 't7', seat: 'worker', outcome: 'kept', reason: 'dirty' }],
          stale_terminals: [],
          worktree: { path: '/tmp/wt', outcome: 'kept', reason: 'a pane of the pull request is kept', checkout_present: true, branch_present: true },
          hook_summary: null,
        };
      }
      if (attempt === 3) {
        return {
          kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
          panes: [{ address: 't7', seat: 'worker', outcome: 'closed', reason: null }],
          stale_terminals: [],
          worktree: { path: '/tmp/wt', outcome: 'kept', reason: 'process_in_use', checkout_present: true, branch_present: true },
          hook_summary: null,
        };
      }
      return {
        kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
        panes: [], stale_terminals: [],
        worktree: { path: '/tmp/wt', outcome: 'removed', reason: null, checkout_present: false, branch_present: false },
        hook_summary: null,
      };
    },
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });

  // Wake 1: dirty checkout throws -> stays pending.
  const w1 = await runner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(w1.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'failed', detail: expect.stringContaining('dirty or unreadable') }]);
  // Wake 2: unchanged terminal label t7 still retries; kept pane keeps it pending.
  const w2 = await runner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(w2.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'kept', detail: expect.stringContaining('kept: t7(dirty)') }]);
  // Wake 3: pane t7 closes while process keeps worktree -> A9 suppressed, but closeout stays pending.
  const w3 = await runner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(w3.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'kept', detail: expect.stringContaining('process_in_use') }]);
  // Wake 4: A9 is gone (no panes left) -> runner STILL retries until worktree removal is confirmed.
  const w4 = await runner(boardNoA9, evaluateBoardAttention(boardNoA9));
  expect(w4.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'closed', detail: '0 pane(s) closed, worktree removed' }]);
  // Wake 5: confirmed removed -> no more retries.
  const w5 = await runner(boardNoA9, evaluateBoardAttention(boardNoA9));
  expect(w5.acts).toEqual([]);
  expect(attempt).toBe(4);

  // Worktree kept for ignored user data (#4039) is reported once and not retried on subsequent wakes.
  let ignoredAttempts = 0;
  const ignoredRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => {
      ignoredAttempts += 1;
      return {
        kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
        panes: [{ address: 't7', seat: 'worker', outcome: 'closed', reason: null }],
        stale_terminals: [],
        worktree: {
          path: '/tmp/wt-ignored', outcome: 'kept',
          reason: 'unattended closeout blocked by ignored worktree data: "dist/". Inspect with git status --ignored and run explicit rh board closeout.',
          checkout_present: true, branch_present: true,
        },
        hook_summary: null,
      };
    },
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });
  const i1 = await ignoredRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(i1.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'kept', detail: expect.stringContaining('unattended closeout blocked by ignored worktree data: "dist/"') }]);
  expect(i1.notices).toHaveLength(1);
  expect(i1.suppressed_finding_keys.size).toBe(1);
  // Stale board read with the same A9 terminal does not retry or re-report, and still suppresses A9.
  const i2 = await ignoredRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(i2.acts).toEqual([]);
  expect(i2.notices).toEqual([]);
  expect(i2.suppressed_finding_keys.size).toBe(1);
  // Once A9 clears, the kept worktree stays settled and is not retried.
  const i3 = await ignoredRunner(boardNoA9, evaluateBoardAttention(boardNoA9));
  expect(i3.acts).toEqual([]);
  expect(i3.notices).toEqual([]);
  expect(ignoredAttempts).toBe(1);

  // An explicit-cleanup ignored prefix does not match the unattended settle guard and continues retrying.
  let explicitPrefixAttempts = 0;
  const explicitPrefixRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => {
      explicitPrefixAttempts += 1;
      return {
        kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
        panes: [{ address: 't7', seat: 'worker', outcome: 'closed', reason: null }],
        stale_terminals: [],
        worktree: {
          path: '/tmp/wt-explicit', outcome: 'kept',
          reason: 'cleanup blocked by ignored worktree data: ".env". Inspect with git status --ignored before any explicit cleanup.',
          checkout_present: true, branch_present: true,
        },
        hook_summary: null,
      };
    },
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });
  await explicitPrefixRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  await explicitPrefixRunner(boardNoA9, evaluateBoardAttention(boardNoA9));
  expect(explicitPrefixAttempts).toBe(2);

  // Closeout with no linked worktree on the PR head branch (#4043) closes bound panes, suppresses A9, and settles without retrying.
  let noWorktreeAttempts = 0;
  const noWorktreeRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => {
      noWorktreeAttempts += 1;
      return {
        kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
        panes: [{ address: 't7', seat: 'worker', outcome: 'closed', reason: null }],
        stale_terminals: [],
        worktree: {
          path: null, outcome: 'kept',
          reason: 'no linked worktree has feat/merged-pr',
          checkout_present: false, branch_present: false,
        },
        hook_summary: null,
      };
    },
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });
  const n1 = await noWorktreeRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(n1.acts).toEqual([{ action: 'closeout', pr: 2006, outcome: 'kept', detail: '1 pane(s) closed, worktree kept, no linked worktree has feat/merged-pr' }]);
  expect(n1.notices).toHaveLength(1);
  expect(n1.suppressed_finding_keys.size).toBe(1);
  const n2 = await noWorktreeRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(n2.acts).toEqual([]);
  expect(n2.notices).toEqual([]);
  expect(n2.suppressed_finding_keys.size).toBe(1);
  const n3 = await noWorktreeRunner(boardNoA9, evaluateBoardAttention(boardNoA9));
  expect(n3.acts).toEqual([]);
  expect(n3.notices).toEqual([]);
  expect(noWorktreeAttempts).toBe(1);

  // No-linked-worktree closeout that does not cover every A9 seat must not suppress or cache unclosed A9 seats (#4043).
  const a9Seat2: BoardTerminalV1 = { ...a9Seat, address: 't8' };
  const boardWithTwoA9: BoardV1 = {
    ...boardWithA9,
    execution: { status: 'observed', terminals: [a9Seat, a9Seat2] },
  };
  const twoAttention = evaluateBoardAttention(boardWithTwoA9);
  const a9KeyT7 = attentionFindingKey(twoAttention.findings.find(f => f.rule === 'A9' && f.terminals.includes('t7'))!);
  const a9KeyT8 = attentionFindingKey(twoAttention.findings.find(f => f.rule === 'A9' && f.terminals.includes('t8'))!);
  const partialNoWtRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => ({
      kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
      panes: [{ address: 't7', seat: 'worker', outcome: 'closed', reason: null }],
      stale_terminals: [],
      worktree: {
        path: null, outcome: 'kept',
        reason: 'no linked worktree has feat/merged-pr',
        checkout_present: false, branch_present: false,
      },
      hook_summary: null,
    }),
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });
  const p1 = await partialNoWtRunner(boardWithTwoA9, twoAttention);
  expect(p1.suppressed_finding_keys.has(a9KeyT7)).toBe(true);
  expect(p1.suppressed_finding_keys.has(a9KeyT8)).toBe(false);
  const p2 = await partialNoWtRunner(boardWithTwoA9, twoAttention);
  expect(p2.suppressed_finding_keys.has(a9KeyT7)).toBe(true);
  expect(p2.suppressed_finding_keys.has(a9KeyT8)).toBe(false);

  // Zero closed panes with an open A9 seat must not suppress or cache that A9 seat on any wake.
  const emptyNoWtRunner = createAttentionEngineRunner({
    isAutopilotActive: () => true,
    sendToWorker: () => ({ status: 'sent' }),
    mergePr: () => ({ decisions: [], target: null, merge: null, exit_code: 4 }),
    postIntegrationStatus: () => 'https://example.test/c',
    closeoutPr: async (pr) => ({
      kind: 'repo-harness.board-closeout', pr, merge_commit: 'a'.repeat(40),
      panes: [],
      stale_terminals: [],
      worktree: {
        path: null, outcome: 'kept',
        reason: 'no linked worktree has feat/merged-pr',
        checkout_present: false, branch_present: false,
      },
      hook_summary: null,
    }),
    reapSeats: async () => ({ kind: BOARD_REAP_KIND, repository_id: '1186405141', apply: true, observed_at: REPLAY_NOW.toISOString(), seats: [], close_failures: [] }),
  });
  const e1 = await emptyNoWtRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  const e2 = await emptyNoWtRunner(boardWithA9, evaluateBoardAttention(boardWithA9));
  expect(e1.suppressed_finding_keys.size).toBe(0);
  expect(e2.suppressed_finding_keys.size).toBe(0);
});

test('attention watcher retains undelivered engine pointer notices across missing, replaced, failing, and blocked orchestrators until sent (#3901)', async () => {
  const dir = tmpWorkspace('rh-engine-notice-carry-'); roots.push(dir);
  const baseBoard = replay(mergeReplay({}, { ...AUTOPILOT_ON, ready: [] }));
  const makeOrch = (address: string, status: 'idle' | 'working' | 'blocked'): BoardTerminalV1 => ({
    address, name: null, agent: 'claude', state: 'live', status, status_kind: null,
    status_msg: null, status_ms: null, turn: 1, where: 'repo-harness / #1474', branch: null,
    seat_status: 'observed', seat: 'orchestrator', issue: null, pr: null,
  });
  const oneShotEngine = (text: string) => {
    let emitted = false;
    return async () => {
      if (emitted) return { acts: [], notices: [], suppressed_finding_keys: new Set<string>() };
      emitted = true;
      return { acts: [], notices: [{ priority: 'P3' as const, text }], suppressed_finding_keys: new Set<string>() };
    };
  };

  // Case 1: Missing orchestrator on Wake 1 -> delivered to new live orchestrator t9 on Wake 2, then cleared on Wake 3.
  const logMissing = attentionLogPath(1186405141, 4001, { REPO_HARNESS_HOME: dir });
  const sentMissing: { terminal: string; text: string }[] = [];
  const hostMissing: AttentionHostPortsV1 = {
    ownTerminal: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    watchers: () => ({ status: 'observed', watchers: [] }),
    startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
    send: (terminal, text) => { sentMissing.push({ terminal, text }); return { status: 'sent' }; },
    state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    wait: () => ({ status: 'observed', ended: false, reason: 'status', state: 'idle' }),
  };
  const missingEngine = oneShotEngine('PR #1491 merged (aaaaaaaaa)');
  let now = REPLAY_NOW;
  const s1 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logMissing,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [] } }),
    host: hostMissing, run_engine: missingEngine, now: () => now, sleep: async () => {},
  });
  expect(sentMissing).toEqual([]);
  now = new Date(now.getTime() + 60_000);
  const s2 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logMissing, sent: s1,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t9', 'idle')] } }),
    host: hostMissing, run_engine: missingEngine, now: () => now, sleep: async () => {},
  });
  expect(sentMissing.filter(entry => entry.terminal === 't9' && entry.text.includes('PR #1491 merged (aaaaaaaaa)'))).toHaveLength(1);
  now = new Date(now.getTime() + 60_000);
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logMissing, sent: s2,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t9', 'idle')] } }),
    host: hostMissing, run_engine: missingEngine, now: () => now, sleep: async () => {},
  });
  expect(sentMissing.filter(entry => entry.text.includes('PR #1491 merged (aaaaaaaaa)'))).toHaveLength(1);

  // Case 2: Orchestrator send_failed on Wake 1, then replaced by t10 on Wake 2 -> delivered to t10.
  const logFailed = attentionLogPath(1186405141, 4002, { REPO_HARNESS_HOME: dir });
  const sentFailed: { terminal: string; text: string }[] = [];
  let failSend = true;
  const hostFailed: AttentionHostPortsV1 = {
    ...hostMissing,
    send: (terminal, text) => {
      if (failSend) return { status: 'failed', reason: 'hc_failed', detail: 'transient' };
      sentFailed.push({ terminal, text });
      return { status: 'sent' };
    },
  };
  const failedEngine = oneShotEngine('PR #1494 merged (bbbbbbbbb)');
  const f1 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logFailed,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t3', 'idle')] } }),
    host: hostFailed, run_engine: failedEngine, now: () => now, sleep: async () => {},
  });
  expect(sentFailed).toEqual([]);
  failSend = false;
  now = new Date(now.getTime() + 60_000);
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logFailed, sent: f1,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t10', 'idle')] } }),
    host: hostFailed, run_engine: failedEngine, now: () => now, sleep: async () => {},
  });
  expect(sentFailed.filter(entry => entry.terminal === 't10' && entry.text.includes('PR #1494 merged (bbbbbbbbb)'))).toHaveLength(1);

  // Case 3: Orchestrator blocked through full deadline (`skipped_blocked`) -> retained and delivered on Wake 2 when idle.
  const logBlocked = attentionLogPath(1186405141, 4003, { REPO_HARNESS_HOME: dir });
  const sentBlocked: { terminal: string; text: string }[] = [];
  const hostBlocked: AttentionHostPortsV1 = {
    ...hostMissing,
    send: (terminal, text) => { sentBlocked.push({ terminal, text }); return { status: 'sent' }; },
    wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'blocked' }),
    state: () => ({ status: 'observed', ended: false, state: 'blocked' }),
  };
  const blockedEngine = oneShotEngine('PR #2006 closeout: 1 pane(s) closed, worktree removed');
  const b1 = await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logBlocked,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t3', 'blocked')] } }),
    host: hostBlocked, run_engine: blockedEngine, now: () => now, sleep: async () => {},
  });
  expect(sentBlocked).toEqual([]);
  now = new Date(now.getTime() + 60_000);
  await runAttentionWindow({
    parent: 1474, repository_id: 1186405141, deliver: true, log_path: logBlocked, sent: b1,
    collect: () => ({ ...baseBoard, execution: { status: 'observed', terminals: [makeOrch('t3', 'idle')] } }),
    host: hostBlocked, run_engine: blockedEngine, now: () => now, sleep: async () => {},
  });
  expect(sentBlocked.filter(entry => entry.terminal === 't3' && entry.text.includes('PR #2006 closeout'))).toHaveLength(1);
});

describe('profile-split board gh batching and async watch (#4051)', () => {
  test('local profile batches GraphQL with identical board output to cloud REST, and neither falls back across paths', async () => {
    const localInput = replayInput({ profile: 'local' });
    const cloudInput = replayInput({ profile: 'cloud' });
    const localCalls: string[][] = [];
    const cloudCalls: string[][] = [];
    const localBoard = await collectBoardAsync({ ...localInput, gh_runner: args => { localCalls.push([...args]); return localInput.gh_runner!(args); } });
    const cloudBoard = await collectBoardAsync({ ...cloudInput, gh_runner: args => { cloudCalls.push([...args]); return cloudInput.gh_runner!(args); } });
    expect(localBoard).toEqual(cloudBoard);
    expect(localCalls.filter(args => args[1] === 'graphql').length).toBe(2);
    expect(localCalls.some(args => (args[3] ?? '').includes('/pulls/'))).toBe(false);
    expect(cloudCalls.some(args => args[1] === 'graphql')).toBe(false);
    expect(localCalls.length).toBeLessThan(cloudCalls.length);

    // Local GraphQL error fails closed with zero fallback REST parent/PR calls.
    const localErrCalls: string[][] = [];
    expect(() => collectBoard({
      ...localInput,
      gh_runner: args => {
        localErrCalls.push([...args]);
        if (args[1] === 'graphql') return { status: 0, stdout: JSON.stringify({ errors: [{ message: 'boom' }] }) };
        return localInput.gh_runner!(args);
      },
    })).toThrow(BoardCollectError);
    expect(localErrCalls).toHaveLength(1);
    expect(localErrCalls[0]![1]).toBe('graphql');

    // Cloud REST error fails closed with zero fallback GraphQL calls.
    const cloudErrCalls: string[][] = [];
    expect(() => collectBoard({
      ...cloudInput,
      gh_runner: args => {
        cloudErrCalls.push([...args]);
        if ((args[3] ?? '').includes('/issues/1474')) return { status: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
        return cloudInput.gh_runner!(args);
      },
    })).toThrow(BoardCollectError);
    expect(cloudErrCalls.some(args => args[1] === 'graphql')).toBe(false);
  });

  test('local profile skips provenance REST calls without protocol comments, enforces cloud-origin rejection via REST provenance, and fails closed on missing provenance URL', () => {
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
    collectBoard({ ...noProtoInput, gh_runner: args => { noProtoCalls.push([...args]); return noProtoInput.gh_runner!(args); } });
    expect(noProtoCalls.filter(args => (args[3] ?? '').includes('/comments?'))).toEqual([]);

    // 2. Claude Cloud protocol comments hydrate performed_via_github_app via REST: forged hold release is ignored; Seat: cloud claim is recognized.
    const hold = comment('repo-harness merge hold\nReason: owner stop', '2026-11-02T21:00:00Z');
    const cloudRelease = { ...comment('repo-harness merge hold released', '2026-11-02T21:30:00Z'), performed_via_github_app: { slug: 'claude' } };
    const cloudClaim = { ...comment('repo-harness issue claim\nSeat: cloud', '2026-11-02T21:00:00Z'), performed_via_github_app: { slug: 'claude' } };
    const localBoard = replay(mergeReplay({
      parent: (data) => {
        data.repository.issue.comments.nodes.push(hold, cloudRelease);
        issueNode(data, 1479).comments.nodes = [cloudClaim];
      },
    }, { profile: 'local' }));
    const cloudBoard = replay(mergeReplay({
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
    const first = await collectBoardThroughAsync({ ...input, gh_runner: runner, now: () => now }, sources);
    expect(rollupPageCalls).toBe(1);
    expect(restFileCalls).toEqual([]);
    expect(first.pull_requests.some(pr => pr.number === 1491)).toBe(true);

    // A mismatched commit OID on a paginated rollup page fails closed with BoardSourceError.
    rollupPageOid = 'f'.repeat(40);
    await expect(collectBoardThroughAsync({ ...input, gh_runner: runner, now: () => now }, createKeyedSources())).rejects.toThrow(BoardSourceError);
    rollupPageOid = pr1491HeadSha;

    // Second warm read omits unchanged merged PR #1462 from PULL_REQUESTS_QUERY.
    gqlQueries.length = 0;
    now = new Date(REPLAY_NOW.getTime() + 60_000);
    await collectBoardThroughAsync({ ...input, gh_runner: runner, now: () => now }, sources);
    const prQuery = gqlQueries.find(q => q.includes('pullRequest(number:')) ?? '';
    expect(prQuery).not.toContain('pr1462:');
    expect(prQuery).toContain('pr1491:');
  });

  test('cloud profile skips merged PR head-pin re-read, pre-seeds repos/<repo>, reuses base protection, and caches rules/branches across open PRs', () => {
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
    collectBoard({ ...input, readiness: undefined, gh_runner: gh });
    // Merged PR #1462 makes only 1 pulls/1462 read (skips second head-pin), while open PR #1491 still makes 2.
    expect(calls.filter(c => c === 'api --hostname github.com repos/Ancienttwo/repo-harness/pulls/1462')).toHaveLength(1);
    expect(calls.filter(c => c === 'api --hostname github.com repos/Ancienttwo/repo-harness/pulls/1491')).toHaveLength(2);
    // Readiness pre-seeded repos/<repo> -> 0 readiness repos/<repo> reads; base protection reused -> 0 readiness protection reads;
    // rules/branches/main cached across both open PRs on main -> 1 call instead of 2.
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness --hostname'))).toHaveLength(0);
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness/branches/main/protection '))).toHaveLength(0);
    expect(calls.filter(c => c.startsWith('api repos/Ancienttwo/repo-harness/rules/branches/main'))).toHaveLength(1);
  });

  test('runAttentionWindow awaits async collect callbacks and routes async collect errors through backoff', async () => {
    const dir = tmpWorkspace('attention-async-collect'); roots.push(dir);
    const logPath = attentionLogPath(1186405141, 4051, { REPO_HARNESS_HOME: dir });
    const baseBoard = replay();
    let ticks = 0;
    const host: AttentionHostPortsV1 = {
      ownTerminal: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
      watchers: () => ({ status: 'observed', watchers: [] }),
      startWatcher: () => ({ status: 'failed', reason: 'unused', detail: 'unused' }),
      send: () => ({ status: 'sent' }),
      wait: () => ({ status: 'observed', ended: false, reason: 'timeout', state: 'idle' }),
      state: () => ({ status: 'observed', ended: false, state: 'idle' }),
    };
    await runAttentionWindow({
      parent: 1474, repository_id: 1186405141, deliver: false, log_path: logPath,
      collect: async () => {
        await Promise.resolve();
        ticks += 1;
        return baseBoard;
      },
      host, now: () => REPLAY_NOW, sleep: async () => {},
    });
    expect(ticks).toBe(1);

    const delays: number[] = [];
    await runAttentionWindow({
      parent: 1474, repository_id: 1186405141, deliver: false, log_path: logPath,
      collect: async () => {
        await Promise.resolve();
        throw new BoardCollectError('transient 502', 502);
      },
      host, now: () => REPLAY_NOW, sleep: async ms => { delays.push(ms); },
    });
    expect(delays).toEqual([WATCHER_COLLECT_BACKOFF_MS[0]]);
  });
});
