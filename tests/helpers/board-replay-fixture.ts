import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { commitAll, initGitRepo, run, tmpWorkspace } from './repo-fixture';
import { boardGraphqlFixture, boardGraphqlPullFixture, boardRestFixture, boardRestPullFixture, profileEnv } from './board-rest-fixture';
import { FIXED_SEATS, workerSeats } from './seat-config-fixture';
import { itemHoldState, itemSeatUnknown, itemStage } from '../../desktop/app/features/board/board-facts';
import { STALLED_WORKING_MS } from '../../src/core/board/attention-constants';
import { supervisorObservationWindowMs } from '../../src/effects/board/supervisor-loop';
import { startSupervisor } from '../../src/effects/board/mailbox-daemon';
import { mailboxClientRequestAsync } from '../../src/effects/board/mailbox-client';
import { startMailboxService } from '../../src/effects/board/mailbox-service';
import { createBoardSupervisor, supervisorObservationCollector } from '../../src/effects/board/supervisor';
import { openBbsCache } from '../../src/effects/board/bbs-cache';
import { askQuestionStorePath } from '../../src/effects/board/attention-inbox/ask-question';
import { acquireExclusiveDirectoryLock } from '../../src/effects/locking/exclusive-directory-lock';
import { admitAttentionWatch } from '../../src/effects/board/supervisor-watch';
import { registerRepoHarnessRepo } from '../../src/effects/repo-registry';
import { childPidsDigest } from '../../src/effects/board/board-snapshot/collect-seat-observations';
import { recordSeatSession } from '../../src/effects/board/seats-dispatch/seat-reset-store';
import { decodeBoard, projectBoard, seatTerminal } from '../../src/core/board/board-snapshot/board';
import { BOARD_PROTOCOL, type BoardHostPortsV1, type BoardItemV1, type BoardPullRequestV1, type BoardSeatTerminalReadV1, type BoardTerminalV1, type BoardV1 } from '../../src/core/board/board-contract';
import { decodePlanBlock, PlanBlockError, planOrderIssues, planOrderUnits } from '../../src/core/board/plan-block';
import { decodeReviewHazards, pathHazardHits, workflowEditAllowed } from '../../src/core/board/acceptance-gate/hazards';
import type { PullRequestReadinessV2 } from '../../src/core/publication/merge-readiness';
import { collectPullRequestMergeReadiness } from '../../src/effects/publication/merge-readiness';
import {
  collectBoard, collectBoardThrough,
  seatScreenHash, seatTerminalsWithBranches, type BoardCollectAsyncInput, type BoardCollectInput,
} from '../../src/effects/board/collect';
import {
  BOARD_GH_CONCURRENCY, BoardCollectError, GH_MAX_BUFFER_BYTES, GhOutputLimitError,
  boardAvailabilityFailure, readGhJson, readGhJsonAsync,
} from '../../src/effects/board/collect-gh';
import { readLocalRepositoryId, readLocalRepositoryIdAsync } from '../../src/effects/board/github-reads';
import { readParent } from '../../src/effects/board/collect-parent';
import { parseIssueRef } from '../../src/core/board/github-repository';
import { closedPullRequestKey, createKeyedSources, KEYED_SOURCE_MAX_AGE_MS, readinessKey } from '../../src/effects/board/board-snapshot/keyed-sources';
import { Command } from 'commander';
import { buildBoardCommand } from '../../src/cli/commands/board';
import { BOARD_JUDGMENT_OUTPUT } from '../../src/cli/commands/board/judgment';
import { collectCommandManifest } from '../../src/cli/commands/commands';
import { buildProgram } from '../../src/cli/index';
import * as boardMergeModule from '../../src/effects/board/acceptance-gate/merge';
import { runBoardMerge } from '../../src/effects/board/acceptance-gate/merge';
import { boardMergeDecisions, planRefusal, prHasCommentHold } from '../../src/core/board/acceptance-gate/merge';
import { mergeHoldNeedsFullThread, readMergeHold } from '../../src/core/board/merge-hold';
import { clusterIssues, type ClusterIssue } from '../../src/core/board/seats-dispatch/cluster';
import { projectBoardRetro, type RetroRunV1 } from '../../src/core/board/acceptance-gate/retro';
import { writeNodeModulesInstallReceipt } from '../../src/effects/state/coordination-worktree-topology';
import { runBoardCloseout } from '../../src/effects/board/closeout';
import type { RunArchctxProcess } from '../../src/core/architecture/contracts';
import { githubRemoteRepository, parseDecisionComment, parseRecordFindingEntries, parseRecordFindings, parseRefs } from '../../src/core/board/source';
import { boardHostPorts } from '../../src/effects/terminal/herdr-board-ports';
import { type HcEventStream, type HcStreamItem } from '../../src/effects/terminal/herdr-core';
import type { HcLabels } from '../../src/effects/terminal/herdr-labels';
import { redactSeatTextLines, seatStatusMessage, SEAT_STATUS_MESSAGE_MAX_CHARS, SEAT_TEXT_LINE_WITHHELD } from '../../src/core/board/seats-dispatch/seat-text-redaction';
import { decodeBoardParents, decodeBoardSeats, projectBoardSeats, joinBoardParents, type BoardParentsV1 } from '../../src/core/board/board-snapshot/parents';
import { BoardSourceError } from '../../src/core/board/source';
import { planDispatch } from '../../src/core/board/seats-dispatch/dispatch';
import { agySeatBrief, buildSeatLaunch } from '../../src/core/board/seats-dispatch/seat-launch';
import { DEFAULT_SEATS_CONFIG, defaultSeatsConfig } from '../../src/core/board/seats-settings';
import { buildQuotaReport, decodeClaudeQuotaCapture, unknownQuotaReading } from '../../src/core/board/seats-dispatch/quota';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import { BoardParentsError, collectBoardParents, collectBoardParentsWithRepository } from '../../src/effects/board/board-snapshot/parents';
import { deskState, hasDesk, hcStatusClass, isQueued, ISSUE_FLOW_WORKER_LIMIT, liveSeats, seatItem, seatPullRequest, workerLimit } from '../../src/core/board/seats-dispatch/desk';
import { renderAcceptanceRecord, reviewPayloadFromReceipt, type ReviewPublishReceipt } from '../../src/core/review/review-publish';
import { ReviewPublishError } from '../../src/effects/review/review-publish';
import { planReview, type ReviewDecisionV1 } from '../../src/core/board/acceptance-gate/review';
import { reviewGateSkip } from '../../src/core/board/acceptance-gate/review-gate';
import { runReview, withReviewLock, type ReviewLockHold, type ReviewObserver } from '../../src/effects/board/acceptance-gate/review';
import { GitExecError } from '../../src/effects/git/runner';
import type { ModelRelation } from '../../src/core/review/acceptance-receipt';
import boardParentsFixture from '../fixtures/board/board-parents.json';
import boardSeatsFixture from '../fixtures/board/board-seats.json';

// Recorded on 2026-11-03: the two GraphQL reads of parent #1474 with the collector's own queries, the newest
// scheduled ci.yml run (cut to the fields the collector reads), and `hc ls --json` / `hc get --json` of five seat
// terminals on an isolated hc 0.1.17 core. t5 carries the repository label of another repository with the same parent.
export type GhAnswer = { readonly status: number; readonly stdout: string; readonly stderr?: string };

export const FIXTURES = join(import.meta.dir, '../fixtures/board');
export const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
export type Json = Record<string, any>;

export const roots: string[] = [];

// The blocked worker t1 last changed its status at 2026-11-02T23:18:42.936Z; the replay runs 11 minutes later.
export const REPLAY_NOW = new Date(1_793_661_522_936 + 11 * 60_000);
// hc-ls.json is the unfiltered list. `ls --label` keeps the rows whose recorded labels match, as the live core did.
export const HC = `#!${process.execPath}
const { readFileSync } = require('fs');
const args = process.argv.slice(2);
// The recorded core labelled its Codex worker "worker"; the worker seat id states the route now.
const gets = readFileSync(process.env.FIXTURES + '/hc-get.jsonl', 'utf8').trim().split('\\n').map(line => JSON.parse(line))
  .map(get => get.labels['repo-harness.seat'] === 'worker' ? { ...get, labels: { ...get.labels, 'repo-harness.seat': 'worker-astra-medium' } } : get);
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

export interface Replay {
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
  /** Recorded host install profile (`local` default -> GraphQL batching; `cloud` -> REST only). */
  readonly profile?: 'local' | 'cloud';
}

export function issueNode(data: Json, number: number): Json {
  return data.repository.issue.subIssues.nodes.find((node: Json) => node.number === number);
}

export const CROSS_PARENT_REPOSITORY = 'aimpact-inc/byok-sdk';
export const FOREIGN_REPOSITORY = 'astrozi-ai/mingli-ui';

/**
 * Moves parent #1474 into another repository and adds a closed sub-issue of a third repository with the number of #1475
 * and no tier label (#4267). The board repository keeps every recorded sub-issue and pull request. The twin's milestone
 * does not decode: the board reads only membership of a sub-issue in another repository.
 */
export function crossRepositoryParent(data: Json): void {
  const home = data.repository.nameWithOwner;
  data.repository.nameWithOwner = CROSS_PARENT_REPOSITORY;
  data.repository.databaseId = 4267;
  const nodes = data.repository.issue.subIssues.nodes as Json[];
  for (const node of nodes) node.repository = { nameWithOwner: home };
  const twin = structuredClone(issueNode(data, 1475));
  nodes.push({ ...twin, state: 'CLOSED', labels: { ...twin.labels, nodes: [] }, milestone: {}, url: `https://github.com/${FOREIGN_REPOSITORY}/issues/1475`, repository: { nameWithOwner: FOREIGN_REPOSITORY } });
}

export function qualifyParentRefs(data: Json): void {
  for (const pr of Object.values(data.repository) as Json[]) pr.body = pr.body.replaceAll('Refs #1474', `Refs ${CROSS_PARENT_REPOSITORY}#1474`);
}

/**
 * `replayInput` with the parent of `crossRepositoryParent`, named as `aimpact-inc/byok-sdk#1474` from the board repository.
 * The pull requests name the parent as `aimpact-inc/byok-sdk#1474`: a bare `#1474` names an issue of the board repository.
 */
export function crossRepositoryInput(options: Replay, calls: string[][] = []): BoardCollectInput {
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

export function subIssuePages(read: Json, size: number): Json[] {
  const { nodes } = read.data.repository.issue.subIssues;
  const count = Math.ceil(nodes.length / size);
  return Array.from({ length: count }, (_, at) => {
    const page = structuredClone(read);
    page.data.repository.issue.subIssues = { pageInfo: { hasNextPage: at < count - 1, endCursor: `c${at + 1}` }, nodes: nodes.slice(at * size, (at + 1) * size) };
    return page;
  });
}

export function comment(body: string, createdAt: string): Json {
  return { url: `https://github.com/Ancienttwo/repo-harness/issues/1#issuecomment-${Date.parse(createdAt)}`, createdAt, authorAssociation: 'OWNER', body };
}

// `gh api` of an absent path, as the live CLI answers it: exit 1, the JSON body on stdout, the message on stderr.
export const POLICY_ABSENT = { status: 1, stdout: '{"message":"Not Found","status":"404"}', stderr: 'gh: Not Found (HTTP 404)' };
export const POLICY_OFF = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"publication":{"acceptance_merge":"off"}}').toString('base64') }) };

export async function replay(options: Replay = {}): Promise<BoardV1> {
  return await collectBoard(replayInput(options));
}

export function replayInput(options: Replay): BoardCollectInput {
  const root = tmpWorkspace('board'); roots.push(root);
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
      run: options.archctx ?? ((_binary, args, { input }) => {
        if (args[0] !== 'resolve' || args[1] !== '--paths-from' || args[2] !== '-' || input === undefined) throw new Error(`unexpected archctx call: ${args.join(' ')}`);
        const results = input.trim().split('\n').map((path) => {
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



export function withoutHazards(pr: Json): void {
  pr.files.nodes = pr.files.nodes.filter((node: Json) => !node.path.startsWith('.github/'));
  pr.files.totalCount = pr.files.nodes.length;
}

export function asSmallFix(pr: Json): void {
  pr.files.nodes = pr.files.nodes.slice(0, 3);
  pr.files.totalCount = 3;
  pr.comments.nodes = [];
}

export function recordedReadinessGh(failRepository: () => boolean): (args: readonly string[]) => { status: number; stdout: string; stderr?: string } {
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

export const POLICY_ON = { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from('{"publication":{"acceptance_merge":"on"}}').toString('base64') }) };

/** An I2 path that is no auto-pilot owner-park path: it makes #1491 a dual-review head without a park (#3885). */
export const DUAL_PATH = 'src/effects/board/closeout.ts';

/** #1491 (closes #1475) is accepted by record, green and ready; the plan orders #1475 first and #1475 is tier:medium. `dual` adds `DUAL_PATH` to #1491. */
export function mergeReplay(edit: { parent?: (data: Json) => void; pulls?: (data: Json) => void; order?: (number | number[])[]; holds?: Json[]; dual?: boolean } = {}, options: Replay = {}): Replay {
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

export async function mergeReason(edit: Parameters<typeof mergeReplay>[0] = {}, options: Replay = {}, pr = 1491): Promise<string> {
  const decision = boardMergeDecisions(await replay(mergeReplay(edit, options))).find(entry => entry.pr === pr)!;
  return decision.eligible ? 'eligible' : decision.reason;
}

export const AUTOPILOT_ON = {};
