import { readFileSync } from 'fs';
import { AutopilotError, isAutopilotEnabled } from '../../../core/board/autopilot';
import {
  autopilotStatePath,
  isAdvisorSeatInReset,
  readAutopilotStateAtPath,
  readAutopilotStateIfGitRepo,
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
import { createAttentionEngineRunner } from '../../../effects/board/attention-inbox/attention-engine';
import {
  AttentionWatchError,
  attentionLogPath,
  attentionQuotaWatcher,
  attentionReviewCollector,
  runAttentionWindow,
  serviceTerminalRepository,
  type AttentionWindowReview,
} from '../../../effects/board/attention-inbox/attention-watch';
import type { AdvisorTimerHostPortsV1, AttentionHostPortsV1, AttentionSentV1 } from '../../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1, BoardReapHostPortsV1, BoardV1 } from '../../../core/board/board-contract';
import { BoardSourceError } from '../../../core/board/source';
import { collectBoardThroughAsync } from '../../../effects/board/collect';
import { BoardCollectError, runGhText, type GhCallResult } from '../../../effects/board/collect-gh';
import { createKeyedSources } from '../../../effects/board/board-snapshot/keyed-sources';
import { collectBoardParentsWithRepository } from '../../../effects/board/board-snapshot/parents';
import { createOwnerQuestionDefaultRunner, gitHubOwnerQuestionDefaultPorts } from '../../../effects/board/attention-inbox/owner-question-defaults';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError } from '../../../core/board/attention-inbox/post';
import { TriageApplyValidationError } from '../../../core/board/attention-inbox/triage-apply';
import { readDefaultGitHubRepository, readTriageManifestFile, runTriageApply, type TriageApplyPorts, type TriageApplyResultV1 } from '../../../effects/board/attention-inbox/triage-apply';
import { runReview, type ReviewInput, type ReviewLaunch } from '../../../effects/board/acceptance-gate/review';
import { publishSeatReceipt, readSeatReceipt } from '../../../effects/review/review-collect';
import { agyReviewSource } from '../../../effects/board/agy-review-session';
import { ReviewPublishError } from '../../../effects/review/review-publish';
import { runBoardMerge } from '../../../effects/board/acceptance-gate/merge';
import { OwnerInboxError, buildMergeOutcomeUnknownNotifyEvent, resolveConfiguredOwnerDigestTimes } from '../../../core/board/attention-inbox/owner-inbox';
import {
  createScheduledOwnerDigestRunner,
  isOwnerNotifyConfigured,
  type OwnerDigestNotify,
  type OwnerDigestResultV1,
  type ScheduledOwnerDigestRunnerInput,
} from '../../../effects/board/attention-inbox/owner-inbox';
import { seatLaunch } from '../seats';
import { runBoardReap } from '../../../effects/board/attention-inbox/reap';
import { recordLifecycleEvents } from '../../../effects/board/board-snapshot/lifecycle-index';
import { withOsc7577WatchLifecycle } from '../../../effects/terminal/osc7577';
import { type BoardOptions, parentNumber, closeoutEvents } from './board-snapshot';
import { BoardWriteSeatError, assertBoardWriteSeat, writeBoardWriteSeatRefusal } from './seats-dispatch';
import { closeoutPullRequest } from './acceptance-gate';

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

/** Review uses the locked board read from the same watcher window. */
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
export async function watchAttention(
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
            const result = await closeoutPullRequest({ repo_root: repoRoot, pr, host, fail_closed_on_ignored: true });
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
