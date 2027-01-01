import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildCapacitySnapshot,
  CAPACITY_PUBLISH_INTERVAL_MS,
  capacitySnapshotContentDigest,
  classifyCapacitySnapshot,
  decodeCapacityConfig,
  decodeCapacitySnapshotBody,
  encodeCapacitySnapshotBody,
  isValidIsoUtc,
  shouldSkipUnchangedCapacitySnapshot,
  CapacityError,
  type CapacityConfigV1,
  type CapacityHerdrObservationInput,
  type CapacityPublishResultV1,
  type CapacityReadResultV1,
  type CapacitySnapshotV1,
} from '../../../core/board/seats-dispatch/capacity';
import { GITHUB_REPOSITORY } from '../../../core/board/github-repository';
import { executionSlotState, type ExecutionSlotReader, type ExecutionSlotsRead } from '../../../core/board/seats-dispatch/execution-slots';
import type { QuotaReport } from '../../../core/board/seats-dispatch/quota';
import type { SeatPoolProbe } from '../../../core/board/seats-dispatch/seat-pool';
import { seatHostId, type SeatsConfigV1 } from '../../../core/board/seats-settings';
import { isRecord } from '../../../core/evidence/is-record';
import { publishFileByRename, retryWindowsSharingRace } from '../../atomic-append';
import { GlobalConfigurationError, readGlobalConfiguration } from '../../configuration/global-configuration';
import { acquireExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { repoHarnessHome, requireHome } from '../../repo-harness-home';
import { seatMailboxKey } from '../../seat-mailbox-key';
import { readCapacityHerdrObservation } from '../../terminal/herdr-board-ports';
import { GH_MAX_BUFFER_BYTES, type GhCallResult } from '../collect-gh';
import { mailboxExecutionSlotReader, mailboxNeverRan, unboundExecutionSlotReader } from '../execution-slots';
import { mailboxClientRequest } from '../mailbox-client';
import { readQuotaReport } from '../quota';
import { collectSeatPoolProbes, readSeatsConfigurationWithProbes, type SeatsConfiguration } from './seats-configuration';

const CAPACITY_GH_TIMEOUT_MS = 30_000;
const CAPACITY_PUBLISH_STATE_PROTOCOL = 'repo-harness.capacity-publish-state.v1' as const;
const CAPACITY_PUBLISH_STATE_PATH = ['.repo-harness', 'capacity', 'publish-state.json'] as const;
const CAPACITY_PUBLISH_STATE_FILE_LIMIT = 16 * 1024;
const CAPACITY_RETRY_BACKOFF_MS = 5 * 60_000;

export type CapacityGhRunner = (args: readonly string[], stdin?: string) => GhCallResult | Promise<GhCallResult>;

export interface CapacityGhInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly gh_bin?: string;
  readonly timeout_ms?: number;
  readonly gh_runner?: CapacityGhRunner;
}

export interface CapacityCollectPorts {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Shared quota TTL cache reader (defaults to `readQuotaReport` from PR #3980). */
  readonly read_quota?: (
    env: NodeJS.ProcessEnv,
    exhaustedAtOrAboveUsed: number,
    options: { readonly now?: () => number; readonly maxAgeMs?: number; readonly seatsConfiguration?: SeatsConfiguration },
  ) => Promise<QuotaReport>;
  /** Override maxAgeMs passed to `readQuotaReport` (defaults to shared `QUOTA_CACHE_TTL_MS`). */
  readonly quota_max_age_ms?: number;
  readonly read_seats?: (env: NodeJS.ProcessEnv) => {
    readonly seats: SeatsConfigV1;
    readonly enabled_runtimes: readonly string[];
  };
  readonly collect_runtime_probes?: (env: NodeJS.ProcessEnv, includeAgy: boolean) => readonly SeatPoolProbe[];
  readonly read_herdr?: (env: NodeJS.ProcessEnv, allowedMachineAliases: readonly string[]) => CapacityHerdrObservationInput | null;
  /** The mailbox leases of one repository; a local worker that they cannot place leaves `free_slots` unknown. */
  readonly read_execution_slots?: ExecutionSlotReader;
  /** Supplied only by a verified managed-machine cap; never default to the issue-flow window. */
  readonly worker_slot_limit?: number;
}

export interface ReadCapacitySnapshotOptions extends CapacityGhInput {
  readonly repository?: string;
  readonly issue?: number;
  readonly now?: () => number;
}

export interface PublishCapacitySnapshotOptions extends CapacityGhInput, CapacityCollectPorts {
  readonly dry_run?: boolean;
  readonly force?: boolean;
  readonly next_check_in_ms?: number;
}

export type ScheduledCapacitySnapshotOutcome =
  | CapacityPublishResultV1
  | { readonly outcome: 'not_configured' }
  | { readonly outcome: 'skipped_not_due' };

export interface ScheduledCapacitySnapshotRunnerOptions extends CapacityGhInput, CapacityCollectPorts {
  readonly interval_ms?: number;
  readonly retry_backoff_ms?: number;
  readonly on_result?: (result: ScheduledCapacitySnapshotOutcome) => void;
  /** Runs a due publish after the checks that need no lock and no GitHub call. The Supervisor gives a thread. */
  readonly run_due?: (at: Date) => Promise<ScheduledCapacitySnapshotOutcome>;
}

interface CapacityPublishStateV1 {
  readonly protocol: typeof CAPACITY_PUBLISH_STATE_PROTOCOL;
  readonly repository: string;
  readonly issue: number;
  readonly last_checked_at: string;
  readonly last_published_at: string | null;
  readonly last_content_sha256: string | null;
}

/** Read and strictly validate the `capacity` section of `~/.repo-harness/config.json`. */
export function readCapacityConfiguration(env: NodeJS.ProcessEnv = process.env): CapacityConfigV1 {
  let document: ReturnType<typeof readGlobalConfiguration>;
  try {
    document = readGlobalConfiguration(env);
  } catch (error) {
    if (error instanceof GlobalConfigurationError) {
      throw new CapacityError('capacity_config_invalid', error.message);
    }
    throw new CapacityError('capacity_config_invalid', 'The repo-harness configuration file is not a valid JSON object.');
  }
  return decodeCapacityConfig(document.config.capacity);
}

function requireConfiguredTarget(
  config: CapacityConfigV1,
  override?: { readonly repository?: string; readonly issue?: number },
): { readonly repository: string; readonly issue: number } {
  const rawRepository = override?.repository ?? config.repository;
  const rawIssue = override?.issue ?? config.issue;
  if (rawRepository === null || rawRepository === undefined || rawIssue === null || rawIssue === undefined) {
    throw new CapacityError(
      'capacity_target_unset',
      'Capacity snapshot target is not configured. Set capacity.repository ("owner/repo") and capacity.issue (positive integer) in ~/.repo-harness/config.json.',
    );
  }
  const repository = rawRepository.trim();
  if (!GITHUB_REPOSITORY.test(repository)) {
    throw new CapacityError('capacity_config_invalid', 'capacity.repository must be a GitHub owner/repo string.');
  }
  if (!Number.isSafeInteger(rawIssue) || rawIssue < 1) {
    throw new CapacityError('capacity_config_invalid', 'capacity.issue must be a positive integer.');
  }
  return { repository, issue: rawIssue };
}

async function runCapacityGhJson(
  input: CapacityGhInput,
  args: readonly string[],
  stdin?: string,
  failureCode: 'capacity_github_failed' | 'capacity_visibility_check_failed' = 'capacity_github_failed',
): Promise<unknown> {
  const env = input.env ?? process.env;
  let result: GhCallResult;
  if (input.gh_runner !== undefined) {
    result = await input.gh_runner(args, stdin);
  } else {
    const ghBin = input.gh_bin ?? env.REPO_HARNESS_GH_BIN ?? 'gh';
    const spawned = spawnSync(ghBin, [...args], {
      env: { ...env, GH_HOST: 'github.com' },
      encoding: 'utf8',
      input: stdin,
      timeout: input.timeout_ms ?? CAPACITY_GH_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GH_MAX_BUFFER_BYTES,
    });
    result = {
      status: spawned.status,
      stdout: spawned.stdout ?? '',
      stderr: spawned.stderr ?? '',
      signal: spawned.signal,
      error: spawned.error,
    };
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? result.error?.message ?? '').trim().slice(0, 300) || `exit ${result.status}`;
    throw new CapacityError(failureCode, `gh ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new CapacityError(failureCode, `gh ${args.slice(0, 2).join(' ')} returned invalid JSON.`);
  }
}

/**
 * Verify target repository visibility over GitHub REST before every write (#3976).
 * Never caches visibility; fails closed whenever `private !== true`, `visibility !== 'private'`,
 * `full_name` redirects to a different repository, or GitHub cannot be read.
 */
export async function assertPrivateCapacityRepository(
  repository: string,
  input: CapacityGhInput = {},
): Promise<void> {
  const response = await runCapacityGhJson(
    input,
    ['api', '--hostname', 'github.com', `repos/${repository}`],
    undefined,
    'capacity_visibility_check_failed',
  );
  if (!isRecord(response) || typeof response.full_name !== 'string' || typeof response.visibility !== 'string') {
    throw new CapacityError(
      'capacity_visibility_check_failed',
      `Refused to publish capacity snapshot: visibility response for ${repository} is invalid.`,
    );
  }
  if (response.full_name.toLowerCase() !== repository.toLowerCase()) {
    throw new CapacityError(
      'capacity_visibility_check_failed',
      `Refused to publish capacity snapshot: repository ${repository} resolved to a different repository.`,
    );
  }
  if (response.private !== true || response.visibility !== 'private') {
    throw new CapacityError(
      'capacity_public_repo_refused',
      `Refused to publish capacity snapshot: target repository ${repository} is not private.`,
    );
  }
}

async function readIssueBodyRest(
  repository: string,
  issue: number,
  input: CapacityGhInput,
): Promise<string> {
  const response = await runCapacityGhJson(
    input,
    ['api', '--hostname', 'github.com', `repos/${repository}/issues/${issue}`],
  );
  if (!isRecord(response)) {
    throw new CapacityError('capacity_github_failed', `GitHub REST returned an invalid issue object for ${repository}#${issue}.`);
  }
  if (response.pull_request !== undefined) {
    throw new CapacityError('capacity_target_not_issue', `Target ${repository}#${issue} is a pull request, not an issue.`);
  }
  if (response.body === null) return '';
  if (typeof response.body !== 'string') {
    throw new CapacityError('capacity_github_failed', `GitHub REST returned a non-string body for ${repository}#${issue}.`);
  }
  return response.body;
}

/**
 * Read the fixed capacity snapshot issue over GitHub REST (`rh capacity show`, cloud and local)
 * using the exact same allowlist decoder, classifying snapshots older than 2 hours as `unknown`.
 */
export async function readCapacitySnapshot(options: ReadCapacitySnapshotOptions = {}): Promise<CapacityReadResultV1> {
  const env = options.env ?? process.env;
  const nowMs = (options.now ?? Date.now)();
  const hasBothOverrides = options.repository !== undefined && options.issue !== undefined;
  const config = hasBothOverrides
    ? decodeCapacityConfig(undefined)
    : readCapacityConfiguration(env);
  const { repository, issue } = requireConfiguredTarget(config, {
    repository: options.repository,
    issue: options.issue,
  });
  const body = await readIssueBodyRest(repository, issue, options);
  const snapshot = decodeCapacitySnapshotBody(body);
  return classifyCapacitySnapshot(snapshot, repository, issue, nowMs);
}

function capacitySlotReader(env: NodeJS.ProcessEnv): ExecutionSlotReader | undefined {
  if (mailboxNeverRan(env)) return undefined;
  const key = seatMailboxKey();
  if (key === null) return unboundExecutionSlotReader(env);
  const clientEnv = { REPO_HARNESS_HOME: repoHarnessHome(env) };
  return mailboxExecutionSlotReader(clientEnv, request => mailboxClientRequest(clientEnv, key, request));
}

function withWorkerSlots(
  observation: CapacityHerdrObservationInput | null,
  env: NodeJS.ProcessEnv,
  override?: ExecutionSlotReader,
): CapacityHerdrObservationInput | null {
  if (observation === null || !observation.workers.some(worker => worker.machine === null)) return observation;
  const readSlots = override ?? capacitySlotReader(env);
  if (readSlots === undefined) return observation;
  const reads = new Map<string, ExecutionSlotsRead>();
  const slotsOf = (repositoryId: string): ExecutionSlotsRead => {
    const read = reads.get(repositoryId) ?? readSlots(repositoryId);
    reads.set(repositoryId, read);
    return read;
  };
  return {
    ...observation,
    workers: observation.workers.map((worker) => {
      if (worker.machine !== null) return worker;
      const { address, repository_id } = worker;
      return {
        ...worker,
        execution_slot: !address || !repository_id
          ? 'unknown'
          : executionSlotState(slotsOf(repository_id), repository_id, address),
      };
    }),
  };
}

/**
 * Collect capacity from the shared quota cache, seat pool probes, Herdr metadata and local execution slots.
 */
export async function collectLocalCapacitySnapshot(
  config: CapacityConfigV1,
  ports: CapacityCollectPorts = {},
): Promise<CapacitySnapshotV1> {
  const env = ports.env ?? process.env;
  const now = ports.now ?? Date.now;
  const nowMs = now();
  let seats: SeatsConfigV1;
  let enabled_runtimes: readonly string[];
  let probes: readonly SeatPoolProbe[];
  let seatsConfiguration: SeatsConfiguration | undefined;
  if (ports.read_seats === undefined) {
    const loaded = readSeatsConfigurationWithProbes(env, {
      ...(ports.collect_runtime_probes === undefined ? {} : { collectProbes: ports.collect_runtime_probes }),
    });
    seatsConfiguration = loaded.configuration;
    ({ seats, enabled_runtimes } = loaded.configuration);
    probes = loaded.probes;
  } else {
    ({ seats, enabled_runtimes } = ports.read_seats(env));
    const includeAgy = enabled_runtimes.includes(seatHostId('agy'));
    probes = (ports.collect_runtime_probes ?? collectSeatPoolProbes)(env, includeAgy);
  }
  const quotaReader = ports.read_quota ?? readQuotaReport;
  const quota = await quotaReader(
    env,
    seats.routing.exhausted_at_or_above_used,
    {
      now: () => nowMs,
      ...(ports.quota_max_age_ms === undefined ? {} : { maxAgeMs: ports.quota_max_age_ms }),
      ...(seatsConfiguration === undefined ? {} : { seatsConfiguration }),
    },
  );
  const herdr = ports.read_herdr !== undefined
    ? ports.read_herdr(env, config.allowed_machine_aliases)
    : readCapacityHerdrObservation({ env }, config.allowed_machine_aliases);

  return buildCapacitySnapshot({
    observed_at: new Date(nowMs).toISOString(),
    quota,
    probes,
    seats,
    config,
    herdr: withWorkerSlots(herdr, env, ports.read_execution_slots),
    worker_slot_limit: ports.worker_slot_limit,
  });
}

/**
 * Publish one `repo-harness.capacity.v1` snapshot to the configured private control repository.
 * Fails closed when config is unset or target repository visibility is not private (checked before every write).
 * Skips the PATCH when snapshot content is unchanged and inside the refresh horizon.
 */
export async function publishCapacitySnapshot(
  options: PublishCapacitySnapshotOptions = {},
): Promise<CapacityPublishResultV1> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const config = readCapacityConfiguration(env);
  const { repository, issue } = requireConfiguredTarget(config);

  // Check repository visibility before every write; never assume or cache private status.
  await assertPrivateCapacityRepository(repository, options);

  const snapshot = await collectLocalCapacitySnapshot(config, {
    ...options,
    env,
    now: () => nowMs,
  });
  const contentSha256 = capacitySnapshotContentDigest(snapshot);

  const existingBody = await readIssueBodyRest(repository, issue, options);
  let existing: CapacitySnapshotV1 | null = null;
  if (existingBody !== '') {
    try {
      existing = decodeCapacitySnapshotBody(existingBody);
    } catch (error) {
      if (!(error instanceof CapacityError && error.code === 'capacity_snapshot_invalid')) throw error;
      throw new CapacityError(
        'capacity_snapshot_invalid',
        `Refused to replace ${repository}#${issue}. The issue body must be empty or contain a valid capacity snapshot.`,
      );
    }
  }

  if (shouldSkipUnchangedCapacitySnapshot(existing, snapshot, nowMs, options.force === true, options.next_check_in_ms)) {
    return Object.freeze({
      outcome: 'skipped_unchanged',
      repository,
      issue,
      observed_at: existing!.observed_at,
      content_sha256: contentSha256,
      snapshot: existing!,
    });
  }

  const body = encodeCapacitySnapshotBody(snapshot);
  if (options.dry_run === true) {
    return Object.freeze({
      outcome: 'dry_run',
      repository,
      issue,
      observed_at: snapshot.observed_at,
      content_sha256: contentSha256,
      snapshot,
      body,
    });
  }

  await runCapacityGhJson(
    options,
    ['api', '--hostname', 'github.com', '--method', 'PATCH', `repos/${repository}/issues/${issue}`, '--input', '-'],
    JSON.stringify({ body }),
  );

  return Object.freeze({
    outcome: 'published',
    repository,
    issue,
    observed_at: snapshot.observed_at,
    content_sha256: contentSha256,
    snapshot,
  });
}

export function capacityPublishStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(requireHome(env), ...CAPACITY_PUBLISH_STATE_PATH);
}

function checkPublishStateDirectories(path: string, create: boolean): void {
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    if (create) {
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!lstatSync(directory).isDirectory()) throw new Error('capacity_state_invalid_path');
  }
}

function decodePublishState(value: unknown): CapacityPublishStateV1 {
  if (!isRecord(value) || value.protocol !== CAPACITY_PUBLISH_STATE_PROTOCOL) {
    throw new Error('capacity_state_invalid');
  }
  if (typeof value.repository !== 'string' || !GITHUB_REPOSITORY.test(value.repository)) {
    throw new Error('capacity_state_invalid');
  }
  if (typeof value.issue !== 'number' || !Number.isSafeInteger(value.issue) || value.issue < 1) {
    throw new Error('capacity_state_invalid');
  }
  if (!isValidIsoUtc(value.last_checked_at)) {
    throw new Error('capacity_state_invalid');
  }
  if (value.last_published_at !== null && !isValidIsoUtc(value.last_published_at)) {
    throw new Error('capacity_state_invalid');
  }
  if (value.last_content_sha256 !== null && (typeof value.last_content_sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(value.last_content_sha256))) {
    throw new Error('capacity_state_invalid');
  }
  return Object.freeze({
    protocol: CAPACITY_PUBLISH_STATE_PROTOCOL,
    repository: value.repository,
    issue: value.issue,
    last_checked_at: value.last_checked_at,
    last_published_at: value.last_published_at,
    last_content_sha256: value.last_content_sha256,
  });
}

function readPublishStateFile(path: string): CapacityPublishStateV1 {
  if (!lstatSync(path).isFile()) throw new Error('capacity_state_invalid_path');
  const fd = retryWindowsSharingRace(() =>
    openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > CAPACITY_PUBLISH_STATE_FILE_LIMIT) {
      throw new Error('capacity_state_invalid_path');
    }
    return decodePublishState(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

function readPublishState(env: NodeJS.ProcessEnv): CapacityPublishStateV1 | null {
  try {
    const path = capacityPublishStatePath(env);
    checkPublishStateDirectories(path, false);
    return readPublishStateFile(path);
  } catch {
    return null;
  }
}

function writePublishState(state: CapacityPublishStateV1, path: string): void {
  checkPublishStateDirectories(path, false);
  try {
    readPublishStateFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  publishFileByRename(path, Buffer.from(`${JSON.stringify(state)}\n`), `${path}.tmp-${randomUUID()}`);
}

function isPublishDue(
  state: CapacityPublishStateV1 | null,
  repository: string,
  issue: number,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (state === null || state.repository !== repository || state.issue !== issue) return true;
  const elapsed = nowMs - Date.parse(state.last_checked_at);
  return !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= intervalMs;
}

/** Publish under the owner-global lock, unless another process of this home published in the interval. */
async function publishDueCapacitySnapshot(
  options: ScheduledCapacitySnapshotRunnerOptions,
  env: NodeJS.ProcessEnv,
  { repository, issue }: { readonly repository: string; readonly issue: number },
  nowMs: number,
  intervalMs: number,
): Promise<ScheduledCapacitySnapshotOutcome> {
  const statePath = capacityPublishStatePath(env);
  checkPublishStateDirectories(statePath, true);
  const lock = acquireExclusiveDirectoryLock(
    realpathSync(dirname(statePath)),
    'publish.lock',
    { reclaimStaleOwner: true },
  );
  try {
    lock.assertOwned();
    const current = readPublishState(env);
    if (!isPublishDue(current, repository, issue, nowMs, intervalMs)) return { outcome: 'skipped_not_due' };
    const published = await publishCapacitySnapshot({
      ...options,
      env,
      now: () => nowMs,
      dry_run: false,
      next_check_in_ms: intervalMs,
    });
    const nextState: CapacityPublishStateV1 = {
      protocol: CAPACITY_PUBLISH_STATE_PROTOCOL,
      repository,
      issue,
      last_checked_at: new Date(nowMs).toISOString(),
      last_published_at: published.outcome === 'published'
        ? published.observed_at
        : (current?.last_published_at ?? published.observed_at),
      last_content_sha256: published.content_sha256,
    };
    try {
      lock.assertOwned();
      writePublishState(nextState, statePath);
    } catch {
      // Preserve unowned files/symlinks without failing a successful snapshot publish.
    }
    return published;
  } finally {
    lock.release();
  }
}

/**
 * Hourly snapshot runner of this host for the Supervisor clock.
 * Coordinates through one owner-global state file and exclusive lock under `~/.repo-harness/capacity/`,
 * so the processes of one home publish at most once per hour.
 * Returns `{ outcome: 'not_configured' }` cleanly when `capacity.repository` / `capacity.issue` is unset.
 */
export function createScheduledCapacitySnapshotRunner(
  options: ScheduledCapacitySnapshotRunnerOptions = {},
): (at: Date) => Promise<ScheduledCapacitySnapshotOutcome> {
  const env = options.env ?? process.env;
  const intervalMs = Math.max(1, options.interval_ms ?? CAPACITY_PUBLISH_INTERVAL_MS);
  const retryBackoffMs = Math.max(0, options.retry_backoff_ms ?? CAPACITY_RETRY_BACKOFF_MS);
  let retryAfterMs = 0;
  let retryTarget: string | null = null;

  return async (at: Date): Promise<ScheduledCapacitySnapshotOutcome> => {
    const nowMs = at.getTime();
    let config: CapacityConfigV1;
    try {
      config = readCapacityConfiguration(env);
    } catch (error) {
      retryTarget = null;
      retryAfterMs = nowMs + intervalMs;
      throw error;
    }
    if (config.repository === null || config.issue === null) {
      retryTarget = null;
      retryAfterMs = 0;
      const result: ScheduledCapacitySnapshotOutcome = { outcome: 'not_configured' };
      options.on_result?.(result);
      return result;
    }
    const { repository, issue } = config;
    const targetKey = `${repository}#${issue}`;
    if (retryTarget === targetKey && nowMs < retryAfterMs) {
      const result: ScheduledCapacitySnapshotOutcome = { outcome: 'skipped_not_due' };
      options.on_result?.(result);
      return result;
    }
    const precheck = readPublishState(env);
    if (!isPublishDue(precheck, repository, issue, nowMs, intervalMs)) {
      const result: ScheduledCapacitySnapshotOutcome = { outcome: 'skipped_not_due' };
      options.on_result?.(result);
      return result;
    }

    let lockedOutcome: ScheduledCapacitySnapshotOutcome;
    try {
      lockedOutcome = options.run_due !== undefined
        ? await options.run_due(at)
        : await publishDueCapacitySnapshot(options, env, { repository, issue }, nowMs, intervalMs);
      retryTarget = null;
      retryAfterMs = 0;
    } catch (error) {
      const permanent = error instanceof CapacityError
        && (error.code === 'capacity_public_repo_refused' || error.code === 'capacity_config_invalid');
      retryTarget = targetKey;
      retryAfterMs = nowMs + (permanent ? intervalMs : retryBackoffMs);
      throw error;
    }

    options.on_result?.(lockedOutcome);
    return lockedOutcome;
  };
}
