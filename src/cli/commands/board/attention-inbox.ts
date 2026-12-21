import { readFileSync } from 'fs';
import { Worker } from 'node:worker_threads';
import { AutopilotError } from '../../../core/board/autopilot';
import type { AttentionQuotaPorts, AttentionSeatConfiguration } from '../../../effects/board/attention-inbox/seat-quota';
import { readQuotaReport } from '../../../effects/board/quota';
import { readSeatsConfiguration, type SeatsConfiguration } from '../../../effects/board/seats-dispatch/seats-configuration';
import { AttentionWatchError, serviceTerminalRepository, type AttentionWindowReview } from '../../../effects/board/attention-inbox/attention-watch';
import { assertSupervisorLauncher } from '../../../effects/board/supervisor-start';
import { attachAttentionWatch } from '../../../effects/board/supervisor-watch';
import type { AttentionHostPortsV1 } from '../../../core/board/attention-inbox/attention-delivery';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { BoardCollectError } from '../../../effects/board/collect-gh';
import { BoardPostFieldsError, BoardPostRoundtripError, BoardPostSupersedesError } from '../../../core/board/attention-inbox/post';
import { TriageApplyValidationError } from '../../../core/board/attention-inbox/triage-apply';
import { readTriageManifestFile, runTriageApply, type TriageApplyPorts, type TriageApplyResultV1 } from '../../../effects/board/attention-inbox/triage-apply';
import { delegateLockedReview, runReview, type ReviewInput, type ReviewLaunch, type ReviewObserver, type ReviewResultV1 } from '../../../effects/board/acceptance-gate/review';
import { readScopeCosign } from '../../../effects/review/cosign-scope';
import { seatLaunch } from '../seats';
import { withOsc7577WatchLifecycle } from '../../../effects/terminal/osc7577';
import { type BoardOptions, parentNumber } from './board-snapshot';
import type { ReviewStartThreadData, ReviewStartThreadMessage } from './review-start-thread';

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
): void {
  try {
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
