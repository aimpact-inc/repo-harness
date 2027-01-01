import type { SupervisorPmFactory, SupervisorPmBackgroundFactory } from '../../effects/board/mailbox-daemon';
import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { fileURLToPath } from 'url';
import { AttentionWatchError } from '../../effects/board/supervisor-loop';
import { assertSupervisorLauncher, SupervisorStartError } from '../../effects/board/supervisor-start';
import { evaluateBoardAttention, renderAttentionText } from '../../core/board/attention';
import type { AttentionHostPortsV1 } from '../../core/board/attention-inbox/attention-delivery';
import type { BoardReapHostPortsV1 } from '../../core/board/board-contract';
import { BoardSourceError } from '../../core/board/source';
import { collectBoard } from '../../effects/board/collect';
import { BoardCollectError } from '../../effects/board/collect-gh';
import { readBoardDay } from '../../effects/board/day-read';
import { readRepositoryId } from '../../effects/board/github-reads';
import { renderDependencyMigrationPlan } from '../../core/board/board-snapshot/dependency-migration';
import { DependencyMigrationError, runDependencyMigration } from '../../effects/board/board-snapshot/dependency-migration';
import { BoardParentsError, collectBoardParents } from '../../effects/board/board-snapshot/parents';
import { DEFAULT_CLUSTER_MAX_SIZE } from '../../core/board/seats-dispatch/cluster';
import { collectBoardCluster } from '../../effects/board/board-snapshot/cluster';
import { BoardSeatsError, collectBoardSeats } from '../../effects/board/board-snapshot/seats';
import type { OwnerDigestNotify } from '../../effects/board/notify-context';
import { recordLifecycleEvents } from '../../effects/board/board-snapshot/lifecycle-index';
import { registerBoardContext } from './board/bbs';
import { registerBoardJudgment } from './board/judgment';
import { type BoardOptions, parentNumber, migrationText, closeoutEvents, collectRetro, renderBoardText } from './board/board-snapshot';
import { registerDispatch } from './board/seats-dispatch';
import { registerReviewAndMerge, closeoutPullRequest } from './board/acceptance-gate';

export { closeoutEvents } from './board/board-snapshot';
export { reviewRunner } from './board/supervisor';

interface ClusterOptions extends BoardOptions {
  readonly open?: boolean;
  readonly includeLoose?: boolean;
  readonly maxSize: string;
}

interface SupervisorOptions extends BoardOptions {
  readonly deliver?: boolean;
  readonly review?: boolean;
}

interface MigrateDependenciesOptions extends BoardOptions {
  readonly apply?: boolean;
  readonly plan?: string;
}

/** A collect or source failure is the whole result; the board has no partial form. */
function guarded<T extends BoardOptions>(action: (options: T) => void | Promise<void>): (options: T) => Promise<void> {
  return async (options) => {
    try {
      await action(options);
    } catch (error) {
      if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AttentionWatchError || error instanceof SupervisorStartError)) throw error;
      process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
      process.exitCode = 1;
    }
  };
}

// Commander binds --parent and --json to the board command even when they follow a subcommand.
export function buildBoardCommand(host: BoardReapHostPortsV1, attentionHost: AttentionHostPortsV1,
  notify?: OwnerDigestNotify,
  supervisorHost: BoardReapHostPortsV1 = host, createPm?: SupervisorPmFactory, createPmBackground?: SupervisorPmBackgroundFactory): Command {
  const board = declareCommandEnvironment(new Command('board'), 'both', { inherit: false })
    .description('Read a parent issue board, or list the parents and seats of this repository')
    .option('--parent <number>', 'Parent issue number; board review also accepts <owner>/<repo>#<number>')
    .option('--json', 'Output JSON: the repo-harness.board document')
    .action(guarded(async (options: BoardOptions) => {
      if (options.json !== true) throw new BoardCollectError('board prints JSON only; pass --json');
      process.stdout.write(`${JSON.stringify(await collectBoard({ repo_root: process.cwd(), parent: parentNumber(options), host }))}\n`);
    }));
  registerBoardContext(board);
  registerBoardJudgment(board, host);
  declareCommandEnvironment(board.command('read'), 'both')
    .description('Read one parent issue board without mutating state (takes --parent and --json)')
    .action((_options: BoardOptions, command: Command) => guarded(async (options: BoardOptions) => {
      const boardRead = await collectBoard({ repo_root: process.cwd(), parent: parentNumber(options), host });
      process.stdout.write(options.json === true ? `${JSON.stringify(boardRead)}\n` : renderBoardText(boardRead));
    })(command.optsWithGlobals<BoardOptions>()));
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
    .action((_options: ClusterOptions, command: Command) => guarded(async (options: ClusterOptions) => {
      if (options.json !== true) throw new BoardCollectError('board cluster prints JSON only; pass --json');
      if ((options.open === true) === (options.parent !== undefined)) throw new BoardCollectError('board cluster takes exactly one of --open and --parent <issue number>');
      if (options.includeLoose === true && options.parent === undefined) throw new BoardCollectError('--include-loose requires --parent <issue number>');
      const max_size = Number(options.maxSize);
      if (!/^[1-9][0-9]*$/u.test(options.maxSize) || !Number.isSafeInteger(max_size)) throw new BoardCollectError('--max-size must be a positive integer');
      const parent = options.open === true ? null : parentNumber(options);
      if (parent !== null && !Number.isSafeInteger(parent)) throw new BoardCollectError('--parent must be an issue number');
      process.stdout.write(`${JSON.stringify(await collectBoardCluster({ repo_root: process.cwd(), parent, max_size, include_loose: options.includeLoose === true }))}\n`);
    })(command.optsWithGlobals<ClusterOptions>()));
  registerDispatch(board, host);
  registerReviewAndMerge(board, host, notify);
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
    .action((_options: { since?: string }, command: Command) => guarded(async (options: BoardOptions & { since?: string }) => {
      if (options.json !== true) throw new BoardCollectError('board retro prints JSON only; pass --json');
      process.stdout.write(`${JSON.stringify(await collectRetro(options, process.env))}\n`);
    })(command.optsWithGlobals()));
  declareCommandEnvironment(board.command('day'), 'both')
    .description('Read one day of pull request work from GitHub once: work, checks, reviews and merges in time order, and where each pull request stands; stores nothing and prints JSON')
    .option('--date <day>', 'A local calendar day in the last 7 days, such as 2027-01-01 (default: today until now)')
    .action((_options: { date?: string }, command: Command) => guarded(async (options: BoardOptions & { date?: string }) => {
      if (options.json !== true) throw new BoardCollectError('board day prints JSON only; pass --json');
      if (options.parent !== undefined) throw new BoardCollectError('board day reads the whole repository; remove --parent');
      process.stdout.write(`${JSON.stringify(await readBoardDay({ repo_root: process.cwd(), date: options.date, now: new Date() }))}\n`);
    })(command.optsWithGlobals()));
  declareCommandEnvironment(board.command('closeout'), 'local')
    .description('After a merge, in the primary checkout: close each seat terminal of the pull request whose checkout is clean and pushed, then remove its merged worktree; prints JSON, exit 1 when anything is kept')
    .requiredOption('--pr <number>', 'The merged pull request')
    .action(async (options: { pr: string }) => {
      try {
        if (!/^[1-9][0-9]*$/u.test(options.pr)) throw new BoardCollectError('--pr must be a pull request number');
        const repo_root = process.cwd();
        const result = await closeoutPullRequest({ repo_root, pr: Number(options.pr), host });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        recordLifecycleEvents(() => readRepositoryId({ repo_root }), closeoutEvents(result), process.env);
        if (result.panes.some(pane => pane.outcome === 'kept') || result.worktree.outcome !== 'removed') process.exitCode = 1;
      } catch (error) {
        if (!(error instanceof BoardCollectError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(board.command('supervisor'), 'local')
    .description('Run the foreground mailbox Supervisor until SIGINT or SIGTERM. Pass --parent to watch this checkout.')
    .option('--deliver', 'Enable watch delivery flag for --parent')
    .option('--review', 'Enable watch review flag for --parent')
    .action(async (_options: SupervisorOptions, command: Command) => guarded(async (options: SupervisorOptions) => {
      assertSupervisorLauncher(process.env);
      if (options.parent === undefined && (options.deliver || options.review)) throw new AttentionWatchError('Supervisor watch options need --parent');
      const initial = options.parent === undefined ? undefined : {
        parent: parentNumber(options), repo_root: process.cwd(), deliver: options.deliver === true, review: options.review === true,
      };
      const { runMailboxDaemon } = await import('../../effects/board/mailbox-daemon');
      const { supervisorComposition } = await import('./board/supervisor');
      await runMailboxDaemon(process.env, {}, {
        initial, compose: supervisorComposition(supervisorHost, attentionHost),
      }, createPm, createPmBackground);
    })(command.optsWithGlobals<SupervisorOptions>()));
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
