import type { Command } from 'commander';
import { declareCommandEnvironment } from '../../installer/command-environment';
import { HerdrSpaceMissingError } from '../../../effects/terminal/herdr-app';
import type { BoardReapHostPortsV1 } from '../../../core/board/board-contract';
import { BoardSourceError } from '../../../core/board/source';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { readRepositoryId } from '../../../effects/board/github-reads';
import { isWorkerSeat } from '../../../core/board/seats-settings';
import { DispatchError, SeatTiersMissingError, type DispatchSeatChoiceV1, type DispatchSkipReason } from '../../../core/board/seats-dispatch/dispatch';
import { runDispatch, type DispatchResultV1 } from '../../../effects/board/seats-dispatch/dispatch';
import { seatLaunch, SeatProviderUnavailableError } from '../seats';
import { recordLifecycleEvents, type LifecycleEvent } from '../../../effects/board/board-snapshot/lifecycle-index';
import { type BoardOptions, parentNumber, friction, seatEvent } from './board-snapshot';

/** `--issues n[,m,...]`: one or more distinct issue numbers. */
function bundleIssues(value: string): readonly number[] {
  const entries = value.split(',');
  if (entries.length < 1 || entries.some(entry => !/^[1-9][0-9]*$/u.test(entry)) || new Set(entries).size !== entries.length) {
    throw new BoardCollectError('--issues takes one or more distinct issue numbers separated by commas, such as 12 or 12,13');
  }
  return entries.map(Number);
}

/** `--seat` and `--reason`. The reason goes into the claim comment as one line. */
function seatChoice(seat: string, reason: string): DispatchSeatChoiceV1 {
  if (!isWorkerSeat(seat)) throw new DispatchError('--seat takes the id of a worker seat; rh quota lists them');
  const text = reason.trim();
  if (text === '' || text.length > 300 || /\p{Cc}/u.test(text)) throw new DispatchError('--reason takes one line of 1 to 300 characters');
  return { seat, reason: text };
}

function dispatchText({ plan, started }: DispatchResultV1): string {
  return plan.decisions.map(decision => {
    if (decision.action === 'skip') return `#${decision.issue} skipped (${decision.reason}): ${decision.detail}`;
    const running = started.find(entry => entry.issue === decision.issue);
    const choice = decision.choice === undefined ? '' : ` (named by --seat; the selection returned ${decision.choice.selected ?? 'no seat'})`;
    return `#${decision.issue} ${running === undefined ? 'ready' : 'started'} on ${running?.seat ?? decision.seat}${choice}: ${running?.route_line ?? decision.route_line}`;
  }).join('\n') + '\n';
}

/** Skip reasons that show a routing, quota or plan problem; the other reasons are ordinary board state. */
const DISPATCH_FRICTION: ReadonlySet<DispatchSkipReason> = new Set(['kind_label_invalid', 'tier_invalid', 'tier_mixed', 'route_conflict', 'no_route', 'over_limit']);

/** The closed error code of a refused board command; the message is free text and never leaves the command. */
export function boardErrorCode(error: Error): string {
  if (error instanceof SeatProviderUnavailableError || error instanceof HerdrSpaceMissingError || error instanceof SeatTiersMissingError) return error.code;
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
    .option('--seat <id>', 'Start this worker seat in place of the selected one, also outside the list of the task; the same gates apply (needs --issues and --reason)')
    .option('--reason <text>', 'Why the named seat takes the unit; the claim comment records it')
    .option('--early-start', 'Allow the plan unit selected by --issues to start before its blockers close')
    .action(async (options: { dryRun?: boolean; issues?: string; seat?: string; reason?: string; earlyStart?: boolean }, command: Command) => {
      if (options.earlyStart && options.issues === undefined) command.error('--early-start requires --issues');
      if (options.seat !== undefined && (options.issues === undefined || options.reason === undefined) || options.reason !== undefined && options.seat === undefined) command.error('--seat requires --issues and --reason');
      try {
        const parent = parentNumber(command.optsWithGlobals<BoardOptions>());
        const result = await runDispatch({
          repo_root: process.cwd(), parent, host, dry_run: options.dryRun === true,
          bundle: options.issues === undefined ? null : bundleIssues(options.issues),
          ...(options.seat === undefined ? {} : { choice: seatChoice(options.seat, options.reason!) }), earlyStart: options.earlyStart,
          launch: (seat, labels, cwd, preflight) => seatLaunch(seat, labels, process.env, cwd, undefined, preflight),
        });
        const display = dispatchText(result);
        if (command.optsWithGlobals<BoardOptions>().json === true) {
          // The existing result owns these operational receipts; do not expose local worktree paths.
          process.stdout.write(JSON.stringify({ kind: 'repo-harness.dispatch-result', text: display, started: result.started.map(({ issue, seat, claim_url }) => ({ issue, seat, claim_url })) }) + '\n');
        } else process.stdout.write(display);
        if (options.dryRun !== true) recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), dispatchEvents(result), process.env);
      } catch (error) {
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof DispatchError || error instanceof SeatProviderUnavailableError)) throw error;
        recordLifecycleEvents(() => readRepositoryId({ repo_root: process.cwd() }), [friction('board_dispatch', { error_code: boardErrorCode(error) })], process.env);
        process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof SeatProviderUnavailableError ? error.code : error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
}
