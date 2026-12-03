import { Command } from 'commander';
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
import { githubRemoteRepository } from '../../core/board/source';
import {
  ADVISOR_TIMER_START_TIMEOUT_MS,
  AdvisorTimerError,
  readAdvisorTimerLogLatestSkip,
  startAdvisorTimer,
  type AdvisorTimerLatestSkipV1,
} from '../../effects/board/advisor-timer';
import { readAutopilotState, readLastBoardDispatchAt, startAutopilot, stopAutopilot } from '../../effects/board/autopilot-store';
import { BoardCollectError, readLocalRepositoryId } from '../../effects/board/collect';
import { readParkedItems } from '../../effects/board/post';
import { advisorTimerHostPorts } from '../../effects/terminal/herdr-core';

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

  const autopilot = new Command('autopilot')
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
          if (!(timerError instanceof AdvisorTimerError || timerError instanceof BoardCollectError)) throw timerError;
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
