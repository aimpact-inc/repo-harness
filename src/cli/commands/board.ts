import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { readFileSync } from 'fs';
import { devNull } from 'os';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { AutopilotError, formatBoardWorkerCapacity } from '../../core/board/autopilot';
import { startAdvisorTimer } from '../../effects/board/attention-inbox/advisor-timer';
import { ingestAdvisorTimerBotEvent } from '../../effects/board/attention-inbox/advisor-timer-events';
import { ADVISOR_TIMER_START_TIMEOUT_MS, AdvisorTimerError } from '../../effects/board/attention-inbox/advisor-timer-shared';
import { AttentionWatchError, startAttentionWatch } from '../../effects/board/attention-inbox/attention-watch';
import { assertSupervisorLauncher, SUPERVISOR_BUN_FLAGS, SupervisorStartError } from '../../effects/board/supervisor-start';
import { assertAttentionCaller, selectSupervisorWatch, supervisorEnvironment } from '../../effects/board/supervisor-watch';
import { evaluateBoardAttention, renderAttentionText } from '../../core/board/attention';
import type { AdvisorTimerHostPortsV1, AttentionHostPortsV1 } from '../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1, BoardReapHostPortsV1 } from '../../core/board/board-contract';
import { BoardSourceError, type AdvisorPlanCommentFieldsV1 } from '../../core/board/source';
import { collectBoardAsync } from '../../effects/board/collect';
import { BoardCollectError } from '../../effects/board/collect-gh';
import { readRepositoryId } from '../../effects/board/github-reads';
import { renderDependencyMigrationPlan } from '../../core/board/board-snapshot/dependency-migration';
import { DependencyMigrationError, runDependencyMigration } from '../../effects/board/board-snapshot/dependency-migration';
import { BoardParentsError, collectBoardParents } from '../../effects/board/board-snapshot/parents';
import { DEFAULT_CLUSTER_MAX_SIZE } from '../../core/board/seats-dispatch/cluster';
import { collectBoardCluster } from '../../effects/board/board-snapshot/cluster';
import { BoardSeatsError, collectBoardSeats } from '../../effects/board/board-snapshot/seats';
import { gitHubPostPorts, runBoardPost, type AdvisorPlanPostContextV1, type BoardPostPorts } from '../../effects/board/attention-inbox/post';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError, BOARD_POST_KINDS, decodePostFields } from '../../core/board/attention-inbox/post';
import { gitHubTriageApplyPorts, type TriageApplyPorts } from '../../effects/board/attention-inbox/triage-apply';
import { DispatchError } from '../../core/board/seats-dispatch/dispatch';
import { OWNER_DIGEST_TIMES_ENV_KEY, OwnerInboxError, parseDigestTimes } from '../../core/board/attention-inbox/owner-inbox';
import type { OwnerDigestNotify } from '../../effects/board/attention-inbox/owner-inbox';
import { formatBoardReapText } from '../../core/board/attention-inbox/reap';
import { runBoardReap } from '../../effects/board/attention-inbox/reap';
import { recordLifecycleEvents } from '../../effects/board/board-snapshot/lifecycle-index';
import { registerBoardContext } from './board/bbs';
import { registerBoardCosign } from './board/cosign';
import { registerBoardJudgment } from './board/judgment';
import { type BoardOptions, parentNumber, migrationText, closeoutEvents, collectRetro, renderBoardText } from './board/board-snapshot';
import {
  BoardWriteSeatError,
  assertBoardWriteSeat,
  assertBoardPostSeat,
  writeBoardWriteSeatRefusal,
  registerDispatch,
  registerAdvisorSeat,
  buildAdvisorPlanPostContext,
} from './board/seats-dispatch';
import { registerReviewAndMerge, closeoutPullRequest } from './board/acceptance-gate';
import {
  type AttentionOptions,
  type PostOptions,
  type TriageCheckOptions,
  type TriageApplyOptions,
  postFields,
  runTriageCommand,
  watchAttention,
  watchAdvisorTimer,
} from './board/attention-inbox';

export { closeoutEvents } from './board/board-snapshot';
export { assertBoardPostSeat, assertBoardWriteSeat, BoardWriteSeatError, buildAdvisorPlanPostContext } from './board/seats-dispatch';
export {
  reviewRunner,
  buildAdvisorTimerOwnerDigestRunner,
  buildAdvisorTimerCapacitySnapshotRunner,
  runAdvisorTimerCapacitySnapshotSafely,
  createAdvisorTimerWatchConfig,
} from './board/attention-inbox';

interface ClusterOptions extends BoardOptions {
  readonly open?: boolean;
  readonly includeLoose?: boolean;
  readonly maxSize: string;
}

const CLI_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));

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
      if (!(error instanceof BoardCollectError || error instanceof BoardSourceError || error instanceof AttentionWatchError || error instanceof AdvisorTimerError || error instanceof AutopilotError || error instanceof SupervisorStartError)) throw error;
      process.stderr.write(`${JSON.stringify({ ok: false, error: error.name, message: error.message })}\n`);
      process.exitCode = 1;
    }
  };
}

// Commander binds --parent and --json to the board command even when they follow a subcommand.
export function buildBoardCommand(host: BoardReapHostPortsV1, attentionHost: AttentionHostPortsV1, advisorTimerHost: AdvisorTimerHostPortsV1,
  postPorts: (repo_root: string) => BoardPostPorts = gitHubPostPorts,
  triagePorts: (repo_root: string) => TriageApplyPorts = repoRoot => gitHubTriageApplyPorts(repoRoot),
  advisorPlanContext: (args: {
    readonly repo_root: string;
    readonly target: number;
    readonly host: BoardHostPortsV1;
    readonly advisor_plan_fields?: AdvisorPlanCommentFieldsV1;
  }) => Promise<AdvisorPlanPostContextV1> = buildAdvisorPlanPostContext,
  notify?: OwnerDigestNotify,
  supervisorHost: BoardReapHostPortsV1 = host): Command {
  const board = declareCommandEnvironment(new Command('board'), 'both', { inherit: false })
    .description('Read a parent issue board, or list the parents and seats of this repository')
    .option('--parent <number>', 'Parent issue number; board review and board cosign also accept <owner>/<repo>#<number>')
    .option('--json', 'Output JSON: the repo-harness.board document, or with attention the repo-harness.board-attention document')
    .action(guarded(async (options: BoardOptions) => {
      if (options.json !== true) throw new BoardCollectError('board prints JSON only; pass --json');
      process.stdout.write(`${JSON.stringify(await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host }))}\n`);
    }));
  registerBoardContext(board);
  registerBoardJudgment(board, host);
  registerBoardCosign(board, host);
  declareCommandEnvironment(board.command('read'), 'both')
    .description('Read one parent issue board without mutating state (takes --parent and --json)')
    .action((_options: BoardOptions, command: Command) => guarded(async (options: BoardOptions) => {
      const boardRead = await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host });
      process.stdout.write(options.json === true ? `${JSON.stringify(boardRead)}\n` : renderBoardText(boardRead));
    })(command.optsWithGlobals<BoardOptions>()));
  const attention = declareCommandEnvironment(board.command('attention'), 'local')
    .description('Run the attention rules on the board of one parent issue (takes the board options --parent and --json)')
    .option('--watch', 'Attach the labelled terminal opened by attention start to the local Supervisor')
    .option('--deliver', 'With --watch, deliver findings through the seat mailbox')
    .option('--review', 'With --watch --deliver: start review seats each window and collect finished receipts every 30 seconds')
    .action(async (_options: AttentionOptions, command: Command) => {
      const options = command.optsWithGlobals<AttentionOptions>();
      return guarded(async (options: AttentionOptions) => {
        if (options.watch === true) return watchAttention(options, attentionHost, CLI_ENTRY);
        if (options.deliver === true) throw new AttentionWatchError('--deliver needs --watch');
        if (options.review === true) throw new AttentionWatchError('--review needs --watch');
        const attention = evaluateBoardAttention(await collectBoardAsync({ repo_root: process.cwd(), parent: parentNumber(options), host }));
        process.stdout.write(options.json === true ? `${JSON.stringify(attention)}\n` : renderAttentionText(attention));
      })(options);
    });
  attention.command('start')
    .description('Start the local Supervisor if needed and attach one parent with mailbox delivery in a labelled hc terminal (takes --parent)')
    .option('--review', 'Start the watcher with --review')
    .action(async (_options: AttentionOptions, command: Command) => {
      try {
        assertBoardWriteSeat(process.env, 'board attention start');
        const options = command.optsWithGlobals<AttentionOptions>();
        const parent = parentNumber(options);
        const { repositoryId: repository_id, repoRoot: repo_root } = await selectSupervisorWatch({
          parent, repo_root: process.cwd(), deliver: true, review: options.review === true,
        }, supervisorEnvironment(process.env), new AbortController().signal);
        await assertAttentionCaller(process.env, repository_id);
        const result = startAttentionWatch({
          parent, repository_id, repo_root, cli: [process.execPath, ...SUPERVISOR_BUN_FLAGS, CLI_ENTRY],
          host: attentionHost, review: options.review,
        });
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
        const result = await closeoutPullRequest({ repo_root, pr: Number(options.pr), host });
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
  declareCommandEnvironment(board.command('supervisor'), 'local')
    .description('Run the foreground mailbox Supervisor until SIGINT or SIGTERM. Pass --parent to watch this checkout. Use attention start to attach more parents.')
    .option('--deliver', 'Deliver findings for --parent through the mailbox and run enabled auto-pilot actions')
    .option('--review', 'With --parent and --deliver, start reviews and collect finished receipts')
    .action(async (_options: AttentionOptions, command: Command) => guarded(async (options: AttentionOptions) => {
      assertSupervisorLauncher(process.env);
      if (options.parent === undefined && (options.deliver || options.review)) throw new AttentionWatchError('Supervisor watch options need --parent');
      const initial = options.parent === undefined ? undefined : {
        parent: parentNumber(options), repo_root: process.cwd(), deliver: options.deliver === true, review: options.review === true,
      };
      const { runMailboxDaemon } = await import('../../effects/board/mailbox-daemon');
      const { supervisorComposition } = await import('./board/supervisor');
      const { supervisorCosign } = await import('./board/cosign-host');
      await runMailboxDaemon(process.env, { cosign: supervisorCosign(process.env) }, {
        initial, compose: supervisorComposition(supervisorHost, attentionHost, notify),
      });
    })(command.optsWithGlobals<AttentionOptions>()));
  registerAdvisorSeat(board, host);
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
        const fields = postFields(kind, options);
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
