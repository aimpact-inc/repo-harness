import { spawnSync } from 'node:child_process';
import {
  buildCapacitySnapshot,
  capacitySnapshotContentDigest,
  classifyCapacitySnapshot,
  decodeCapacityConfig,
  decodeCapacitySnapshotBody,
  encodeCapacitySnapshotBody,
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
import { GlobalConfigurationError, readGlobalConfiguration } from '../../configuration/global-configuration';
import { repoHarnessHome } from '../../repo-harness-home';
import { seatMailboxKey } from '../../seat-mailbox-key';
import { readCapacityHerdrObservation } from '../../terminal/herdr-board-ports';
import { GH_MAX_BUFFER_BYTES, type GhCallResult } from '../collect-gh';
import { mailboxExecutionSlotReader, mailboxNeverRan, unboundExecutionSlotReader } from '../execution-slots';
import { mailboxClientRequest } from '../mailbox-client';
import { readQuotaReport } from '../quota';
import { collectSeatPoolProbes, readSeatsConfigurationWithProbes, type SeatsConfiguration } from './seats-configuration';

const CAPACITY_GH_TIMEOUT_MS = 30_000;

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
