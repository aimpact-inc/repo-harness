import type { Command } from 'commander';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { AutopilotError } from '../../../core/board/autopilot';
import { HerdrSpaceMissingError } from '../../../effects/terminal/herdr-app';
import type { BoardReapHostPortsV1 } from '../../../core/board/board-contract';
import { BoardSourceError } from '../../../core/board/source';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { readRepositoryId } from '../../../effects/board/github-reads';
import { runReview, type ReviewResultV1 } from '../../../effects/board/acceptance-gate/review';
import { readScopeCosign } from '../../../effects/review/cosign-scope';
import { runBoardMerge, type BoardMergeResultV1 } from '../../../effects/board/acceptance-gate/merge';
import { buildMergeOutcomeUnknownNotifyEvent } from '../../../core/board/attention-inbox/owner-inbox';
import type { OwnerDigestNotify } from '../../../effects/board/attention-inbox/owner-inbox';
import { seatLaunch, SeatProviderUnavailableError } from '../seats';
import { runBoardCloseout, type BoardCloseoutInput } from '../../../effects/board/closeout';
import { worktreeProcesses } from '../../../effects/git/worktree-processes';
import { recordLifecycleEvents, summarizeWorktreeHooks, type LifecycleEvent } from '../../../effects/board/board-snapshot/lifecycle-index';
import { HOOK_EVENT_TELEMETRY_PATH, HOOK_EVENT_TELEMETRY_PROTOCOL } from '../../hook/event-telemetry';
import { ROUTES } from '../../hook/route-registry';
import type { ReviewSkipReason } from '../../../core/board/acceptance-gate/review-gate';
import { type BoardOptions, parentRef, parentNumber, friction, seatEvent } from './board-snapshot';
import { boardErrorCode } from './seats-dispatch';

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

const REVIEW_FRICTION: ReadonlySet<ReviewSkipReason> = new Set(['acceptance_unknown', 'evidence_unavailable', 'writer_family_unknown', 'review_family_unavailable', 'plan_unavailable', 'launch_circuit_broken']);

function reviewEvents(result: ReviewResultV1): LifecycleEvent[] {
  return [...result.started.map(entry => seatEvent('launch', entry.seat, { pr: entry.pr })),
    ...result.decisions.flatMap(decision => decision.action === 'skip' && REVIEW_FRICTION.has(decision.reason)
      ? [friction('board_review', { pr: decision.pr, error_code: decision.reason })] : []),
    ...result.refused.map(entry => friction('board_review', { pr: entry.pr, error_code: 'review_start_refused' }))];
}

export function registerReviewAndMerge(board: Command, host: BoardReapHostPortsV1, notify?: OwnerDigestNotify): void {
  declareCommandEnvironment(board.command('review'), 'local')
    .description('Start the review seat of each ready, green pull request with no start marker for its head (takes --parent): marker comment and review tab in the writer worktree')
    .option('--pr <number>', 'Review this pull request only')
    .option('--expected-head <sha>', 'Require this exact PR head (single --pr only)')
    .option('--gatekeeper-light', 'Use gatekeeper-light for the gatekeeper review row')
    .option('--dry-run', 'Print the decision for each pull request and start nothing')
    .action(async (options: { pr?: string; expectedHead?:string; gatekeeperLight?: boolean; dryRun?: boolean }, command: Command) => {
      try {
        if (options.pr !== undefined && !/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        if(options.expectedHead!==undefined&&(options.pr===undefined||!/^[0-9a-f]{40}$/u.test(options.expectedHead)))throw new BoardCollectError('--expected-head requires one --pr and a full head SHA');
        const parent = parentRef(command.optsWithGlobals<BoardOptions>());
        const result = await runReview({
          readScopeCosign,
          repo_root: process.cwd(), parent: parent.number, ...(parent.repository === null ? {} : { parent_repository: parent.repository }),
          host, dry_run: options.dryRun === true,
          ...(options.pr === undefined ? {} : { pr: Number(options.pr) }), ...(options.expectedHead===undefined?{}:{expected_head_sha:options.expectedHead}), gatekeeper_light: options.gatekeeperLight === true,
          launch: (seat, labels, cwd, route, probes) => seatLaunch(seat, labels, process.env, cwd, route, { probes }),
        });
        const display = reviewText(result);
        if (command.optsWithGlobals<BoardOptions>().json === true) {
          process.stdout.write(JSON.stringify({ kind: 'repo-harness.review-result', text: display, started: result.started.map(({ pr, seat, marker_url }) => ({ pr, seat, marker_url })), refused: result.refused }) + '\n');
        } else process.stdout.write(display);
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
    .option('--expected-head <sha>', 'Require this exact PR head (single --pr only)')
    .option('--all', 'Merge every eligible pull request in plan merge order after one board read; stop at the first executor refusal')
    .option('--dry-run', 'Print the decision for each pull request and merge nothing')
    .action(async (options: { pr?: string; expectedHead?:string; all?: boolean; dryRun?: boolean }, command: Command) => {
      try {
        if (options.pr !== undefined && !/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        const all = options.all === true;
        if(options.expectedHead!==undefined&&(all||options.pr===undefined||!/^[0-9a-f]{40}$/u.test(options.expectedHead)))throw new BoardCollectError('--expected-head requires one --pr and a full head SHA');
        if (all && options.pr !== undefined) throw new BoardCollectError('--all cannot be combined with --pr');
        const pr = options.pr === undefined ? null : Number(options.pr);
        const parent = parentNumber(command.optsWithGlobals<BoardOptions>());
        const result = await runBoardMerge({ repo_root: process.cwd(), parent, host, pr, all, ...(options.expectedHead===undefined?{}:{expected_head_sha:options.expectedHead}), dry_run: options.dryRun === true });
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
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AutopilotError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
}

export function closeoutPullRequest(input: Pick<BoardCloseoutInput, 'repo_root' | 'pr' | 'host' | 'fail_closed_on_ignored'>) {
  return runBoardCloseout({
    ...input,
    caller_terminal: process.env.HC_TERMINAL_ID ?? null,
    processes: worktreeProcesses,
    summarizeHooks: worktree => summarizeWorktreeHooks(worktree, {
      path: HOOK_EVENT_TELEMETRY_PATH,
      protocol: HOOK_EVENT_TELEMETRY_PROTOCOL,
      routes: ROUTES,
    }),
  });
}
