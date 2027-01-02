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
import { dispatchOnMachine, registeredCheckout, spaceForCheckout } from '../../../effects/board/seats-dispatch/machine-dispatch';
import { HerdrCoreError } from '../../../effects/terminal/herdr-core';
import { HC_MACHINE_NAME } from '../../../core/terminal/herdr-machine-state';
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
    .option('--machine <name|auto>', 'Start the unit on this Herdr machine (hc machine ls), or let rh choose: this machine keeps the unit while it can take it, else the one with the most free memory gets it, a busy CPU last; less than 10% free memory or 10 GiB free disk is out (needs --issues). rh, the project and the logins of that machine do the work')
    .option('--as-machine <name>', 'Set by --machine on the other machine: start the seat here without Herdr.app, and let it report on its issue')
    .option('--repository <owner/name>', 'Use the registered checkout of this project in place of the current directory (needs --as-machine)')
    .option('--space <json>', 'Optional space and observed checkout of the asking machine (needs --as-machine)')
    .action(async (options: { dryRun?: boolean; issues?: string; seat?: string; reason?: string; earlyStart?: boolean; machine?: string; asMachine?: string; repository?: string; space?: string }, command: Command) => {
      if (options.earlyStart && options.issues === undefined) command.error('--early-start requires --issues');
      if (options.seat !== undefined && (options.issues === undefined || options.reason === undefined) || options.reason !== undefined && options.seat === undefined) command.error('--seat requires --issues and --reason');
      if (options.machine !== undefined && (options.issues === undefined || options.asMachine !== undefined)) command.error('--machine requires --issues and does not go with --as-machine');
      if ((options.repository !== undefined || options.space !== undefined) && options.asMachine === undefined) command.error('--repository and --space require --as-machine');
      if(options.asMachine!==undefined&&(options.repository===undefined||options.issues===undefined))command.error('--as-machine requires --repository and --issues');
      for (const name of [options.machine, options.asMachine]) if (name !== undefined && !HC_MACHINE_NAME.test(name)) command.error(`${JSON.stringify(name)} is not a machine name of hc`);
      const json = command.optsWithGlobals<BoardOptions>().json === true;
      // Only `--repository` leaves the current directory, and then no other read may use it.
      let repoRoot = process.cwd();
      const env = options.repository === undefined ? process.env : { ...process.env, GH_REPO: options.repository.toLowerCase() };
      let remoteExecutionEntered=false;
      try {
        const parent = parentNumber(command.optsWithGlobals<BoardOptions>());
        if (options.asMachine !== undefined && process.platform === 'win32') throw new DispatchError('rh starts no seat on Windows for another machine yet');
        if (options.repository !== undefined) repoRoot = registeredCheckout(options.repository, env);
        const bundle = options.issues === undefined ? null : bundleIssues(options.issues);
        const space = spaceForCheckout(options.space, repoRoot);
        const dispatch = (dry_run: boolean) => runDispatch({
          repo_root: repoRoot, parent, host, dry_run, bundle, env, machine: options.asMachine === undefined ? null : { name: options.asMachine, space, repository: options.repository!.toLowerCase() },
          ...(options.asMachine===undefined?{}:{
            authorizeRemoteWrite:()=>{if(registeredCheckout(options.repository!, env)!==repoRoot)throw new DispatchError('The registered remote checkout changed; nothing was started.');},
            onExecute:()=>{remoteExecutionEntered=true;},
          }),
          ...(options.seat === undefined ? {} : { choice: seatChoice(options.seat, options.reason!) }), earlyStart: options.earlyStart,
          launch: (seat, labels, cwd, preflight) => seatLaunch(seat, labels, env, cwd, undefined, preflight),
        });
        if (options.machine !== undefined) {
          const other = await dispatchOnMachine({
            repo_root: repoRoot, machine: options.machine, issues: bundle!, dry_run: options.dryRun === true,
            args: ['--parent', String(parent), '--issues', options.issues!,
              ...(options.seat === undefined ? [] : ['--seat', options.seat, '--reason', options.reason!]), ...(options.earlyStart ? ['--early-start'] : [])],
            localRefusal: async () => {
              try {
                const { plan } = await dispatch(true);
                return bundle!.every(issue => plan.decisions.some(decision => decision.issue === issue && decision.action === 'dispatch')) ? null : dispatchText({ plan, started: [] }).trim();
              } catch (error) {
                if (error instanceof DispatchError || error instanceof BoardCollectError || error instanceof SeatProviderUnavailableError) return error.message;
                throw error;
              }
            },
          });
          if (other.machine !== null) {
            const text = `${other.text}\nmachine: ${other.machine}\n`;
            process.stdout.write(json ? `${JSON.stringify({ kind: 'repo-harness.dispatch-result', text, started: other.started, machine: other.machine })}\n` : text);
            return;
          }
        }
        const result = await dispatch(options.dryRun === true);
        const display = dispatchText(result);
        if (json) {
          // The existing result owns these operational receipts; do not expose local worktree paths.
          process.stdout.write(JSON.stringify({ kind: 'repo-harness.dispatch-result', text: display, started: result.started.map(({ issue, seat, claim_url }) => ({ issue, seat, claim_url })),
            // The asking machine finds the Herdr.app space of this folder before it starts the seat.
            ...(options.asMachine !== undefined ? { machine: options.asMachine, repository: options.repository!.toLowerCase(),
              ready: result.plan.decisions.filter(decision => decision.action === 'dispatch').map(decision => decision.issue),
              ...(options.dryRun === true ? { checkout: repoRoot } : { space }) } : {}) }) + '\n');
        } else process.stdout.write(display);
        if (options.dryRun !== true) recordLifecycleEvents(() => readRepositoryId({ repo_root: repoRoot, env }), dispatchEvents(result), env);
      } catch (error) {
        if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof DispatchError || error instanceof SeatProviderUnavailableError
          || options.machine !== undefined && error instanceof HerdrCoreError)) throw error;
        if (options.asMachine === undefined || remoteExecutionEntered) recordLifecycleEvents(() => readRepositoryId({ repo_root: repoRoot, env }), [friction('board_dispatch', { error_code: boardErrorCode(error) })], env);
        process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof SeatProviderUnavailableError ? error.code : error.name, message: error.message,
          ...(options.asMachine!==undefined&&!remoteExecutionEntered?{kind:'repo-harness.dispatch-refusal',disposition:'not_started'}:{}) })}\n`);
        process.exitCode = 1;
      }
    });
}
