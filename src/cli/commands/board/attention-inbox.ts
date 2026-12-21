import { readFileSync } from 'fs';
import { Worker } from 'node:worker_threads';
import { AutopilotError } from '../../../core/board/autopilot';
import {
  autopilotStatePath,
  isAdvisorSeatInReset,
  readAutopilotStateAtPath,
  recordAutopilotAdvisorTick,
} from '../../../effects/board/seats-dispatch/autopilot-store';
import { advisorTimerTerminalRepository, runAdvisorTimerCycle } from '../../../effects/board/attention-inbox/advisor-timer';
import { createAdvisorTimerEventSpoolSubscriber } from '../../../effects/board/attention-inbox/advisor-timer-events';
import { advisorTimerLogPath } from '../../../effects/board/attention-inbox/advisor-timer-log';
import { AdvisorTimerError, type AdvisorTimerIssueEventSubscriber } from '../../../effects/board/attention-inbox/advisor-timer-shared';
import { advisorTimerTicker } from '../../../effects/board/attention-inbox/advisor-timer-ticker';
import type { AttentionQuotaPorts, AttentionSeatConfiguration } from '../../../effects/board/attention-inbox/attention-autopilot';
import {
  createScheduledCapacitySnapshotRunner,
  type ScheduledCapacitySnapshotOutcome,
  type ScheduledCapacitySnapshotRunnerOptions,
} from '../../../effects/board/seats-dispatch/capacity';
import { CapacityError } from '../../../core/board/seats-dispatch/capacity';
import { readQuotaReport } from '../../../effects/board/quota';
import { readSeatsConfiguration, type SeatsConfiguration } from '../../../effects/board/seats-dispatch/seats-configuration';
import { AttentionWatchError, serviceTerminalRepository, type AttentionWindowReview } from '../../../effects/board/attention-inbox/attention-watch';
import { assertSupervisorLauncher } from '../../../effects/board/supervisor-start';
import { attachAttentionWatch } from '../../../effects/board/supervisor-watch';
import type { AdvisorTimerHostPortsV1, AttentionHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { BoardSourceError } from '../../../core/board/source';
import { BoardCollectError, type GhCallResult } from '../../../effects/board/collect-gh';
import { collectBoardParentsWithRepository } from '../../../effects/board/board-snapshot/parents';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError } from '../../../core/board/attention-inbox/post';
import { TriageApplyValidationError } from '../../../core/board/attention-inbox/triage-apply';
import { readDefaultGitHubRepository, readTriageManifestFile, runTriageApply, type TriageApplyPorts, type TriageApplyResultV1 } from '../../../effects/board/attention-inbox/triage-apply';
import { delegateLockedReview, runReview, type ReviewInput, type ReviewLaunch, type ReviewObserver, type ReviewResultV1 } from '../../../effects/board/acceptance-gate/review';
import { readScopeCosign } from '../../../effects/review/cosign-scope';
import { OwnerInboxError, resolveConfiguredOwnerDigestTimes } from '../../../core/board/attention-inbox/owner-inbox';
import {
  createScheduledOwnerDigestRunner,
  isOwnerNotifyConfigured,
  type OwnerDigestNotify,
  type OwnerDigestResultV1,
  type ScheduledOwnerDigestRunnerInput,
} from '../../../effects/board/attention-inbox/owner-inbox';
import { seatLaunch } from '../seats';
import { withOsc7577WatchLifecycle } from '../../../effects/terminal/osc7577';
import { type BoardOptions, parentNumber } from './board-snapshot';
import type { ReviewStartThreadData, ReviewStartThreadMessage } from './review-start-thread';
import { BoardWriteSeatError, assertBoardWriteSeat, writeBoardWriteSeatRefusal } from './seats-dispatch';

export interface AttentionOptions extends BoardOptions {
  readonly watch?: boolean;
  readonly deliver?: boolean;
  readonly review?: boolean;
}

export interface PostOptions extends BoardOptions {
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

export interface TriageCheckOptions extends BoardOptions {
  readonly manifest: string;
}

export interface TriageApplyOptions extends TriageCheckOptions {
  readonly dryRun?: boolean;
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

export function postFields(kind: string, options: PostOptions): Readonly<Record<string, unknown>> {
  const hasShorthand = options.park !== undefined
    || options.reason !== undefined
    || options.recommendation !== undefined
    || options.default !== undefined
    || options.deadline !== undefined
    || options.after !== undefined;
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
      return {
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
      return {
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
    return readFieldsFile(options.fieldsFile);
  }
}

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

export function runTriageCommand(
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

export function liveReviewLaunch(env: NodeJS.ProcessEnv): ReviewLaunch {
  return (seat, labels, cwd, route, probes) => seatLaunch(seat, labels, env, cwd, route, { probes });
}

/** Run one review start in its own thread, with `env` as its whole process environment. The caller keeps the review lock until this settles. */
function runReviewStartThread(data: ReviewStartThreadData, env: NodeJS.ProcessEnv, observe: ReviewObserver): Promise<ReviewResultV1> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./review-start-thread.ts', import.meta.url), { workerData: data, env });
    worker.on('message', (message: ReviewStartThreadMessage) => {
      if (message.kind === 'event') observe(message.event);
      else if (message.kind === 'finished') resolve(message.result);
      else reject(Object.assign(new Error(message.message), { name: message.name }));
    });
    worker.once('error', reject);
    // A start can stop between its marker and its tab, so this keeps the marker, as `launch_unknown` does.
    worker.once('exit', () => reject(new Error('launch_unknown: the review start thread ended without a result. Check the start markers and hc ls before a retry')));
  });
}

/**
 * Review uses the locked board read from the same watcher window. Its provider calls wait synchronously, and the
 * Supervisor answers every mailbox on this event loop, so a live start runs in a thread that opens its own live host.
 * Injected functions cannot cross to a thread; a caller that replaces a process boundary runs the same start here.
 */
export function reviewRunner(
  options: Pick<AttentionOptions, 'deliver'>,
  parent: number,
  host: BoardHostPortsV1,
  overrides: Pick<ReviewInput, 'repo_root'> & Partial<Pick<ReviewInput, 'launch' | 'gh_bin' | 'timeout_ms' | 'gh_runner' | 'readiness' | 'archctx' | 'now' | 'env' | 'ports'>>,
): AttentionWindowReview {
  if (options.deliver !== true) throw new AttentionWatchError('--review needs --deliver');
  const { repo_root, gh_bin, timeout_ms, env = process.env, launch, gh_runner, ports } = overrides;
  if (launch === undefined && gh_runner === undefined && ports === undefined) {
    return async (observe, lockedBoard) => runReviewStartThread({
      delegated: delegateLockedReview(lockedBoard, parent), parent, repo_root, gh_bin, timeout_ms,
    }, env, observe);
  }
  return (observe, lockedBoard) => runReview({
    ...overrides,
    readScopeCosign,
    parent,
    host,
    dry_run: false,
    observe,
    locked_board: lockedBoard,
    launch: launch ?? liveReviewLaunch(env),
  });
}

/** Keep the labelled terminal and its resume registration for doctor and review publication. */
export async function watchAttention(options: AttentionOptions, attentionHost: AttentionHostPortsV1, cliEntry: string): Promise<void> {
  assertSupervisorLauncher(process.env);
  const parent = parentNumber(options);
  if (options.review && !options.deliver) throw new AttentionWatchError('--review needs --deliver');
  const repositoryId = serviceTerminalRepository(parent, attentionHost);
  const repo_root = process.cwd();
  await withOsc7577WatchLifecycle({ cwd: repo_root }, signal => attachAttentionWatch({
    parent, repo_root, repository_id: String(repositoryId), terminal: process.env.HC_TERMINAL_ID!,
    deliver: options.deliver === true, review: options.review === true,
  }, cliEntry, process.env, signal));
}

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

/** A failed capacity snapshot must not stop the resident timer. */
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

export function liveAttentionQuotaPorts(env: NodeJS.ProcessEnv = process.env): AttentionQuotaPorts {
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

/** The loop continues after transient board, quota and state errors. */
export async function watchAdvisorTimer(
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
