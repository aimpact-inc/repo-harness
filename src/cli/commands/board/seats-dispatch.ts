import type { Command } from 'commander';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { readFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { AdvisorSeatError, advisorSeatSendFailure, readAdvisorSeat, sendToAdvisorSeat } from '../../../core/board/seats-dispatch/advisor-seat';
import { DEFAULT_AUTOPILOT_TARGET_PARALLEL_WORKERS, type AutopilotStateV1 } from '../../../core/board/autopilot';
import { readAutopilotStateIfGitRepo } from '../../../effects/board/seats-dispatch/autopilot-store';
import { scanStandaloneIntakeCandidates } from '../../../effects/board/seats-dispatch/standalone-intake';
import { extractTriageManifestPaths } from '../../../core/board/seats-dispatch/autopilot-tick-delivery';
import {
  filterReadyStandaloneCandidates,
  type StandaloneEvaluatedCandidateV1,
  type StandaloneIntakeScanResultV1,
} from '../../../core/board/seats-dispatch/standalone-intake';
import { readAutopilotQuotaAuthority } from '../../../effects/board/attention-inbox/attention-autopilot';
import { readQuotaReport } from '../../../effects/board/quota';
import type { QuotaReport } from '../../../core/board/seats-dispatch/quota';
import { readSeatsConfiguration } from '../../../effects/board/seats-dispatch/seats-configuration';
import { seatAccountQuotas } from '../../../core/board/seats-dispatch/seat-routing';
import type { SeatOverridesV1 } from '../../../core/board/seats-dispatch/seat-overrides';
import type { SeatsConfigV1 } from '../../../core/board/seats-settings';
import { busyRepositoryWorkerCount } from '../../../core/board/seats-dispatch/desk';
import { HerdrSpaceMissingError } from '../../../effects/terminal/herdr-app';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardSeatTerminalReadV1 } from '../../../core/board/board-contract';
import {
  BoardSourceError,
  newestProtocolComment,
  type AdvisorPlanCommentFieldsV1,
  type BoardCommentPageV1,
  type BoardOpenIssueSummaryV1,
  type BoardParentReadV1,
} from '../../../core/board/source';
import { decodePlanBlock, PLAN_COMMENT_HEADER, PlanBlockError, planOrderUnits } from '../../../core/board/plan-block';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { readIssueComments, readRepositoryId } from '../../../effects/board/github-reads';
import { readParent } from '../../../effects/board/collect-parent';
import { collectBoardParentsWithRepository, type BoardParentsReadWithRepositoryV1 } from '../../../effects/board/board-snapshot/parents';
import { SEAT_ENV } from '../../../core/board/seats-dispatch/seat-reset';
import { SEAT_TOOLS_ENV } from '../../../core/board/seats-dispatch/seat-launch-runtimes';
import type { AdvisorPlanPostContextV1 } from '../../../effects/board/attention-inbox/post';
import { BoardPostFieldsError } from '../../../core/board/attention-inbox/post';
import { decodeTriageManifest, type TriageManifestV1 } from '../../../core/board/attention-inbox/triage-apply';
import { readTriageManifestFile } from '../../../effects/board/attention-inbox/triage-apply';
import { DispatchError, planDispatch, type DispatchPlanV1, type DispatchSkipReason } from '../../../core/board/seats-dispatch/dispatch';
import { runDispatch, type DispatchResultV1 } from '../../../effects/board/seats-dispatch/dispatch';
import { seatLaunch, SeatProviderUnavailableError } from '../seats';
import { recordLifecycleEvents, type LifecycleEvent } from '../../../effects/board/board-snapshot/lifecycle-index';
import { type BoardOptions, parentNumber, friction, seatEvent } from './board-snapshot';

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

export function writeBoardWriteSeatRefusal(error: BoardWriteSeatError): void {
  process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: `${error.code}: ${error.message}` })}\n`);
  process.exitCode = 1;
}

/** `--issues n[,m,...]`: one or more distinct issue numbers. */
function bundleIssues(value: string): readonly number[] {
  const entries = value.split(',');
  if (entries.length < 1 || entries.some(entry => !/^[1-9][0-9]*$/u.test(entry)) || new Set(entries).size !== entries.length) {
    throw new BoardCollectError('--issues takes one or more distinct issue numbers separated by commas, such as 12 or 12,13');
  }
  return entries.map(Number);
}

function dispatchText(plan: DispatchPlanV1, started: readonly number[]): string {
  return plan.decisions.map(decision => decision.action === 'skip'
    ? `#${decision.issue} skipped (${decision.reason}): ${decision.detail}`
    : `#${decision.issue} ${started.includes(decision.issue) ? 'started' : 'ready'} on ${decision.seat}: ${decision.route_line}`).join('\n') + '\n';
}

/** Skip reasons that show a routing, quota or plan problem; the other reasons are ordinary board state. */
const DISPATCH_FRICTION: ReadonlySet<DispatchSkipReason> = new Set(['kind_label_invalid', 'tier_invalid', 'tier_mixed', 'route_conflict', 'no_route', 'over_limit']);

/** The closed error code of a refused board command; the message is free text and never leaves the command. */
export function boardErrorCode(error: Error): string {
  if (error instanceof SeatProviderUnavailableError || error instanceof HerdrSpaceMissingError) return error.code;
  return error instanceof DispatchError ? 'dispatch_refused' : error instanceof BoardSourceError ? 'board_source_invalid' : 'board_collect_failed';
}

function dispatchEvents(result: DispatchResultV1): LifecycleEvent[] {
  return [...result.started.map(entry => seatEvent('launch', entry.seat, { issue: entry.issue })),
    ...result.plan.decisions.flatMap(decision => decision.action === 'skip' && DISPATCH_FRICTION.has(decision.reason)
      ? [friction('board_dispatch', { issue: decision.issue, error_code: decision.reason })] : [])];
}

export function registerDispatch(board: Command, host: BoardReapHostPortsV1): void {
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
}

export function registerAdvisorSeat(board: Command, host: BoardReapHostPortsV1): void {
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
}

/**
 * Build observed ready/blocked/capacity context for `rh board post advisor-plan`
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
