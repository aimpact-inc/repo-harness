import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  AUTOPILOT_LOCAL_AUTHORITY,
  AutopilotError,
  buildAutopilotStatusDocument,
  formatAutopilotStatusText,
  parseAutopilotCadenceMinutes,
  type AutopilotParkedItemV1,
} from '../../core/board/autopilot';
import type { BoardHostPortsV1 } from '../../core/board/board-snapshot/board';
import {
  OwnerInboxError,
  assertOwnerDigestNowAllowed,
  formatOwnerInboxText,
  parseOwnerDigestNow,
  resolveConfiguredOwnerDigestTimes,
  type OwnerInboxV1,
} from '../../core/board/attention-inbox/owner-inbox';
import { githubRemoteRepository } from '../../core/board/source';
import { startAdvisorTimer } from '../../effects/board/attention-inbox/advisor-timer';
import {
  readAdvisorTimerLogLatestSkip,
  type AdvisorTimerLatestSkipV1,
} from '../../effects/board/attention-inbox/advisor-timer-log';
import {
  ADVISOR_TIMER_START_TIMEOUT_MS,
  AdvisorTimerError,
} from '../../effects/board/attention-inbox/advisor-timer-shared';
import { readAutopilotState, readLastBoardDispatchAt, startAutopilot, stopAutopilot } from '../../effects/board/seats-dispatch/autopilot-store';
import { BoardCollectError } from '../../effects/board/collect-gh';
import { readLocalRepositoryId } from '../../effects/board/board-snapshot/collect-github';
import {
  collectOwnerInbox,
  formatOwnerDigestResultText,
  runOwnerInboxDigest,
  type OwnerDigestNotify,
  type OwnerDigestResultV1,
} from '../../effects/board/attention-inbox/owner-inbox';
import { readParkedItems } from '../../effects/board/attention-inbox/post';
import { ExclusiveLockContentionError } from '../../effects/locking/exclusive-directory-lock';
import { advisorTimerHostPorts, boardHostPorts } from '../../effects/terminal/herdr-board-ports';

const CLI_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url));

export interface AutopilotCommandPorts {
  readonly cwd?: () => string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly readParked?: (repoRoot: string) => readonly AutopilotParkedItemV1[];
  readonly readLastDispatchAt?: (repoRoot: string) => string | null;
  readonly readLatestSkip?: (repoRoot: string) => AdvisorTimerLatestSkipV1 | null;
  readonly readRepositoryId?: (repoRoot: string) => number | null;
  readonly ensureAdvisorTimer?: (repoRoot: string) => { readonly address: string; readonly started: boolean } | null;
}

function defaultReadRepositoryId(repoRoot: string): number | null {
  try {
    return readLocalRepositoryId(
      { repo_root: repoRoot, timeout_ms: ADVISOR_TIMER_START_TIMEOUT_MS },
      url => githubRemoteRepository(url) !== null,
    );
  } catch (error) {
    if (error instanceof BoardCollectError) return null;
    throw error;
  }
}

function defaultEnsureAdvisorTimer(repoRoot: string): { readonly address: string; readonly started: boolean } | null {
  const repositoryId = readLocalRepositoryId(
    { repo_root: repoRoot, timeout_ms: ADVISOR_TIMER_START_TIMEOUT_MS },
    url => githubRemoteRepository(url) !== null,
  );
  if (repositoryId === null) return null;
  return startAdvisorTimer({
    repository_id: repositoryId,
    repo_root: repoRoot,
    cli: [process.execPath, '--no-env-file', `--config=${devNull}`, CLI_ENTRY],
    host: advisorTimerHostPorts({ startTimeoutMs: ADVISOR_TIMER_START_TIMEOUT_MS }),
  });
}

function handleAutopilotError(error: unknown): void {
  if (!(error instanceof AutopilotError)) throw error;
  process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
  process.exitCode = error.code === 'autopilot_invalid_option' ? 2 : 1;
}

/** Local-only auto-pilot control commands (`rh autopilot start|stop|status`). */
export function buildAutopilotCommand(ports: AutopilotCommandPorts = {}): Command {
  const cwd = ports.cwd ?? (() => process.cwd());
  const now = ports.now ?? (() => new Date());
  const env = ports.env ?? process.env;
  const readParked = ports.readParked ?? (repo_root => readParkedItems({ repo_root }));
  const readLastDispatchAt = ports.readLastDispatchAt ?? (repo_root => readLastBoardDispatchAt(repo_root));
  const readRepositoryId = ports.readRepositoryId ?? defaultReadRepositoryId;
  const readLatestSkip = ports.readLatestSkip ?? ((repoRoot: string) => {
    const repositoryId = readRepositoryId(repoRoot);
    return repositoryId === null ? null : readAdvisorTimerLogLatestSkip(repositoryId, env);
  });
  const ensureAdvisorTimer = ports.ensureAdvisorTimer ?? defaultEnsureAdvisorTimer;
  const parkedStatus = (repoRoot: string) => {
    try {
      return { parked: readParked(repoRoot) };
    } catch (error) {
      if (!(error instanceof AutopilotError) || error.code !== 'autopilot_parked_read_failed') throw error;
      return { parked_unavailable: error.message };
    }
  };

  const autopilot = declareCommandEnvironment(new Command('autopilot'), 'local')
    .description('Manage local repository auto-pilot state and inspect status');

  autopilot.command('start')
    .description('Enable auto-pilot locally for this repository (owner local instruction only)')
    .option('--cadence <minutes>', 'Hourly advisor cadence in minutes (1-1440, default 60)')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((options: { cadence?: string; json?: boolean }) => {
      try {
        const repoRoot = cwd();
        const cadence_minutes = options.cadence === undefined ? undefined : parseAutopilotCadenceMinutes(options.cadence);
        const read = startAutopilot({
          repo_root: repoRoot,
          source: AUTOPILOT_LOCAL_AUTHORITY,
          cadence_minutes,
          now: now(),
        });
        try {
          ensureAdvisorTimer(repoRoot);
        } catch (timerError) {
          if (!(timerError instanceof AdvisorTimerError || timerError instanceof BoardCollectError || timerError instanceof OwnerInboxError)) throw timerError;
          process.stderr.write(`${JSON.stringify({ ok: false, warning: timerError.name, message: timerError.message })}\n`);
        }
        const doc = buildAutopilotStatusDocument(read);
        process.stdout.write(options.json === true ? `${JSON.stringify(doc)}\n` : `${formatAutopilotStatusText(doc)}\n`);
      } catch (error) {
        handleAutopilotError(error);
      }
    });

  autopilot.command('stop')
    .description('Disable auto-pilot locally for this repository at once')
    .option('--reason <text>', 'Optional one-line reason for stopping auto-pilot')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((options: { reason?: string; json?: boolean }) => {
      try {
        const repoRoot = cwd();
        const read = stopAutopilot({
          repo_root: repoRoot,
          reason: options.reason ?? null,
          now: now(),
        });
        const doc = buildAutopilotStatusDocument(read);
        process.stdout.write(options.json === true ? `${JSON.stringify(doc)}\n` : `${formatAutopilotStatusText(doc)}\n`);
      } catch (error) {
        handleAutopilotError(error);
      }
    });

  autopilot.command('status')
    .description('Show local auto-pilot state, activation time, last tick, last dispatch, latest skip and parked items')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((options: { json?: boolean }) => {
      try {
        const repoRoot = cwd();
        const read = readAutopilotState(repoRoot);
        const last_dispatch_at = readLastDispatchAt(repoRoot);
        const latestSkip = readLatestSkip(repoRoot);
        const doc = buildAutopilotStatusDocument({
          ...read,
          ...parkedStatus(repoRoot),
          last_dispatch_at,
          latest_skip_reason: latestSkip?.reason ?? null,
          latest_skip_at: latestSkip?.at ?? null,
        });
        process.stdout.write(options.json === true ? `${JSON.stringify(doc)}\n` : `${formatAutopilotStatusText(doc)}\n`);
      } catch (error) {
        handleAutopilotError(error);
      }
    });

  return autopilot;
}

export interface OwnerCommandPorts {
  readonly cwd?: () => string;
  readonly now?: () => Date;
  readonly env?: () => NodeJS.ProcessEnv;
  readonly host?: BoardHostPortsV1;
  readonly notify?: OwnerDigestNotify;
  readonly isNotifyConfigured?: (env: NodeJS.ProcessEnv) => boolean;
  readonly collectInbox?: (repoRoot: string, now: Date) => OwnerInboxV1;
  readonly runDigest?: (input: {
    readonly repo_root: string;
    readonly times?: readonly string[];
    readonly now: Date;
    readonly dry_run: boolean;
  }) => Promise<OwnerDigestResultV1>;
}

function handleOwnerInboxError(error: unknown): void {
  if (error instanceof ExclusiveLockContentionError) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: 'owner_inbox_lock_busy', message: error.message })}\n`);
    process.exitCode = 1;
    return;
  }
  if (!(error instanceof OwnerInboxError)) throw error;
  process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
  process.exitCode = error.code === 'owner_inbox_invalid_option' ? 2 : 1;
}

/** Read-only owner inbox and scheduled morning/evening digest commands (`rh owner inbox|digest`). */
export function buildOwnerCommand(ports: OwnerCommandPorts = {}): Command {
  const cwd = ports.cwd ?? (() => process.cwd());
  const now = ports.now ?? (() => new Date());
  const env = ports.env ?? (() => process.env);
  const resolveHost = () => ports.host ?? boardHostPorts();

  const owner = declareCommandEnvironment(new Command('owner'), 'both')
    .description('Inspect the owner inbox and send scheduled morning/evening digests');

  owner.command('inbox')
    .description('Show open owner-facing items across open batch parents (read-only)')
    .option('--json', 'Output JSON instead of human-readable text')
    .action((options: { json?: boolean }) => {
      try {
        const repoRoot = cwd();
        const at = now();
        const inbox = ports.collectInbox
          ? ports.collectInbox(repoRoot, at)
          : collectOwnerInbox({ repo_root: repoRoot, host: resolveHost(), now: () => at });
        process.stdout.write(options.json === true ? `${JSON.stringify(inbox)}\n` : `${formatOwnerInboxText(inbox)}\n`);
      } catch (error) {
        handleOwnerInboxError(error);
      }
    });

  owner.command('digest')
    .description('Send the scheduled morning/evening owner inbox digest when due and non-empty')
    .option('--times <HH:MM,HH:MM>', 'Two local digest times as HH:MM,HH:MM (default REPO_HARNESS_OWNER_DIGEST_TIMES or 09:00,18:00)')
    .option('--now <iso>', 'Override the current time as an ISO-8601 timestamp')
    .option('--dry-run', 'Preview digest eligibility and text without sending or writing state')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (options: { times?: string; now?: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const repoRoot = cwd();
        const effectiveEnv = env();
        const times = resolveConfiguredOwnerDigestTimes(options.times, effectiveEnv);
        const currentNow = now();
        const at = options.now === undefined ? currentNow : parseOwnerDigestNow(options.now);
        const dry_run = options.dryRun === true;
        assertOwnerDigestNowAllowed(at, currentNow, dry_run);
        const result = ports.runDigest
          ? await ports.runDigest({ repo_root: repoRoot, times, now: at, dry_run })
          : await runOwnerInboxDigest({
              repo_root: repoRoot,
              host: resolveHost(),
              env: effectiveEnv,
              times,
              at,
              real_now: () => currentNow,
              dry_run,
              notify: ports.notify,
              is_notify_configured: ports.isNotifyConfigured,
              collect_inbox: ports.collectInbox ? () => ports.collectInbox!(repoRoot, at) : undefined,
            });
        process.stdout.write(options.json === true ? `${JSON.stringify(result)}\n` : `${formatOwnerDigestResultText(result)}\n`);
        if (result.outcome === 'failed') process.exitCode = 1;
      } catch (error) {
        handleOwnerInboxError(error);
      }
    });

  return owner;
}
