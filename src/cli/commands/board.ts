import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { readFileSync, realpathSync } from 'fs';
import { devNull, tmpdir } from 'os';
import { basename, resolve } from 'path';
import { fileURLToPath } from 'url';
import { parseIssueRef, type IssueRefV1 } from '../../core/board/github-repository';
import { AdvisorSeatError, advisorSeatSendFailure, readAdvisorSeat, sendToAdvisorSeat } from '../../core/board/seats-dispatch/advisor-seat';
import { AutopilotError, DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS, formatBoardWorkerCapacity, isAutopilotEnabled, type AutopilotStateV1 } from '../../core/board/autopilot';
import { autopilotStatePath, isAdvisorSeatInReset, readAutopilotStateAtPath, readAutopilotStateIfGitRepo, recordAutopilotAdvisorTick } from '../../effects/board/seats-dispatch/autopilot-store';
import {
  advisorTimerTerminalRepository,
  runAdvisorTimerCycle,
  startAdvisorTimer,
} from '../../effects/board/attention-inbox/advisor-timer';
import {
  createAdvisorTimerEventSpoolSubscriber,
  ingestAdvisorTimerBotEvent,
} from '../../effects/board/attention-inbox/advisor-timer-events';
import { scanStandaloneIntakeCandidates } from '../../effects/board/attention-inbox/advisor-timer-intake';
import { advisorTimerLogPath } from '../../effects/board/attention-inbox/advisor-timer-log';
import {
  ADVISOR_TIMER_START_TIMEOUT_MS,
  AdvisorTimerError,
  type AdvisorTimerIssueEventSubscriber,
} from '../../effects/board/attention-inbox/advisor-timer-shared';
import { advisorTimerTicker } from '../../effects/board/attention-inbox/advisor-timer-ticker';
import { extractTriageManifestPaths, filterReadyStandaloneCandidates, type StandaloneEvaluatedCandidateV1, type StandaloneIntakeScanResultV1 } from '../../core/board/seats-dispatch/autopilot-tick-delivery';
import { readAutopilotQuotaAuthority, type AttentionQuotaPorts, type AttentionSeatConfiguration } from '../../effects/board/attention-inbox/attention-autopilot';
import {
  createScheduledCapacitySnapshotRunner,
  type ScheduledCapacitySnapshotOutcome,
  type ScheduledCapacitySnapshotRunnerOptions,
} from '../../effects/board/seats-dispatch/capacity';
import { CapacityError } from '../../core/board/seats-dispatch/capacity';
import { readQuotaReport } from '../../effects/board/quota';
import type { QuotaReport } from '../../core/board/seats-dispatch/quota';
import { readSeatsConfiguration, type SeatsConfiguration } from '../../effects/board/seats-dispatch/seats-configuration';
import { seatAccountQuotas, type SeatAccountQuotas } from '../../core/board/seats-dispatch/seat-routing';
import type { SeatOverridesV1 } from '../../core/board/seats-dispatch/seat-overrides';
import type { SeatsConfigV1 } from '../../core/board/seats-settings';
import { busyRepositoryWorkerCount } from '../../core/board/seats-dispatch/desk';
import { createAttentionEngineRunner } from '../../effects/board/attention-inbox/attention-engine';
import { AttentionWatchError, attentionLogPath, attentionQuotaWatcher, attentionReviewCollector, runAttentionWindow, serviceTerminalRepository, startAttentionWatch, type AttentionWindowReview } from '../../effects/board/attention-inbox/attention-watch';
import { HerdrSpaceMissingError } from '../../effects/terminal/herdr-app';
import { evaluateBoardAttention, renderAttentionText } from '../../core/board/attention';
import type { AdvisorTimerHostPortsV1, AttentionHostPortsV1, AttentionSentV1 } from '../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1, BoardV1 } from '../../core/board/board-contract';
import { BoardSourceError, newestProtocolComment, type AdvisorPlanCommentFieldsV1, type BoardCommentPageV1, type BoardOpenIssueSummaryV1, type BoardParentReadV1 } from '../../core/board/source';
import { decodePlanBlock, PLAN_COMMENT_HEADER, PlanBlockError, planOrderUnits } from '../../core/board/plan-block';
import { collectBoardAsync, collectBoardThroughAsync } from '../../effects/board/collect';
import { BoardCollectError, readGhJson, runGhText, type GhCallResult } from '../../effects/board/collect-gh';
import { readPrCiRuns } from '../../effects/board/board-snapshot/collect-github';
import { readIssueComments, readRepositoryId } from '../../effects/board/github-reads';
import { readParent } from '../../effects/board/collect-parent';
import { readPullRequests } from '../../effects/board/board-snapshot/collect-pull-requests';
import { createKeyedSources } from '../../effects/board/board-snapshot/keyed-sources';
import { renderDependencyMigrationPlan } from '../../core/board/board-snapshot/dependency-migration';
import { DependencyMigrationError, runDependencyMigration, type DependencyMigrationResultV1 } from '../../effects/board/board-snapshot/dependency-migration';
import { BoardParentsError, collectBoardParents, collectBoardParentsWithRepository, type BoardParentsReadWithRepositoryV1 } from '../../effects/board/board-snapshot/parents';
import { DEFAULT_CLUSTER_MAX_SIZE } from '../../core/board/seats-dispatch/cluster';
import { collectBoardCluster } from '../../effects/board/board-snapshot/cluster';
import { BoardSeatsError, collectBoardSeats } from '../../effects/board/board-snapshot/seats';
import { SEAT_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { SEAT_TOOLS_ENV } from '../../core/board/seats-dispatch/seat-launch-runtimes';
import { gitHubPostPorts, runBoardPost, type AdvisorPlanPostContextV1, type BoardPostPorts } from '../../effects/board/attention-inbox/post';
import { createOwnerQuestionDefaultRunner, gitHubOwnerQuestionDefaultPorts } from '../../effects/board/attention-inbox/owner-question-defaults';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError, BOARD_POST_KINDS, decodePostFields } from '../../core/board/attention-inbox/post';
import { decodeTriageManifest, TriageApplyValidationError, type TriageManifestV1 } from '../../core/board/attention-inbox/triage-apply';
import { gitHubTriageApplyPorts, readDefaultGitHubRepository, readTriageManifestFile, runTriageApply, type TriageApplyPorts, type TriageApplyResultV1 } from '../../effects/board/attention-inbox/triage-apply';
import { DispatchError, planDispatch, type DispatchPlanV1 } from '../../core/board/seats-dispatch/dispatch';
import { runDispatch } from '../../effects/board/seats-dispatch/dispatch';
import { runReview, type ReviewInput, type ReviewLaunch, type ReviewResultV1 } from '../../effects/board/acceptance-gate/review';
import { publishSeatReceipt, readSeatReceipt } from '../../effects/review/review-collect';
import { agyReviewSource } from '../../effects/board/agy-review-session';
import { ReviewPublishError } from '../../effects/review/review-publish';
import { runBoardMerge, type BoardMergeResultV1 } from '../../effects/board/acceptance-gate/merge';
import {
  OWNER_DIGEST_TIMES_ENV_KEY,
  OwnerInboxError,
  buildMergeOutcomeUnknownNotifyEvent,
  parseDigestTimes,
  resolveConfiguredOwnerDigestTimes,
} from '../../core/board/attention-inbox/owner-inbox';
import {
  createScheduledOwnerDigestRunner,
  isOwnerNotifyConfigured,
  type OwnerDigestNotify,
  type OwnerDigestResultV1,
  type ScheduledOwnerDigestRunnerInput,
} from '../../effects/board/attention-inbox/owner-inbox';
import { seatLaunch, SeatProviderUnavailableError } from './seats';
import { runBoardCloseout } from '../../effects/board/closeout';
import { formatBoardReapText } from '../../core/board/attention-inbox/reap';
import { runBoardReap } from '../../effects/board/attention-inbox/reap';
import { worktreeProcesses } from '../../effects/git/worktree-processes';
import { LIFECYCLE_EVENT_PROTOCOL, lifecycleIndexPath, recordLifecycleEvents, sanitized, summarizeWorktreeHooks, type CliFrictionEvent, type LifecycleEvent } from '../../effects/board/board-snapshot/lifecycle-index';
import { linkedPullRequests } from '../../core/board/board-snapshot/board';
import { bodyLinks } from '../../core/board/board-contract';
import { projectBoardRetro, type RetroEventV1, type RetroPullRequestInputV1 } from '../../core/board/acceptance-gate/retro';
import type { BoardPullRequestReadV1 } from '../../core/board/source';
import { HOOK_EVENT_TELEMETRY_PATH, HOOK_EVENT_TELEMETRY_PROTOCOL } from '../hook/event-telemetry';
import { ROUTES } from '../hook/route-registry';
import { withOsc7577WatchLifecycle } from '../../effects/terminal/osc7577';
import type { BoardCloseoutV1 } from '../../effects/board/closeout';
import type { DispatchResultV1 } from '../../effects/board/seats-dispatch/dispatch';
import type { DispatchSkipReason } from '../../core/board/seats-dispatch/dispatch';
import type { ReviewSkipReason } from '../../core/board/acceptance-gate/review-gate';

interface BoardOptions {
  readonly parent?: string;
  readonly json?: boolean;
}

interface ClusterOptions extends BoardOptions {
  readonly open?: boolean;
  readonly includeLoose?: boolean;
  readonly maxSize: string;
}

interface AttentionOptions extends BoardOptions {
  readonly watch?: boolean;
  readonly deliver?: boolean;
  readonly review?: boolean;
}

const CLI_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));

interface MigrateDependenciesOptions extends BoardOptions {
  readonly apply?: boolean;
  readonly plan?: string;
}

interface PostOptions extends BoardOptions {
  readonly target: string;
  readonly fieldsFile?: string;
  readonly park?: string;
  readonly reason?: string;
  readonly recommendation?: string;
  readonly default?: string;
  readonly deadline?: string;
  readonly after?: string;
  readonly dryRun?: boolean;
}

interface TriageCheckOptions extends BoardOptions {
  readonly manifest: string;
}

interface TriageApplyOptions extends TriageCheckOptions {
  readonly dryRun?: boolean;
}

export class BoardWriteSeatError extends Error {
  readonly code = 'board_write_seat_refused' as const;
  constructor(message: string) {
    super(message);
    this.name = 'BoardWriteSeatError';
  }
}

export function assertBoardWriteSeat(env: NodeJS.ProcessEnv = process.env, command = 'board'): void {
  if (env[SEAT_ENV] === 'advisor') {
    throw new BoardWriteSeatError(`the advisor seat cannot run mutating rh ${command}`);
  }
}

const ADVISOR_ALLOWED_POST_KINDS: ReadonlySet<string> = new Set(['decision', 'advisor-plan', 'hold', 'release-set-go']);

export function assertBoardPostSeat(kind: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env[SEAT_ENV] !== 'advisor') return;
  if (!ADVISOR_ALLOWED_POST_KINDS.has(kind)) {
    throw new BoardWriteSeatError(`the advisor seat cannot run mutating rh board post ${kind}`);
  }
  const tools = (env[SEAT_TOOLS_ENV] ?? '').split(',').map(tool => tool.trim());
  if (!tools.includes('gh')) {
    throw new BoardWriteSeatError(`the advisor seat cannot run rh board post ${kind} without the gh tool grant`);
  }
}

function writeBoardWriteSeatRefusal(error: BoardWriteSeatError): void {
  process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: `${error.code}: ${error.message}` })}\n`);
  process.exitCode = 1;
}

function parentRef(options: BoardOptions): IssueRefV1 {
  if (options.parent === undefined) throw new BoardCollectError('--parent <issue number> is required');
  const ref = parseIssueRef(options.parent);
  if (ref === null) throw new BoardCollectError(`--parent ${JSON.stringify(options.parent)} is not <number> or <owner>/<repo>#<number>`);
  return ref;
}

function parentNumber(options: BoardOptions): number {
  const ref = parentRef(options);
  if (ref.repository !== null) throw new BoardCollectError('only board review accepts --parent <owner>/<repo>#<number>; pass the issue number of this repository');
  return ref.number;
}

/** `--issues n[,m,...]`: one or more distinct issue numbers. */
function bundleIssues(value: string): readonly number[] {
  const entries = value.split(',');
  if (entries.length < 1 || entries.some(entry => !/^[1-9][0-9]*$/u.test(entry)) || new Set(entries).size !== entries.length) {
    throw new BoardCollectError('--issues takes one or more distinct issue numbers separated by commas, such as 12 or 12,13');
  }
  return entries.map(Number);
}

/** The one JSON object of `--fields-file`; a path that does not read, or that holds no JSON object, is refused input. */
function readFieldsFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new BoardPostFieldsError('fields', `the file ${path} cannot be read`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BoardPostFieldsError('fields', `the file ${path} is not JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BoardPostFieldsError('fields', 'not a JSON object');
  return value as Record<string, unknown>;
}

/** A collect or source failure is the whole result; the board has no partial form. */
function guarded<T extends BoardOptions>(action: (options: T) => void | Promise<void>): (options: T) => Promise<void> {
  return async (options) => {
    try {
      await action(options);
    } catch (error) {
      if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AttentionWatchError || error instanceof AdvisorTimerError || error instanceof AutopilotError)) throw error;
      process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
      process.exitCode = 1;
    }
  };
}

function migrationText(result: DependencyMigrationResultV1): string {
  return [...result.labels.map(label => `label ${label.name}: ${label.result}`),
    ...result.edges.map(edge => `#${edge.issue} blocked by #${edge.blocker}: ${edge.result} (line ${edge.line_number}: ${edge.line.trim()})`),
    ...result.skipped.map(line => `#${line.issue} line ${line.line_number}: skipped (${line.line.trim()})`)].join('\n') + '\n';
}

function dispatchText(plan: DispatchPlanV1, started: readonly number[]): string {
  return plan.decisions.map(decision => decision.action === 'skip'
    ? `#${decision.issue} skipped (${decision.reason}): ${decision.detail}`
    : `#${decision.issue} ${started.includes(decision.issue) ? 'started' : 'ready'} on ${decision.seat}: ${decision.route_line}`).join('\n') + '\n';
}

function reviewText(result: ReviewResultV1): string {
  const started = new Set(result.started.map(entry => `${entry.pr}:${entry.seat}`));
  const refused = new Map(result.refused.map(entry => [entry.pr, entry.reason]));
  const lines = result.decisions.map(decision => decision.action === 'skip'
    ? `PR #${decision.pr} skipped (${decision.reason}): ${decision.detail}`
    : refused.has(decision.pr) ? `PR #${decision.pr} refused: ${refused.get(decision.pr)}`
      : `PR #${decision.pr} ${decision.seats.map(({ seat, delta_from }) => `${started.has(`${decision.pr}:${seat}`) ? 'started' : 'ready'} on ${seat} (${delta_from === null ? 'full review' : `delta review since ${delta_from}`})`).join('; ')}`);
  return `${lines.join('\n')}\n`;
}

function mergeText(result: BoardMergeResultV1, requested: number | null, dryRun: boolean, all = false): string {
  const lines = result.decisions.map(decision => (decision.eligible ? `PR #${decision.pr} eligible` : `PR #${decision.pr} not eligible (${decision.reason}): ${decision.detail}`));
  if (requested !== null && !result.decisions.some(decision => decision.pr === requested)) lines.push(`PR #${requested} is not an open pull request of the board`);
  if (!all) {
    if (result.target === null) lines.push('no eligible pull request selected; nothing merged');
    else if (dryRun) lines.push(`PR #${result.target} would merge`);
    else lines.push(JSON.stringify(result.merge));
    return `${lines.join('\n')}\n`;
  }
  const merged = result.merged ?? [];
  const refused = result.refused ?? null;
  const remaining = result.remaining ?? [];
  if (result.target === null) {
    lines.push('no eligible pull request selected; nothing merged');
  } else if (dryRun) {
    for (const pr of remaining) lines.push(`PR #${pr} would merge`);
  } else {
    for (const entry of merged) lines.push(JSON.stringify(entry.merge));
    if (refused !== null) {
      lines.push(`PR #${refused.pr} ${refused.exit_code === 5 ? 'outcome unknown' : 'refused'}: ${JSON.stringify(refused.merge)}`);
    }
    const mergedList = merged.length === 0 ? 'none' : merged.map(entry => `#${entry.pr}`).join(', ');
    const remainingList = remaining.length === 0 ? 'none' : remaining.map(pr => `#${pr}`).join(', ');
    lines.push(refused === null
      ? `merged: ${mergedList}; remaining: ${remainingList}`
      : `merged: ${mergedList}; stopped at PR #${refused.pr}; remaining: ${remainingList}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Skip reasons that show a routing, quota or plan problem; the other reasons are ordinary board state. */
const DISPATCH_FRICTION: ReadonlySet<DispatchSkipReason> = new Set(['kind_label_invalid', 'tier_invalid', 'tier_mixed', 'route_conflict', 'no_route', 'over_limit']);
const REVIEW_FRICTION: ReadonlySet<ReviewSkipReason> = new Set(['acceptance_unknown', 'writer_family_unknown', 'review_family_unavailable', 'plan_unavailable', 'launch_circuit_broken']);

/** The closed error code of a refused board command; the message is free text and never leaves the command. */
function boardErrorCode(error: Error): string {
  if (error instanceof SeatProviderUnavailableError || error instanceof HerdrSpaceMissingError) return error.code;
  return error instanceof DispatchError ? 'dispatch_refused' : error instanceof BoardSourceError ? 'board_source_invalid' : 'board_collect_failed';
}

const friction = (command: CliFrictionEvent['command'], fields: Partial<Pick<CliFrictionEvent, 'issue' | 'pr'>> & { readonly error_code: string }): CliFrictionEvent =>
  ({ kind: 'cli.friction', command, issue: fields.issue ?? null, pr: fields.pr ?? null, error_code: fields.error_code, blocker_codes: [] });

const seatEvent = (phase: 'launch' | 'close', seat: string, fields: { readonly terminal?: string; readonly issue?: number; readonly pr?: number | null }): LifecycleEvent => ({
  kind: 'seat.lifecycle', phase, seat, terminal: fields.terminal ?? null, issues: fields.issue === undefined ? [] : [fields.issue], pr: fields.pr ?? null,
  model: null, duration_ms: null, transcript_path: null,
});

function dispatchEvents(result: DispatchResultV1): LifecycleEvent[] {
  return [...result.started.map(entry => seatEvent('launch', entry.seat, { issue: entry.issue })),
    ...result.plan.decisions.flatMap(decision => decision.action === 'skip' && DISPATCH_FRICTION.has(decision.reason)
      ? [friction('board_dispatch', { issue: decision.issue, error_code: decision.reason })] : [])];
}

function reviewEvents(result: ReviewResultV1): LifecycleEvent[] {
  return [...result.started.map(entry => seatEvent('launch', entry.seat, { pr: entry.pr })),
    ...result.decisions.flatMap(decision => decision.action === 'skip' && REVIEW_FRICTION.has(decision.reason)
      ? [friction('board_review', { pr: decision.pr, error_code: decision.reason })] : []),
    ...result.refused.map(entry => friction('board_review', { pr: entry.pr, error_code: 'review_start_refused' }))];
}

/** A closed seat terminal, and the hook counts of a worktree whose checkout is gone; a kept checkout keeps its log for a later closeout. */
export function closeoutEvents(result: BoardCloseoutV1): LifecycleEvent[] {
  const closed = [...result.panes.map(pane => ({ pane, pr: result.pr })), ...result.stale_terminals.map(pane => ({ pane, pr: null }))]
    .flatMap(({ pane, pr }) => pane.outcome === 'closed' && pane.seat !== null ? [seatEvent('close', pane.seat, { terminal: pane.address, pr })] : []);
  const hooks = result.hook_summary !== null && result.worktree.path !== null && result.worktree.checkout_present === false ? [{
    kind: 'worktree.hook_summary' as const, worktree_id: basename(result.worktree.path), pr: result.pr, branch: result.hook_summary.branch, counts_by_code: result.hook_summary.counts_by_code,
  }] : [];
  return [...closed, ...hooks];
}

type IndexedEvent = LifecycleEvent & { readonly at: string };

/** One record of the lifecycle index of `repositoryId` that the writer's own I1 shape gate accepts. */
function indexedEvent(record: unknown, repositoryId: number): record is IndexedEvent {
  if (typeof record !== 'object' || record === null) return false;
  const { protocol, repository_id: repository, at } = record as Record<string, unknown>;
  if (protocol !== LIFECYCLE_EVENT_PROTOCOL || repository !== repositoryId || typeof at !== 'string' || Number.isNaN(Date.parse(at))) return false;
  // A record with a missing list throws inside the gate; it is refused like any other shape.
  try { return sanitized(record as LifecycleEvent); } catch { return false; }
}

/** The events of the lifecycle index. The file is user-writable input: a missing file or any line that the gate refuses ends the retro. */
function readLifecycleIndex(repositoryId: number, env: NodeJS.ProcessEnv): IndexedEvent[] {
  const path = lifecycleIndexPath(repositoryId, env);
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { throw new BoardCollectError(`the lifecycle index ${path} cannot be read; run rh board commands that record events first`); }
  return text.split('\n').flatMap((line, at) => {
    if (line === '') return [];
    let record: unknown = null;
    try { record = JSON.parse(line); } catch { /* refused below */ }
    if (!indexedEvent(record, repositoryId)) throw new BoardCollectError(`the lifecycle index ${path} line ${at + 1} is not a lifecycle event of repository ${repositoryId}`);
    return [record];
  });
}

/** The most merged pull requests or closed issues of one `--since` window. */
const RETRO_LIST_LIMIT = 500;

/** The numbers of a `gh pr list` or `gh issue list` answer; a full page refuses the window, because a count would be short. */
function listedNumbers(repo_root: string, kind: 'pr' | 'issue', search: string): number[] {
  const list = readGhJson({ repo_root }, [kind, 'list', '--state', kind === 'pr' ? 'merged' : 'closed', '--search', search, '--json', 'number', '--limit', String(RETRO_LIST_LIMIT + 1)]);
  if (!Array.isArray(list) || !list.every(entry => Number.isSafeInteger(entry?.number))) throw new BoardCollectError(`gh ${kind} list did not return numbers`);
  if (list.length > RETRO_LIST_LIMIT) throw new BoardCollectError(`the window holds more than ${RETRO_LIST_LIMIT} ${kind === 'pr' ? 'merged pull requests' : 'closed issues'}; pass a shorter --since`);
  return list.map(entry => entry.number as number);
}

const DURATION_MS = { h: 3_600_000, d: 86_400_000 } as const;

/** `--since <n>h|<n>d`: the start of the window. */
function sinceStart(value: string, now: Date): string {
  const match = /^([1-9][0-9]{0,4})([hd])$/u.exec(value);
  if (match === null) throw new BoardCollectError('--since takes a duration such as 48h or 14d');
  // GitHub search dates take whole seconds.
  return new Date(now.getTime() - Number(match[1]) * DURATION_MS[match[2] as 'h' | 'd']).toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

/** `rh board retro`: one read of GitHub and the lifecycle index, no write. Exactly one of `--parent` and `--since` selects the scope. */
function collectRetro(options: BoardOptions & { readonly since?: string }, env: NodeJS.ProcessEnv): ReturnType<typeof projectBoardRetro> {
  if ((options.parent === undefined) === (options.since === undefined)) throw new BoardCollectError('board retro takes exactly one of --parent <issue number> and --since <duration>');
  const repo_root = process.cwd();
  const now = new Date();
  const repositoryId = readRepositoryId({ repo_root });
  const events = readLifecycleIndex(repositoryId, env);
  const pullRequests = (
    repository: string,
    reads: readonly BoardPullRequestReadV1[],
    scope: (issue: number) => boolean,
    closedScope: (issue: number) => boolean,
  ): RetroPullRequestInputV1[] =>
    reads.filter(read => read.state === 'merged').map((read) => {
      const { closes, refs } = bodyLinks(repository, read.body);
      return {
        read,
        issues: [...new Set([...closes, ...refs])].filter(scope),
        closed_issues: [...new Set(closes)].filter(closedScope),
        runs: readPrCiRuns({ repo_root }, repository, read),
      };
    });
  if (options.since === undefined) {
    const { parent } = readParent({ repo_root, parent: parentNumber(options) });
    const [owner, name] = parent.repository.name_with_owner.split('/') as [string, string];
    const candidates = [...new Set(parent.sub_issues.flatMap(issue => issue.pull_request_candidates))].sort((left, right) => left - right);
    const linked = linkedPullRequests(parent, readPullRequests({ repo_root }, owner, name, candidates));
    const issues = new Set(parent.sub_issues.map(issue => issue.number));
    const closedSubIssues = new Set(parent.sub_issues.filter(issue => issue.state === 'closed').map(issue => issue.number));
    const prs = new Set(linked.map(read => read.number));
    const related = (event: IndexedEvent): boolean => event.kind === 'seat.lifecycle' ? (event.pr !== null && prs.has(event.pr)) || event.issues.some(issue => issues.has(issue))
      : event.kind === 'cli.friction' ? (event.pr !== null && prs.has(event.pr)) || (event.issue !== null && issues.has(event.issue)) : prs.has(event.pr);
    return projectBoardRetro({
      observed_at: now.toISOString(), repository_id: repositoryId, scope: { parent: parent.parent.number },
      closed_issues: closedSubIssues.size,
      pull_requests: pullRequests(parent.repository.name_with_owner, linked, issue => issues.has(issue), issue => closedSubIssues.has(issue)),
      events: events.filter(related) satisfies RetroEventV1[],
    });
  }
  const since = sinceStart(options.since, now);
  const repository = (readGhJson({ repo_root }, ['repo', 'view', '--json', 'nameWithOwner']) as { nameWithOwner?: unknown } | null)?.nameWithOwner;
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new BoardCollectError('the local GitHub repository is unknown');
  const [owner, name] = repository.split('/') as [string, string];
  const merged = listedNumbers(repo_root, 'pr', `merged:>=${since}`);
  const closedListed = listedNumbers(repo_root, 'issue', `closed:>=${since}`);
  const closedSet = new Set(closedListed);
  return projectBoardRetro({
    observed_at: now.toISOString(), repository_id: repositoryId, scope: { since },
    closed_issues: closedListed.length,
    pull_requests: pullRequests(repository, readPullRequests({ repo_root }, owner, name, merged), () => true, issue => closedSet.has(issue)),
    events: events.filter(event => Date.parse(event.at) >= Date.parse(since)),
  });
}

/**
 * `--parent` and `--json` belong to `board`. The root program does not use
 * positional options, so Commander binds them to `board` wherever they
 * appear; `board attention` reads them with `optsWithGlobals()`. They are not
 * mandatory options, because Commander would then check them for the
 * subcommand's ancestors too; `parentNumber` checks `--parent`.
 *
 * `postPorts` is the seam of `board post`: the composition root leaves it out, so the command reads and posts through `gh`, and a test
 * passes its own ports to prove that `--dry-run` writes nothing.
 */
function triageApplyText(result: TriageApplyResultV1): string {
  const lines = result.operations.map((op) => {
    switch (op.kind) {
      case 'set_labels': return `set_labels #${op.issue}: ${op.labels.join(', ')}`;
      case 'add_sub_issue': return `add_sub_issue #${op.parent} <- #${op.issue}`;
      case 'close_duplicate': return `close_duplicate #${op.issue} -> #${op.canonical}`;
      case 'post_plan': return result.dry_run
        ? `post_plan #${op.parent}: dry-run (${op.body.split('\n').length} lines)`
        : `post_plan #${op.parent}: ${result.plan_comment_url}`;
    }
  });
  return `${lines.join('\n')}\n`;
}

function renderBoardText(boardRead: BoardV1): string {
  const planSummary = boardRead.plan.status === 'observed'
    ? `observed (r${boardRead.plan.revision ?? '?'}): ${boardRead.plan.comment_url}`
    : boardRead.plan.status;
  const advisorPlanSummary = boardRead.advisor_plan === undefined
    ? 'absent'
    : boardRead.advisor_plan.status === 'observed'
      ? `observed (${boardRead.advisor_plan.baseline}): ${boardRead.advisor_plan.comment_url}`
      : `unavailable: ${boardRead.advisor_plan.comment_url}`;
  const decisions = boardRead.decisions ?? [];
  const decisionLines = decisions.length === 0
    ? ['Decisions: none']
    : [
      `Decisions (${decisions.length}):`,
      ...decisions.map(decision => `- ${decision.url} (${decision.applies_to.map(n => `#${n}`).join(', ')}): ${decision.decision}`),
    ];
  const lines = [
    `Parent #${boardRead.parent.number} [${boardRead.parent.state}]: ${boardRead.parent.title}`,
    `Plan: ${planSummary}`,
    `Advisor plan: ${advisorPlanSummary}`,
    ...decisionLines,
    `Items (${boardRead.items.length}):`,
    ...boardRead.items.map(item =>
      `- #${item.number} [${item.state}${item.tier === null ? '' : `/${item.tier}`}] claim=${item.claim.status} prs=${item.pull_requests.map(pr => `#${pr}`).join(',') || 'none'}: ${item.title}`),
    `Pull requests (${boardRead.pull_requests.length}):`,
    ...boardRead.pull_requests.map(pr =>
      `- PR #${pr.number} [${pr.state}] check=${pr.required_check.status} acceptance=${pr.acceptance.status}: ${pr.url}`),
    `Seats: ${boardRead.execution.status === 'observed' ? `${boardRead.execution.terminals.length} live` : `unavailable (${boardRead.execution.reason})`}`,
  ];
  return `${lines.join('\n')}\n`;
}

function runTriageCommand(
  options: TriageCheckOptions,
  apply: boolean,
  triagePorts: (repo_root: string) => TriageApplyPorts,
  mutatingCommand?: string,
): void {
  try {
    if (mutatingCommand !== undefined) assertBoardWriteSeat(process.env, mutatingCommand);
    const repo_root = process.cwd();
    const manifest = readTriageManifestFile(options.manifest);
    const result = runTriageApply({
      repo_root,
      manifest,
      dry_run: !apply,
      ...(apply ? { ports: triagePorts(repo_root) } : {}),
    });
    process.stdout.write(options.json === true ? `${JSON.stringify(result)}\n` : triageApplyText(result));
  } catch (error) {
    if (error instanceof BoardWriteSeatError) {
      writeBoardWriteSeatRefusal(error);
      return;
    }
    if (!(error instanceof TriageApplyValidationError || error instanceof BoardPostFieldsError || error instanceof BoardPostRoundtripError
      || error instanceof BoardPostSupersedesError || error instanceof BoardCollectError || error instanceof AutopilotError)) throw error;
    const code = error instanceof BoardCollectError ? null : error.code;
    process.stderr.write(`${JSON.stringify({ ok: false, error: code ?? error.name, message: code === null ? error.message : `${code}: ${error.message}` })}\n`);
    process.exitCode = error instanceof TriageApplyValidationError || error instanceof BoardPostFieldsError || error instanceof BoardPostSupersedesError ? 2 : 1;
  }
}

export function buildBoardCommand(host: BoardReapHostPortsV1, attentionHost: AttentionHostPortsV1, advisorTimerHost: AdvisorTimerHostPortsV1,
  postPorts: (repo_root: string) => BoardPostPorts = gitHubPostPorts,
  triagePorts: (repo_root: string) => TriageApplyPorts = repoRoot => gitHubTriageApplyPorts(repoRoot),
  advisorPlanContext: (args: {
    readonly repo_root: string;
    readonly target: number;
    readonly host: BoardHostPortsV1;
    readonly advisor_plan_fields?: AdvisorPlanCommentFieldsV1;
  }) => Promise<AdvisorPlanPostContextV1> = buildAdvisorPlanPostContext,
  notify?: OwnerDigestNotify): Command {
  const board = declareCommandEnvironment(new Command('board'), 'both', { inherit: false })
    .description('Read a parent issue board, or list the parents and seats of this repository')
    .option('--parent <number>', 'Parent issue number; board review also accepts <owner>/<repo>#<number>')
    .option('--json', 'Output JSON: the repo-harness.board document, or with attention the repo-harness.board-attention document')
    .action(guarded(async (options: BoardOptions) => {
      if (options.json !== true) throw new BoardCollectError('board prints JSON only; pass --json');
      process.stdout.write(`${JSON.stringify(await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host }))}\n`);
    }));
  declareCommandEnvironment(board.command('read'), 'both')
    .description('Read one parent issue board without mutating state (takes --parent and --json)')
    .action((_options: BoardOptions, command: Command) => guarded(async (options: BoardOptions) => {
      const boardRead = await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host });
      process.stdout.write(options.json === true ? `${JSON.stringify(boardRead)}\n` : renderBoardText(boardRead));
    })(command.optsWithGlobals<BoardOptions>()));
  const attention = declareCommandEnvironment(board.command('attention'), 'local')
    .description('Run the attention rules on the board of one parent issue (takes the board options --parent and --json)')
    .option('--watch', 'Stay resident: one board read per window (15 min while a worker seat runs, else 60 min); runs only in the terminal that `attention start` opens')
    .option('--deliver', 'With --watch: send the findings to the seat terminals with hc send')
    .option('--review', 'With --watch --deliver: start review seats each window and collect finished receipts every 30 seconds')
    .action(async (_options: AttentionOptions, command: Command) => {
      const options = command.optsWithGlobals<AttentionOptions>();
      if (options.watch === true) return watchAttention(options, host, attentionHost, notify);
      return guarded(async (options: AttentionOptions) => {
        if (options.deliver === true) throw new AttentionWatchError('--deliver needs --watch');
        if (options.review === true) throw new AttentionWatchError('--review needs --watch');
        const attention = evaluateBoardAttention(await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host }));
        process.stdout.write(options.json === true ? `${JSON.stringify(attention)}\n` : renderAttentionText(attention));
      })(options);
    });
  attention.command('start')
    .description('Start the resident watcher (--watch --deliver) of one parent issue in a new hc terminal, unless one is live (takes --parent)')
    .option('--review', 'Start the watcher with --review')
    .action((_options: AttentionOptions, command: Command) => {
      try {
        assertBoardWriteSeat(process.env, 'board attention start');
        const options = command.optsWithGlobals<AttentionOptions>();
        const parent = parentNumber(options);
        const result = startAttentionWatch({ parent, repository_id: readRepositoryId({ repo_root: process.cwd() }), repo_root: process.cwd(), cli: [process.execPath, CLI_ENTRY], host: attentionHost, ...(options.review === true ? { review: true } : {}) });
        process.stdout.write(`${result.started ? 'Started' : 'Already live:'} the attention watcher of #${parent} in hc terminal ${result.address}.\n`);
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AttentionWatchError || error instanceof AdvisorTimerError || error instanceof AutopilotError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  const advisorTimer = declareCommandEnvironment(board.command('advisor-timer'), 'local')
    .description('Resident per-repository timer that asks the live advisor for a dispatch plan (cadence_minutes when auto-pilot is on, event wakes only when off)')
    .option('--watch', 'Stay resident inside the hc terminal that `advisor-timer start` opens')
    .option('--times <HH:MM,HH:MM>', 'Two local owner digest times as HH:MM,HH:MM (default REPO_HARNESS_OWNER_DIGEST_TIMES or 09:00,18:00)')
    .action(async (options: { watch?: boolean; times?: string }) => {
      if (options.watch === true) return watchAdvisorTimer(host, advisorTimerHost, notify, options.times);
      return guarded(() => {
        throw new AdvisorTimerError('pass --watch (inside an advisor-timer hc terminal) or run `rh board advisor-timer start`');
      })({});
    });
  advisorTimer.command('start')
    .description('Start the resident advisor timer (--watch) of this repository in a new hc terminal, unless one is live')
    .option('--repository <id>', 'Numeric GitHub repository id (skip the GitHub read when already known)')
    .option('--times <HH:MM,HH:MM>', 'Two local owner digest times passed to the resident watcher (default REPO_HARNESS_OWNER_DIGEST_TIMES or 09:00,18:00)')
    .action((options: { repository?: string; times?: string }, command: Command) => {
      try {
        const repoRoot = process.cwd();
        const rawTimes = options.times ?? command.parent?.opts<{ times?: string }>().times;
        const envTimes = process.env[OWNER_DIGEST_TIMES_ENV_KEY]?.trim();
        const digestTimes = rawTimes !== undefined
          ? parseDigestTimes(rawTimes)
          : envTimes !== undefined && envTimes !== ''
            ? parseDigestTimes(envTimes)
            : undefined;
        let repositoryId: number;
        if (options.repository !== undefined) {
          if (!/^[1-9][0-9]*$/u.test(options.repository)) throw new AdvisorTimerError('--repository must be a positive integer GitHub repository id');
          repositoryId = Number(options.repository);
        } else {
          repositoryId = readRepositoryId({ repo_root: repoRoot, timeout_ms: ADVISOR_TIMER_START_TIMEOUT_MS });
        }
        // Isolate the resident Bun process from checkout `.env` and `bunfig.toml` preloads (same form as `board-read.ts`).
        const result = startAdvisorTimer({
          repository_id: repositoryId,
          repo_root: repoRoot,
          cli: [process.execPath, '--no-env-file', `--config=${devNull}`, CLI_ENTRY],
          host: advisorTimerHost,
          ...(digestTimes === undefined ? {} : { digest_times: digestTimes }),
        });
        process.stdout.write(`${result.started ? 'Started' : 'Already live:'} the advisor timer of repository ${repositoryId} in hc terminal ${result.address}.\n`);
      } catch (error) {
        if (error instanceof OwnerInboxError) {
          process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
          process.exitCode = error.code === 'owner_inbox_invalid_option' ? 2 : 1;
          return;
        }
        if (!(error instanceof AdvisorTimerError || error instanceof BoardCollectError || error instanceof BoardSourceError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  advisorTimer.command('event')
    .description('Validate and append one pushed repo-harness.bot-event/v1 GitHub issue event to the advisor-timer spool (takes --payload, --repo, and --json)')
    .option('--payload <json>', 'JSON repo-harness.bot-event/v1 payload (defaults to reading stdin)')
    .option('--repo <path>', 'Target git repository checkout path (defaults to current working directory)')
    .action(async (_options: { payload?: string; repo?: string }, command: Command) => {
      const options = command.optsWithGlobals<BoardOptions & { payload?: string; repo?: string }>();
      try {
        const rawPayload = options.payload ?? readFileSync(0, 'utf8');
        const repoRoot = options.repo === undefined ? process.cwd() : resolve(options.repo);
        const result = await ingestAdvisorTimerBotEvent({ repo_root: repoRoot, payload: rawPayload });
        if (options.json === true) process.stdout.write(`${JSON.stringify(result)}\n`);
        else process.stdout.write(result.accepted ? `Accepted ${result.kind} for #${result.issue}.\n` : `Ignored event (${result.reason}).\n`);
      } catch (error) {
        if (!(error instanceof AdvisorTimerError || error instanceof AutopilotError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('parents'), 'both')
    .description('List the open parent issues of this repository: open issues with sub-issues, their progress and live hc seat count (takes --json)')
    .action((_options: BoardOptions, command: Command) => {
      try {
        if (command.optsWithGlobals<BoardOptions>().json !== true) throw new BoardCollectError('board parents prints JSON only; pass --json');
        process.stdout.write(`${JSON.stringify(collectBoardParents({ repo_root: process.cwd(), host }))}\n`);
      } catch (error) {
        if (!(error instanceof BoardParentsError || error instanceof BoardSourceError || error instanceof BoardCollectError)) throw error;
        const code = error instanceof BoardParentsError ? { code: error.code } : {};
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, ...code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('cluster'), 'both')
    .description('Group loose open issues or one parent’s open sub-issues (takes --parent and --json)')
    .option('--open', 'Scan loose open issues of this repository')
    .option('--include-loose', 'With --parent: combine unclaimed parent sub-issues with loose open issues')
    .option('--max-size <n>', 'Maximum size of a standard-tier bundle', String(DEFAULT_CLUSTER_MAX_SIZE))
    .action((_options: ClusterOptions, command: Command) => guarded((options: ClusterOptions) => {
      if (options.json !== true) throw new BoardCollectError('board cluster prints JSON only; pass --json');
      if ((options.open === true) === (options.parent !== undefined)) throw new BoardCollectError('board cluster takes exactly one of --open and --parent <issue number>');
      if (options.includeLoose === true && options.parent === undefined) throw new BoardCollectError('--include-loose requires --parent <issue number>');
      const max_size = Number(options.maxSize);
      if (!/^[1-9][0-9]*$/u.test(options.maxSize) || !Number.isSafeInteger(max_size)) throw new BoardCollectError('--max-size must be a positive integer');
      const parent = options.open === true ? null : parentNumber(options);
      if (parent !== null && !Number.isSafeInteger(parent)) throw new BoardCollectError('--parent must be an issue number');
      process.stdout.write(`${JSON.stringify(collectBoardCluster({ repo_root: process.cwd(), parent, max_size, include_loose: options.includeLoose === true }))}\n`);
    })(command.optsWithGlobals<ClusterOptions>()));
  declareCommandEnvironment(board.command('triage-check'), 'both')
    .description('Validate a triage bundle manifest offline against ADR-0006 §6 split red lines without writing to GitHub')
    .requiredOption('--manifest <path>', 'Path to the repo-harness.triage-manifest/v1 JSON file')
    .action((_options: TriageCheckOptions, command: Command) => {
      runTriageCommand(command.optsWithGlobals<TriageCheckOptions>(), false, triagePorts);
    });
  declareCommandEnvironment(board.command('triage-apply'), 'both')
    .description('Validate a triage bundle manifest against ADR-0006 §6 split red lines and apply labels, sub-issue links, duplicate closures, and the plan comment')
    .requiredOption('--manifest <path>', 'Path to the repo-harness.triage-manifest/v1 JSON file')
    .option('--dry-run', 'Validate manifest and print the planned operations without writing to GitHub')
    .action((_options: TriageApplyOptions, command: Command) => {
      const options = command.optsWithGlobals<TriageApplyOptions>();
      runTriageCommand(options, options.dryRun !== true, triagePorts, 'board triage-apply');
    });
  declareCommandEnvironment(board.command('dispatch'), 'local')
    .description('Start a seat for each ready unit of the parent plan, or each unblocked sub-issue in blocked-by order when no plan comment exists (takes --parent): worktree, claim comment and worker tab on the routed seat')
    .option('--dry-run', 'Print the decision for each plan issue and start nothing')
    .option('--issues <n[,m,...]>', 'Start only the plan unit with exactly these issues (one singleton issue or a comma-separated bundle); each claim names the bundle when >1 issue, and nothing starts unless every open issue of the unit is ready')
    .option('--early-start', 'Allow the plan unit selected by --issues to start before its blockers close')
    .action(async (options: { dryRun?: boolean; issues?: string; earlyStart?: boolean }, command: Command) => {
      if (options.earlyStart && options.issues === undefined) command.error('--early-start requires --issues');
      try {
        assertBoardWriteSeat(process.env, 'board dispatch');
        const parent = parentNumber(command.optsWithGlobals<BoardOptions>());
        const result = await runDispatch({
          repo_root: process.cwd(), parent, host, dry_run: options.dryRun === true,
          bundle: options.issues === undefined ? null : bundleIssues(options.issues), earlyStart: options.earlyStart,
          launch: (seat, labels, cwd, preflight) => seatLaunch(seat, labels, process.env, cwd, undefined, preflight),
        });
        process.stdout.write(dispatchText(result.plan, result.started.map(entry => entry.issue)));
        if (options.dryRun !== true) recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), dispatchEvents(result), process.env);
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof DispatchError || error instanceof SeatProviderUnavailableError)) throw error;
        recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), [friction('board_dispatch', { error_code: boardErrorCode(error) })], process.env);
        process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof SeatProviderUnavailableError ? error.code : error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('review'), 'local')
    .description('Start the review seat of each ready, green pull request with no start marker for its head (takes --parent): marker comment and review tab in the writer worktree')
    .option('--pr <number>', 'Review this pull request only')
    .option('--gatekeeper-light', 'Use gatekeeper-light for the gatekeeper review row')
    .option('--dry-run', 'Print the decision for each pull request and start nothing')
    .action(async (options: { pr?: string; gatekeeperLight?: boolean; dryRun?: boolean }, command: Command) => {
      try {
        if (options.pr !== undefined && !/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        const parent = parentRef(command.optsWithGlobals<BoardOptions>());
        const result = await runReview({
          repo_root: process.cwd(), parent: parent.number, ...(parent.repository === null ? {} : { parent_repository: parent.repository }),
          host, dry_run: options.dryRun === true,
          ...(options.pr === undefined ? {} : { pr: Number(options.pr) }), gatekeeper_light: options.gatekeeperLight === true,
          launch: (seat, labels, cwd, route, probes) => seatLaunch(seat, labels, process.env, cwd, route, { probes }),
        });
        process.stdout.write(reviewText(result));
        if (options.dryRun !== true) recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), reviewEvents(result), process.env);
      } catch (error) {
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof SeatProviderUnavailableError || error instanceof AutopilotError || error instanceof HerdrSpaceMissingError)) throw error;
        recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), [friction('board_review', { error_code: boardErrorCode(error) })], process.env);
        process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof SeatProviderUnavailableError || error instanceof HerdrSpaceMissingError ? error.code : error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('merge'), 'both')
    .description('Merge one eligible pull request of the parent (or every eligible pull request in plan merge order with --all) with publication merge (takes --parent): PASS record for the head, Required / CI, readiness, plan order and no hold. Start it from the orchestrator seat; exit codes follow publication merge, 4 when none is eligible')
    .option('--pr <number>', 'The pull request to merge; default: the first eligible one in plan merge order')
    .option('--all', 'Merge every eligible pull request in plan merge order after one board read; stop at the first executor refusal')
    .option('--dry-run', 'Print the decision for each pull request and merge nothing')
    .action(async (options: { pr?: string; all?: boolean; dryRun?: boolean }, command: Command) => {
      try {
        assertBoardWriteSeat(process.env, 'board merge');
        if (options.pr !== undefined && !/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        const all = options.all === true;
        if (all && options.pr !== undefined) throw new BoardCollectError('--all cannot be combined with --pr');
        const pr = options.pr === undefined ? null : Number(options.pr);
        const parent = parentNumber(command.optsWithGlobals<BoardOptions>());
        const result = runBoardMerge({ repo_root: process.cwd(), parent, host, pr, all, dry_run: options.dryRun === true });
        process.stdout.write(mergeText(result, pr, options.dryRun === true, all));
        if (result.exit_code === 5 && notify !== undefined && result.target !== null) {
          const message = result.merge !== null && 'message' in result.merge ? result.merge.message : 'merge outcome unknown';
          try {
            await notify(process.env, buildMergeOutcomeUnknownNotifyEvent({
              repository: result.repository ?? 'unknown',
              pr: result.target,
              parent,
              message,
            }));
          } catch {
            // Immediate notify is best-effort and never alters exit code 5 or stdout.
          }
        }
        process.exitCode = result.exit_code;
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AutopilotError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('seats'), 'local')
    .description('List every live seat of this repository, with or without a parent label (takes --json)')
    .action((_options: BoardOptions, command: Command) => {
      try {
        if (command.optsWithGlobals<BoardOptions>().json !== true) throw new BoardCollectError('board seats prints JSON only; pass --json');
        process.stdout.write(`${JSON.stringify(collectBoardSeats({ repo_root: process.cwd(), host }))}\n`);
      } catch (error) {
        if (!(error instanceof BoardSeatsError || error instanceof BoardCollectError)) throw error;
        const code = error instanceof BoardSeatsError ? { code: error.code } : {};
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, ...code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('retro'), 'both')
    .description('Read-only retro of one parent (--parent) or of a window (--since 48h|14d): merged pull requests, their Actions runs and the lifecycle index; prints JSON')
    .option('--since <duration>', 'The window that ends now, in hours or days, such as 48h or 14d')
    .action((_options: { since?: string }, command: Command) => guarded((options: BoardOptions & { since?: string }) => {
      if (options.json !== true) throw new BoardCollectError('board retro prints JSON only; pass --json');
      process.stdout.write(`${JSON.stringify(collectRetro(options, process.env))}\n`);
    })(command.optsWithGlobals()));
  declareCommandEnvironment(board.command('closeout'), 'local')
    .description('After a merge, in the primary checkout: close each seat terminal of the pull request whose checkout is clean and pushed, then remove its merged worktree; prints JSON, exit 1 when anything is kept')
    .requiredOption('--pr <number>', 'The merged pull request')
    .action(async (options: { pr: string }) => {
      try {
        assertBoardWriteSeat(process.env, 'board closeout');
        if (!/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        const repo_root = process.cwd();
        const result = await runBoardCloseout({ repo_root, pr: Number(options.pr), host, caller_terminal: process.env.HC_TERMINAL_ID ?? null,
          processes: worktreeProcesses,
          summarizeHooks: worktree => summarizeWorktreeHooks(worktree, { path: HOOK_EVENT_TELEMETRY_PATH, protocol: HOOK_EVENT_TELEMETRY_PROTOCOL, routes: ROUTES }) });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        if (result.capacity !== undefined) process.stderr.write(formatBoardWorkerCapacity(result.capacity));
        recordLifecycleEvents(() => readRepositoryId({ repo_root }), closeoutEvents(result), process.env);
        if (result.panes.some(pane => pane.outcome === 'kept') || result.worktree.outcome !== 'removed') process.exitCode = 1;
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardCollectError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('reap'), 'local')
    .description('Plan or close finished worker and review seats of this repository whose managed worktree root is gone or whose bound PR is merged (takes --apply and --json)')
    .option('--apply', 'Re-check each selected seat immediately before closing it; without --apply only print the plan')
    .action(async (_options: { apply?: boolean }, command: Command) => {
      const options = command.optsWithGlobals<BoardOptions & { readonly apply?: boolean }>();
      try {
        assertBoardWriteSeat(process.env, 'board reap');
        const result = await runBoardReap({
          repo_root: process.cwd(),
          host,
          apply: options.apply === true,
          caller_terminal: process.env.HC_TERMINAL_ID ?? null,
          env: process.env,
        });
        process.stdout.write(options.json === true ? `${JSON.stringify(result)}\n` : formatBoardReapText(result));
        if (result.close_failures.length > 0) process.exitCode = 1;
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardCollectError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  // The operator advisor seat routes (#1756) run these two commands in the registered root.
  const advisor = declareCommandEnvironment(board.command('advisor'), 'local')
    .description('The advisor seat of one parent issue: the one live terminal with the advisor seat label (takes --parent and --json)');
  // A failed send also reports the scope and the resolved terminal, so the operator audit names the seat.
  const advisorAction = (action: (scope: Parameters<typeof readAdvisorSeat>[0]) => unknown, reportsSend = false) => (_options: BoardOptions, command: Command) => {
    let scope: Parameters<typeof readAdvisorSeat>[0] | undefined;
    try {
      const options = command.optsWithGlobals<BoardOptions>();
      if (options.json !== true) throw new BoardCollectError('board advisor prints JSON only; pass --json');
      const parent = parentNumber(options);
      scope = { github_repository_id: readRepositoryId({ repo_root: process.cwd() }), parent, host };
      process.stdout.write(`${JSON.stringify(action(scope))}\n`);
    } catch (error) {
      if (!(error instanceof AdvisorSeatError || error instanceof BoardCollectError)) throw error;
      const code = error instanceof AdvisorSeatError ? { code: error.code } : {};
      const failure = reportsSend && scope !== undefined && error instanceof AdvisorSeatError ? { failure: advisorSeatSendFailure(scope, error) } : {};
      process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, ...code, ...failure, message: error.message })}\n`);
      process.exitCode = 1;
    }
  };
  advisor.command('send')
    .description('Send stdin as plain text to the advisor seat terminal with hc send')
    .action(advisorAction(scope => sendToAdvisorSeat(scope, readFileSync(0, 'utf8')), true));
  advisor.command('transcript')
    .description('Read the last lines of the advisor seat terminal with hc read; every line is redacted')
    .action(advisorAction(readAdvisorSeat));
  declareCommandEnvironment(board.command('post <kind>'), 'both')
    .description(`Write one protocol comment that the board parses (${BOARD_POST_KINDS.join(', ')}), checked with its parser before it is posted`)
    .requiredOption('--target <number>', 'The issue or pull request number that receives the comment')
    .option('--fields-file <path>', 'A JSON object of the fields for the comment')
    .option('--park <category>', 'Park one issue or pull request with a hold comment')
    .option('--reason <text>', 'The one-line decision needed on a parked item or release-set-go request')
    .option('--recommendation <text>', 'Optional one-line recommendation for an owner inbox item')
    .option('--default <action>', 'Default action if the owner does not reply within --after (only with hold --park owner_question)')
    .option('--deadline <iso>', 'Optional ISO-8601 deadline on an owner_question park or release-set-go request')
    .option('--after <duration>', 'Relative timeout duration such as 30m, 24h or 7d (paired with --default on hold --park owner_question, or on release-set-go)')
    .option('--dry-run', 'Print the checked comment and post nothing')
    .action(async (kind: string, _options: PostOptions, command: Command) => {
      const options = command.optsWithGlobals<PostOptions>();
      try {
        assertBoardPostSeat(kind, process.env);
        if (!/^[1-9][0-9]*$/u.test(options.target)) throw new BoardPostFieldsError('target', 'not an issue or pull request number');
        const hasShorthand = options.park !== undefined
          || options.reason !== undefined
          || options.recommendation !== undefined
          || options.default !== undefined
          || options.deadline !== undefined
          || options.after !== undefined;
        let fields: Readonly<Record<string, unknown>>;
        if (hasShorthand) {
          if (options.fieldsFile !== undefined) {
            throw new BoardPostFieldsError('fields-file', 'cannot combine --fields-file with shorthand field flags');
          }
          if (kind === 'hold') {
            if (options.park === undefined) {
              if (options.default !== undefined || options.after !== undefined) {
                throw new BoardPostFieldsError(options.default !== undefined ? 'default_action' : 'after', 'allowed only with park=owner_question');
              }
              if (options.deadline !== undefined) {
                throw new BoardPostFieldsError('deadline', 'allowed only with park=owner_question');
              }
              throw new BoardPostFieldsError('park', 'use hold --park <category> --reason <text> with one --target');
            }
            fields = {
              park: options.park,
              reason: options.reason,
              ...(options.recommendation === undefined ? {} : { recommendation: options.recommendation }),
              ...(options.default === undefined ? {} : { default_action: options.default }),
              ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
              ...(options.after === undefined ? {} : { after: options.after }),
            };
          } else if (kind === 'release-set-go') {
            if (options.park !== undefined) {
              throw new BoardPostFieldsError('park', 'not a field of release-set-go');
            }
            if (options.default !== undefined) {
              throw new BoardPostFieldsError('default', 'not a field of release-set-go');
            }
            fields = {
              reason: options.reason,
              ...(options.recommendation === undefined ? {} : { recommendation: options.recommendation }),
              ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
              ...(options.after === undefined ? {} : { after: options.after }),
            };
          } else {
            throw new BoardPostFieldsError('park', 'use hold --park <category> --reason <text> or release-set-go --reason <text> with one --target');
          }
        } else {
          if (options.fieldsFile === undefined) throw new BoardPostFieldsError('fields-file', 'required');
          fields = readFieldsFile(options.fieldsFile);
        }
        const target = Number(options.target);
        const repoRoot = process.cwd();
        const basePorts = postPorts(repoRoot);
        const decodedAdvisorPlan = kind === 'advisor-plan' ? decodePostFields(kind, fields) : null;
        const ports: BoardPostPorts = decodedAdvisorPlan !== null && decodedAdvisorPlan.kind === 'advisor-plan'
          && basePorts.advisor_plan_context === undefined
          && postPorts === gitHubPostPorts
          ? await advisorPlanContext({
            repo_root: repoRoot,
            target,
            host,
            advisor_plan_fields: decodedAdvisorPlan.fields,
          }).then(context => ({
            ...basePorts,
            advisor_plan_context: () => context,
          }))
          : basePorts;
        const result = runBoardPost({ target, kind, fields, dry_run: options.dryRun === true }, ports);
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({
            ok: true,
            kind: result.kind,
            url: result.url,
            ...(result.unavailable_scopes === undefined ? {} : { unavailable_scopes: result.unavailable_scopes }),
          })}\n`);
        } else {
          process.stdout.write(result.url === null ? `${result.body}\n` : `${result.url}\n`);
        }
      } catch (error) {
        if (error instanceof BoardWriteSeatError) {
          writeBoardWriteSeatRefusal(error);
          return;
        }
        if (!(error instanceof BoardPostFieldsError || error instanceof BoardPostRoundtripError || error instanceof BoardPostSupersedesError
          || error instanceof BoardCollectError || error instanceof BoardParentsError || error instanceof BoardSourceError
          || error instanceof AutopilotError || error instanceof DispatchError)) throw error;
        // Refused fields and a plan without supersedes are refused input (exit 2); a parser that refuses the rendered text, or a failed
        // GitHub read or write, is a failure (exit 1). Neither case posted a comment.
        const code = error instanceof BoardCollectError || error instanceof BoardParentsError || error instanceof BoardSourceError || error instanceof DispatchError
          ? null
          : error.code;
        process.stderr.write(`${JSON.stringify({ ok: false, error: code ?? error.name, message: code === null ? error.message : `${code}: ${error.message}` })}\n`);
        process.exitCode = error instanceof BoardPostFieldsError || error instanceof BoardPostSupersedesError ? 2 : 1;
      }
    });
  declareCommandEnvironment(board.command('migrate-dependencies'), 'both')
    .description('One-shot operator migration: plan the blocked-by links for the Depends on / 依赖 lines of the open sub-issues of one parent and the tier labels, with no write; --apply applies the plan (takes --parent and --json)')
    .option('--apply', 'Apply the plan: create the planned labels and blocked-by links (requires --plan)')
    .option('--plan <digest>', 'The plan digest that the checked run without --apply printed')
    .action((_options: MigrateDependenciesOptions, command: Command) => {
      const options = command.optsWithGlobals<MigrateDependenciesOptions>();
      try {
        const outcome = runDependencyMigration({ repo_root: process.cwd(), parent: parentNumber(options) }, { write: options.apply === true, plan: options.plan });
        if (options.json === true) process.stdout.write(`${JSON.stringify(outcome)}\n`);
        else process.stdout.write(outcome.kind === 'repo-harness.dependency-migration-plan' ? renderDependencyMigrationPlan(outcome) : migrationText(outcome));
      } catch (error) {
        if (!(error instanceof DependencyMigrationError || error instanceof BoardCollectError)) throw error;
        const done = error instanceof DependencyMigrationError ? { code: error.code, labels: error.labels, edges: error.edges } : {};
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, ...done, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  return board;
}

/** Build the attention watcher's review runner, reusing the window's locked board read (#3893). */
export function reviewRunner(
  options: Pick<AttentionOptions, 'deliver'>,
  parent: number,
  host: BoardHostPortsV1,
  overrides?: Partial<Pick<ReviewInput, 'repo_root' | 'launch' | 'gh_bin' | 'timeout_ms' | 'gh_runner' | 'readiness' | 'archctx' | 'now' | 'env' | 'ports'>>,
): AttentionWindowReview {
  if (options.deliver !== true) throw new AttentionWatchError('--review needs --deliver');
  const repoRoot = overrides?.repo_root ?? process.cwd();
  const launch: ReviewLaunch = overrides?.launch ?? ((seat, labels, cwd, route, probes) => seatLaunch(seat, labels, overrides?.env ?? process.env, cwd, route, { probes }));
  return (observe, lockedBoard) => runReview({
    ...overrides,
    repo_root: repoRoot,
    parent,
    host,
    dry_run: false,
    observe,
    locked_board: lockedBoard,
    launch,
  });
}

/** The resident loop. A provider 5xx or a gh call with no exit status skips one window; other board read or hc failures end it with exit 1. */
async function watchAttention(
  options: AttentionOptions,
  host: BoardReapHostPortsV1,
  attentionHost: AttentionHostPortsV1,
  notify?: OwnerDigestNotify,
): Promise<void> {
  try {
    const parent = parentNumber(options);
    const repositoryId = serviceTerminalRepository(parent, attentionHost);
    const repoRoot = process.cwd();
    await withOsc7577WatchLifecycle({ cwd: repoRoot }, async (signal) => {
      const review = options.review === true ? reviewRunner(options, parent, host, { repo_root: repoRoot }) : undefined;
      const reviewCollect = review === undefined ? undefined : attentionReviewCollector(repositoryId, host, {
        read: (seat, prNumber) => readSeatReceipt({ repoRoot, seat, prNumber }, agyReviewSource, repositoryId),
        publish: (seat, prNumber, read) => publishSeatReceipt({ repoRoot, seat, prNumber }, read),
        errorCode: error => error instanceof ReviewPublishError ? error.code : null,
      });
      const { readSeats, readQuota } = liveAttentionQuotaPorts(process.env);
      // The watcher keeps one keyed source store for its process lifetime; each window reads the board once (under the review lock when --review is on) and passes that read to review.
      const sources = createKeyedSources();
      const runOwnerQuestionDefaults = options.deliver === true
        ? createOwnerQuestionDefaultRunner(gitHubOwnerQuestionDefaultPorts(repoRoot))
        : undefined;
      const runEngine = options.deliver === true
        ? createAttentionEngineRunner({
          isAutopilotActive: () => {
            const state = readAutopilotStateIfGitRepo(repoRoot)?.state;
            return state !== undefined && isAutopilotEnabled(state);
          },
          sendToWorker: (terminal, text) => attentionHost.send(terminal, text),
          markPrReady: (pr, repository) => {
            runGhText({ repo_root: repoRoot }, ['pr', 'ready', String(pr), '--repo', repository]);
          },
          mergePr: (board, pr) => runBoardMerge({
            repo_root: repoRoot,
            parent,
            host,
            pr,
            dry_run: false,
            board,
            repository_id: repositoryId,
          }),
          postIntegrationStatus: (pr, repository, body) =>
            runGhText({ repo_root: repoRoot }, ['issue', 'comment', String(pr), '--repo', repository, '--body-file', '-'], body),
          closeoutPr: async (pr) => {
            const result = await runBoardCloseout({
              repo_root: repoRoot,
              pr,
              host,
              caller_terminal: process.env.HC_TERMINAL_ID ?? null,
              processes: worktreeProcesses,
              summarizeHooks: worktree => summarizeWorktreeHooks(worktree, {
                path: HOOK_EVENT_TELEMETRY_PATH,
                protocol: HOOK_EVENT_TELEMETRY_PROTOCOL,
                routes: ROUTES,
              }),
              fail_closed_on_ignored: true,
            });
            recordLifecycleEvents(() => repositoryId, closeoutEvents(result), process.env);
            return result;
          },
          reapSeats: () => runBoardReap({
            repo_root: repoRoot,
            repository_id: String(repositoryId),
            host,
            apply: true,
            caller_terminal: process.env.HC_TERMINAL_ID ?? null,
            env: process.env,
          }),
          ...(notify === undefined ? {} : {
            notifyUnknownMerge: async ({ repository, pr, parent: parentNum, message }) => {
              await notify(process.env, buildMergeOutcomeUnknownNotifyEvent({
                repository,
                pr,
                parent: parentNum,
                message,
              }));
            },
          }),
        })
        : undefined;
      const input = {
        parent, repository_id: repositoryId, deliver: options.deliver === true, review, log_path: attentionLogPath(repositoryId, parent),
        review_collect: reviewCollect,
        run_owner_question_defaults: runOwnerQuestionDefaults,
        run_engine: runEngine,
        observe_quota: attentionQuotaWatcher({ readQuota, readSeats }),
        collect: () => collectBoardThroughAsync({ repo_root: repoRoot, parent, host, env: process.env }, sources), host: attentionHost,
        notify,
        env: process.env,
      };
      // The sent slots live in this process only: a new watcher sends each open finding once.
      let sent: AttentionSentV1 = new Map();
      // A22 compares each board read with the one before; a window whose read failed keeps the older board.
      let previous: BoardV1 | null = null;
      while (!signal.aborted) {
        let read: BoardV1 | null = null;
        sent = await runAttentionWindow({ ...input, collect: async () => (read = await input.collect()), previous, sent, signal });
        previous = read ?? previous;
      }
    });
  } catch (error) {
    if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AttentionWatchError)) throw error;
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
    process.exitCode = 1;
  }
}

/** Build the resident advisor-timer owner digest runner with configured `--times`, env `REPO_HARNESS_OWNER_DIGEST_TIMES`, or default `09:00,18:00`. */
export function buildAdvisorTimerOwnerDigestRunner(input: Omit<ScheduledOwnerDigestRunnerInput, 'times'> & {
  readonly times?: string | readonly string[];
}): (at: Date) => Promise<OwnerDigestResultV1 | null> {
  const effectiveEnv = input.env ?? process.env;
  const resolvedTimes = resolveConfiguredOwnerDigestTimes(input.times, effectiveEnv);
  return createScheduledOwnerDigestRunner({
    ...input,
    env: effectiveEnv,
    times: resolvedTimes,
  });
}

/** Build the resident advisor-timer hourly capacity snapshot runner (#3976). */
export function buildAdvisorTimerCapacitySnapshotRunner(
  input: ScheduledCapacitySnapshotRunnerOptions = {},
): (at: Date) => Promise<ScheduledCapacitySnapshotOutcome> {
  return createScheduledCapacitySnapshotRunner({
    ...input,
    env: input.env ?? process.env,
  });
}

/** Non-fatal resident wrapper for the hourly capacity snapshot tick inside `watchAdvisorTimer` (#3976). */
export async function runAdvisorTimerCapacitySnapshotSafely(
  runner: (at: Date) => Promise<ScheduledCapacitySnapshotOutcome>,
  at: Date,
  writeStderr: (text: string) => void = text => { process.stderr.write(text); },
): Promise<ScheduledCapacitySnapshotOutcome | null> {
  try {
    return await runner(at);
  } catch (error) {
    writeStderr(`${JSON.stringify({
      ok: false,
      warning: 'capacity_snapshot_failed',
      ...(error instanceof CapacityError ? { code: error.code } : {}),
      message: error instanceof Error ? error.message : String(error),
    })}\n`);
    return null;
  }
}

/**
 * Build observed ready/blocked/capacity context for `rh board post advisor-plan` (#3833)
 * from the repository's live parents, sub-issues, standalone open issues, seats, quota, and terminals.
 */
export async function buildAdvisorPlanPostContext(input: {
  readonly repo_root: string;
  readonly target: number;
  readonly host: BoardHostPortsV1;
  readonly advisor_plan_fields?: AdvisorPlanCommentFieldsV1;
  readonly read_triage_manifest?: (manifestPath: string) => unknown;
  readonly read_parents?: () => BoardParentsReadWithRepositoryV1;
  readonly read_parent_board?: (args: {
    readonly repo_root: string;
    readonly repository: string;
    readonly parent: number;
  }) => { readonly parent: BoardParentReadV1 };
  readonly read_issue_comments?: (repository: string, issue: number) => BoardCommentPageV1;
  readonly read_seats?: () => { readonly seats: SeatsConfigV1; readonly overrides: SeatOverridesV1 };
  readonly read_quota?: () => Promise<QuotaReport>;
  readonly read_state?: () => AutopilotStateV1 | null;
  readonly scan_standalone_intake?: (args: {
    readonly repo_root: string;
    readonly repository: string;
    readonly open_issues: readonly BoardOpenIssueSummaryV1[];
    readonly terminals: readonly BoardSeatTerminalReadV1[];
  }) => StandaloneIntakeScanResultV1;
}): Promise<AdvisorPlanPostContextV1> {
  const parentsWithRepo = input.read_parents?.() ?? collectBoardParentsWithRepository({ repo_root: input.repo_root, host: input.host });
  const seatsConfiguration = input.read_seats === undefined ? readSeatsConfiguration(process.env) : undefined;
  const { seats, overrides } = seatsConfiguration ?? input.read_seats!();
  const quotaAuthority = await readAutopilotQuotaAuthority(
    input.read_quota ?? (() => readQuotaReport(process.env, seats.routing.exhausted_at_or_above_used, seatsConfiguration === undefined ? {} : { seatsConfiguration })),
  );
  const state = input.read_state?.() ?? readAutopilotStateIfGitRepo(input.repo_root)?.state ?? null;
  const terminalsRead = input.host.seatTerminals(String(parentsWithRepo.repository_id));
  const capacityObserved = terminalsRead.status === 'observed';
  const terminals = capacityObserved ? terminalsRead.terminals : [];
  const busy = capacityObserved ? busyRepositoryWorkerCount(terminals) : 0;
  const target = state?.target_parallel_workers ?? DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS;
  const openIssuesRaw = parentsWithRepo.open_issues;
  const openIssueNumbers = openIssuesRaw?.map(issue => issue.number);
  const openIssueList = openIssuesRaw ?? [];
  const parentNumbers = new Set(parentsWithRepo.parents.parents.map(parent => parent.number));

  const unavailableScopes: string[] = [];
  if (!capacityObserved) unavailableScopes.push('terminals');
  if (quotaAuthority.status !== 'observed') unavailableScopes.push('quota');

  const readParentBoard = input.read_parent_board ?? (args => readParent(args));
  const readThread = input.read_issue_comments ?? ((repository, issue) => readIssueComments({ repo_root: input.repo_root }, repository, issue));
  const parentBoards: BoardParentReadV1[] = [];
  const failedParentNumbers = new Set<number>();
  const parentSubIssueNumbers = new Set<number>();
  const approvedUnitsByParent = new Map<number, (readonly number[])[]>();
  for (const parent of parentsWithRepo.parents.parents) {
    if (parent.sub_issues.completed >= parent.sub_issues.total) continue;
    try {
      const boardParent = readParentBoard({
        repo_root: input.repo_root,
        repository: parentsWithRepo.parents.repository,
        parent: parent.number,
      }).parent;
      parentBoards.push(boardParent);
      const openSubIssues = new Set<number>();
      for (const sub of boardParent.sub_issues) {
        parentSubIssueNumbers.add(sub.number);
        if (sub.state === 'open') openSubIssues.add(sub.number);
      }
      const planComment = newestProtocolComment(boardParent.parent.comments, PLAN_COMMENT_HEADER);
      if (planComment !== null) {
        try {
          const plan = decodePlanBlock(planComment.body);
          const currentUnits: (readonly number[])[] = [];
          for (const unit of planOrderUnits(plan)) {
            if (unit.some(member => openSubIssues.has(member))) {
              currentUnits.push(Object.freeze([...unit]));
            }
          }
          approvedUnitsByParent.set(boardParent.parent.number, currentUnits);
        } catch (error) {
          if (!(error instanceof PlanBlockError)) throw error;
        }
      }
    } catch (error) {
      if (error instanceof BoardSourceError || error instanceof BoardCollectError) {
        failedParentNumbers.add(parent.number);
        unavailableScopes.push(`parent #${parent.number}`);
        continue;
      }
      throw error;
    }
  }
  const unavailableParentSubIssueNumbers = openIssueList
    .filter(issue => typeof issue.parent_number === 'number' && failedParentNumbers.has(issue.parent_number))
    .map(issue => issue.number)
    .sort((left, right) => left - right);

  const safeRealpath = (filePath: string): string => {
    try {
      return realpathSync(filePath);
    } catch {
      return filePath;
    }
  };
  const proposedParentSubIssueNumbers = new Set<number>();
  if (input.advisor_plan_fields !== undefined) {
    const tempRoots = [safeRealpath(tmpdir()), tmpdir(), '/tmp', '/private/tmp'];
    const manifestPaths = extractTriageManifestPaths(input.advisor_plan_fields, tempRoots);
    const resolvedRoots = [...new Set(tempRoots.map(root => safeRealpath(root)))];
    const readManifest = input.read_triage_manifest ?? ((manifestPath: string) => {
      let realManifestPath: string | null = null;
      try {
        realManifestPath = realpathSync(manifestPath);
      } catch {
        // Missing/unreadable manifest still fails closed in readTriageManifestFile.
      }
      if (realManifestPath !== null
        && extractTriageManifestPaths({ summary: realManifestPath, bundle_audit: '' }, resolvedRoots).length !== 1) {
        throw new BoardPostFieldsError('block', `triage manifest ${manifestPath} resolves outside allowed temp roots`);
      }
      return readTriageManifestFile(manifestPath);
    });
    const seenManifestParents = new Set<number>();
    for (const manifestPath of manifestPaths) {
      let manifest: TriageManifestV1;
      try {
        manifest = decodeTriageManifest(readManifest(manifestPath));
      } catch (error) {
        if (error instanceof BoardPostFieldsError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new BoardPostFieldsError('block', `triage manifest ${manifestPath} is invalid or unreadable: ${detail}`);
      }
      if (manifest.repository !== parentsWithRepo.parents.repository) {
        throw new BoardPostFieldsError(
          'block',
          `triage manifest ${manifestPath} targets repository ${manifest.repository}, expected ${parentsWithRepo.parents.repository}`,
        );
      }
      if (seenManifestParents.has(manifest.parent)) {
        throw new BoardPostFieldsError(
          'block',
          `multiple referenced triage manifests target parent #${manifest.parent}`,
        );
      }
      seenManifestParents.add(manifest.parent);
      parentNumbers.add(manifest.parent);
      const manifestUnits = manifest.merge_order.map(entry =>
        Object.freeze(typeof entry === 'number' ? [entry] : [...entry]));
      approvedUnitsByParent.set(manifest.parent, manifestUnits);
      for (const num of [
        ...manifest.issues.map(issue => issue.number),
        ...manifestUnits.flat(),
        ...(manifest.duplicates ?? []).map(dup => dup.number),
      ]) {
        if (!parentSubIssueNumbers.has(num)) proposedParentSubIssueNumbers.add(num);
      }
    }
  }
  const parentIssueNumbers = [...parentNumbers].sort((left, right) => left - right);
  const openIssues = openIssueList
    .filter(issue => issue.sub_issues.total === 0 && !parentNumbers.has(issue.number))
    .map(issue => issue.number);
  const approvedUnits = [...approvedUnitsByParent.values()].flat();

  let evaluatedStandalone: readonly StandaloneEvaluatedCandidateV1[] | undefined;
  let standaloneIntakeCandidates: readonly {
    readonly number: number;
    readonly open_local_blockers: readonly number[];
    readonly has_external_open_blocker: boolean;
  }[] | undefined;
  let unavailableStandaloneIssueNumbers: readonly number[] = [];
  if (capacityObserved) {
    const scanStandaloneIntake = input.scan_standalone_intake ?? (args => scanStandaloneIntakeCandidates(args));
    try {
      const scanResult = scanStandaloneIntake({
        repo_root: input.repo_root,
        repository: parentsWithRepo.parents.repository,
        open_issues: openIssueList,
        terminals,
      });
      evaluatedStandalone = scanResult.candidates;
      standaloneIntakeCandidates = evaluatedStandalone.map(({ number, open_local_blockers, has_external_open_blocker }) => Object.freeze({
        number,
        open_local_blockers: Object.freeze([...open_local_blockers]),
        has_external_open_blocker,
      }));
      unavailableStandaloneIssueNumbers = [...new Set(scanResult.unavailable_issue_numbers)].sort((left, right) => left - right);
      for (const num of unavailableStandaloneIssueNumbers) {
        unavailableScopes.push(`standalone #${num}`);
      }
    } catch (error) {
      if (!(error instanceof BoardSourceError || error instanceof BoardCollectError)) throw error;
      unavailableScopes.push('standalone');
    }
  }

  let dispatchableIssues: readonly number[] | undefined;
  if (capacityObserved && quotaAuthority.status === 'observed') {
    const accountQuotas = seatAccountQuotas(quotaAuthority.report.accounts, seats.routing);
    const dispatchable = new Set<number>();
    for (const boardParent of parentBoards) {
      try {
        const plan = planDispatch({
          parent: boardParent,
          terminals: terminals.map(({ state: termState, status, labels }) => ({ state: termState, status, labels })),
          seats,
          quota: accountQuotas,
          readIssueThread: readThread,
        });
        for (const unit of plan.units) {
          for (const issueNumber of unit) dispatchable.add(issueNumber);
        }
      } catch (error) {
        if (error instanceof DispatchError) continue;
        if (error instanceof BoardSourceError || error instanceof BoardCollectError) {
          unavailableScopes.push(`parent #${boardParent.parent.number}`);
          continue;
        }
        throw error;
      }
    }
    if (evaluatedStandalone !== undefined) {
      for (const issueNumber of filterReadyStandaloneCandidates(evaluatedStandalone, seats, accountQuotas, overrides)) {
        dispatchable.add(issueNumber);
      }
    }
    dispatchableIssues = [...dispatchable].sort((left, right) => left - right);
  }

  const proposedParentSubIssues = [...proposedParentSubIssueNumbers]
    .filter(num => !parentSubIssueNumbers.has(num))
    .sort((left, right) => left - right);

  return {
    open_issues: openIssues,
    ...(openIssueNumbers === undefined ? {} : { open_issue_numbers: openIssueNumbers }),
    parent_issue_numbers: parentIssueNumbers,
    parent_sub_issue_numbers: [...parentSubIssueNumbers].sort((left, right) => left - right),
    ...(proposedParentSubIssues.length === 0 ? {} : { proposed_parent_sub_issue_numbers: proposedParentSubIssues }),
    ...(unavailableParentSubIssueNumbers.length === 0 ? {} : { unavailable_parent_sub_issue_numbers: unavailableParentSubIssueNumbers }),
    approved_units: approvedUnits,
    ...(standaloneIntakeCandidates === undefined ? {} : { standalone_intake_candidates: standaloneIntakeCandidates }),
    ...(unavailableStandaloneIssueNumbers.length === 0 ? {} : { unavailable_standalone_issue_numbers: unavailableStandaloneIssueNumbers }),
    ...(dispatchableIssues === undefined ? {} : { dispatchable_issues: dispatchableIssues }),
    ...(unavailableScopes.length === 0 ? {} : { unavailable_scopes: [...new Set(unavailableScopes)] }),
    capacity_observed: capacityObserved,
    busy,
    target,
  };
}

function liveAttentionQuotaPorts(env: NodeJS.ProcessEnv = process.env): AttentionQuotaPorts {
  let lastRead: SeatsConfiguration | null = null;
  const readSeats = () => {
    lastRead = readSeatsConfiguration(env);
    return lastRead;
  };
  const readQuota = (seats?: AttentionSeatConfiguration) => {
    const seatsConfiguration = seats !== undefined && seats === lastRead ? lastRead : readSeats();
    return readQuotaReport(env, seatsConfiguration.seats.routing.exhausted_at_or_above_used, { seatsConfiguration });
  };
  return { readSeats, readQuota };
}

/** Wire one resident `advisor-timer --watch` configuration, including the pushed issue-event spool subscriber (#3833). */
export function createAdvisorTimerWatchConfig(input: {
  readonly repository_id: number;
  readonly repo_root: string;
  readonly host: BoardHostPortsV1;
  readonly advisor_timer_host: AdvisorTimerHostPortsV1;
  readonly repository?: string;
  readonly gh_bin?: string;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}): {
  readonly repository_id: number;
  readonly repository?: string;
  readonly log_path: string;
  readonly tick: ReturnType<typeof advisorTimerTicker>;
  readonly subscribe_issue_events: AdvisorTimerIssueEventSubscriber;
} {
  const { readSeats, readQuota } = liveAttentionQuotaPorts(process.env);
  let cachedAutopilotPath: string | null = null;
  const tick = advisorTimerTicker({
    repository_id: input.repository_id,
    repo_root: input.repo_root,
    host: input.advisor_timer_host,
    ports: {
      readState: () => readAutopilotStateAtPath(cachedAutopilotPath ??= autopilotStatePath(input.repo_root)),
      recordTick: now => recordAutopilotAdvisorTick({ repo_root: input.repo_root, now }),
      readParents: () => collectBoardParentsWithRepository({ repo_root: input.repo_root, host: input.host }),
      readQuota,
      readSeats,
      seatTerminals: repoId => input.host.seatTerminals(repoId),
      isAdvisorInReset: isAdvisorSeatInReset,
    },
  });
  const repository = input.repository ?? readDefaultGitHubRepository({
    repo_root: input.repo_root,
    ...(input.gh_bin === undefined ? {} : { gh_bin: input.gh_bin }),
    ...(input.gh_runner === undefined ? {} : { gh_runner: input.gh_runner }),
  }) ?? undefined;
  return {
    repository_id: input.repository_id,
    ...(repository === undefined ? {} : { repository }),
    log_path: advisorTimerLogPath(input.repository_id),
    tick,
    subscribe_issue_events: createAdvisorTimerEventSpoolSubscriber({
      repo_root: input.repo_root,
      ...(repository === undefined ? {} : { repository }),
    }),
  };
}

/** Resident per-repository advisor dispatch-plan timer loop (#3762). Handles transient board, quota and state errors and continues. */
async function watchAdvisorTimer(
  host: BoardHostPortsV1,
  advisorTimerHost: AdvisorTimerHostPortsV1,
  notify?: OwnerDigestNotify,
  digestTimes?: string,
): Promise<void> {
  try {
    const repositoryId = advisorTimerTerminalRepository(advisorTimerHost);
    const repoRoot = process.cwd();
    await withOsc7577WatchLifecycle({ cwd: repoRoot }, async (signal) => {
      const config = createAdvisorTimerWatchConfig({
        repository_id: repositoryId,
        repo_root: repoRoot,
        host,
        advisor_timer_host: advisorTimerHost,
      });
      const runOwnerDigest = buildAdvisorTimerOwnerDigestRunner({
        repo_root: repoRoot,
        host,
        env: process.env,
        notify,
        is_notify_configured: isOwnerNotifyConfigured,
        times: digestTimes,
      });
      const runCapacitySnapshot = buildAdvisorTimerCapacitySnapshotRunner({
        env: process.env,
      });
      while (!signal.aborted) {
        await runAdvisorTimerCycle({
          repository_id: config.repository_id,
          ...(config.repository === undefined ? {} : { repository: config.repository }),
          tick: config.tick,
          log_path: config.log_path,
          run_owner_digest: runOwnerDigest,
          subscribeIssueEvents: config.subscribe_issue_events,
          signal,
        });
        if (signal.aborted) break;
        await runAdvisorTimerCapacitySnapshotSafely(runCapacitySnapshot, new Date());
      }
    });
  } catch (error) {
    if (error instanceof OwnerInboxError) {
      process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
      process.exitCode = error.code === 'owner_inbox_invalid_option' ? 2 : 1;
      return;
    }
    if (!(error instanceof AdvisorTimerError || error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AutopilotError)) throw error;
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
    process.exitCode = 1;
  }
}
