import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  ADVISORY_MAX_PER_SUBJECT_DIGEST,
  isAdvisoryId,
  isAdvisoryObserverModel,
  isAdvisoryPath,
  type AdvisoryDependency,
} from '../../core/board/advisory';
import {
  ADVISORY_SNAPSHOT_MAX_WAIT_MS,
  ADVISORY_SNAPSHOT_QUIET_MS,
  computeAdvisorySnapshotDigest,
  createAdvisorySnapshotScheduler,
  type AdvisorySnapshotFile,
} from '../../core/board/advisory-snapshot';
import {
  ShadowAdvisoryError,
  buildShadowAdvisoryObserverPrompt,
  extractRelativeModuleCandidatePaths,
  formatShadowAdvisoryErrorDetail,
  parseShadowAdvisoryObserverOutput,
  shouldObserveShadowAdvisoryPath,
  type ParsedShadowAdvisoryItem,
} from '../../core/board/shadow-advisory-config';
import { isRecord } from '../../core/evidence/is-record';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { isPathInside } from '../path-containment';
import { mailboxClientRequestAsync } from './mailbox-client';
import { runCodexReadonlyExec } from './seats-catalog';
import { readShadowAdvisoryConfig } from './shadow-advisory-store';
import { isSeatContext, readSupervisorKey } from './supervisor-start';
import { captureConsistentWorktreeSnapshot, readWorktreeAdvisoryDigests } from './worktree-snapshot';

const OPEN_NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const MAX_SPEC_BYTES = 32 * 1024;
const MAX_TARGET_BYTES = 64 * 1024;
const MAX_DEP_BYTES = 16 * 1024;
const MAX_TARGETS_PER_RUN = 4;
const MAX_DEPS_PER_RUN = 4;
const DEFAULT_POLL_MS = 1_500;
const DEFAULT_TTL_MS = 300_000;
const DEFAULT_OBSERVER_TIMEOUT_MS = 90_000;
export const DEFAULT_MAX_CONSECUTIVE_OBSERVER_FAILURES = 3;

export interface RunShadowAdvisoryObserverInput {
  readonly worktreeRoot: string;
  readonly repositoryId: string;
  readonly assignmentId: string;
  readonly specPath?: string;
  readonly observerModel?: string;
  readonly watch?: boolean;
  readonly pollMs?: number;
  readonly quietMs?: number;
  readonly maxWaitMs?: number;
  readonly ttlMs?: number;
  readonly maxRuns?: number;
  readonly maxConsecutiveFailures?: number;
  readonly observerTimeoutMs?: number;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface ShadowAdvisoryObserverInvocation {
  readonly worktreeRoot: string;
  readonly observerModel: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface ShadowAdvisoryObserverPorts {
  readonly invokeObserver?: (input: ShadowAdvisoryObserverInvocation) => Promise<string>;
  readonly captureSnapshot?: typeof captureConsistentWorktreeSnapshot;
}

export interface ShadowAdvisoryObserverRunSummary {
  readonly ok: true;
  readonly status: 'disabled' | 'completed' | 'assignment_closed' | 'aborted';
  readonly worktree_root: string;
  readonly observer_model: string;
  readonly runs: number;
  readonly failed_runs: number;
  readonly skipped_unchanged: number;
  readonly submitted: number;
  readonly deduplicated: number;
  readonly last_error: string | null;
}

function readSafeUtf8File(rootReal: string, relPath: string, maxBytes: number): string | null {
  if (!isAdvisoryPath(relPath)) return null;
  const absPath = resolve(rootReal, relPath);
  if (!isPathInside(rootReal, absPath)) return null;
  let fd: number;
  try {
    fd = openSync(absPath, OPEN_NOFOLLOW_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function readOptionalSpecText(worktreeRoot: string, specPath?: string): string | null {
  if (specPath !== undefined) {
    if (!isAbsolute(specPath) || specPath.includes('\0')) {
      throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'spec path must be an absolute path');
    }
    try {
      const stat = lstatSync(specPath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SPEC_BYTES) return null;
      return readFileSync(specPath, 'utf8');
    } catch {
      return null;
    }
  }
  const dispatchDir = join(worktreeRoot, '.repo-harness', 'dispatch-input');
  try {
    const dirStat = lstatSync(dispatchDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const firstMd = readdirSync(dispatchDir).filter(name => name.endsWith('.md')).sort()[0];
    if (!firstMd) return null;
    const full = join(dispatchDir, firstMd);
    const fileStat = lstatSync(full);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_SPEC_BYTES) return null;
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

async function defaultInvokeObserver(input: ShadowAdvisoryObserverInvocation): Promise<string> {
  try {
    return await runCodexReadonlyExec({
      model: input.observerModel,
      cwd: input.worktreeRoot,
      prompt: input.prompt,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) {
      throw new DOMException('observer aborted', 'AbortError');
    }
    throw new ShadowAdvisoryError('shadow_advisory_observer_failed', error instanceof Error ? error.message : String(error));
  }
}

function waitMs(durationMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolveWait => {
    if (signal?.aborted) {
      resolveWait();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveWait();
    }, durationMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolveWait();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runShadowAdvisoryObserver(
  input: RunShadowAdvisoryObserverInput,
  ports: ShadowAdvisoryObserverPorts = {},
): Promise<ShadowAdvisoryObserverRunSummary> {
  const env = input.env ?? process.env;
  if (isSeatContext(env)) {
    throw new ShadowAdvisoryError('shadow_advisory_caller_forbidden', 'bound seats cannot run the shadow advisory observer');
  }
  if (!isAdvisoryId(input.repositoryId) || !isAdvisoryId(input.assignmentId)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'repository_id and assignment_id must be valid identifiers');
  }
  const maxConsecutiveFailures = input.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_OBSERVER_FAILURES;
  if (!Number.isSafeInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'maxConsecutiveFailures must be a positive integer');
  }
  let worktreeRoot: string;
  try {
    worktreeRoot = realpathSync(input.worktreeRoot);
    if (!lstatSync(worktreeRoot).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'worktree root must be an existing directory');
  }

  const stateRead = readShadowAdvisoryConfig(worktreeRoot);
  const observerModel = input.observerModel ?? stateRead.config.observer_model;
  if (!isAdvisoryObserverModel(observerModel)) {
    throw new ShadowAdvisoryError('shadow_advisory_invalid_option', 'observer model is invalid');
  }
  let runs = 0;
  let failedRuns = 0;
  let consecutiveFailures = 0;
  let skippedUnchanged = 0;
  let submitted = 0;
  let deduplicated = 0;
  let lastError: string | null = null;
  const buildSummary = (
    status: ShadowAdvisoryObserverRunSummary['status'],
  ): ShadowAdvisoryObserverRunSummary => ({
    ok: true,
    status,
    worktree_root: worktreeRoot,
    observer_model: observerModel,
    runs,
    failed_runs: failedRuns,
    skipped_unchanged: skippedUnchanged,
    submitted,
    deduplicated,
    last_error: lastError,
  });
  if (!stateRead.config.enabled && input.force !== true) {
    return buildSummary('disabled');
  }

  const supervisorKey = readSupervisorKey(env);
  if (supervisorKey === null) {
    throw new ShadowAdvisoryError('shadow_advisory_observer_failed', 'supervisor_key_unreadable');
  }

  const invokeObserver = ports.invokeObserver ?? defaultInvokeObserver;
  const captureSnapshot = ports.captureSnapshot ?? captureConsistentWorktreeSnapshot;
  const specText = readOptionalSpecText(worktreeRoot, input.specPath);
  const pollMs = input.pollMs ?? DEFAULT_POLL_MS;
  const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
  const observerTimeoutMs = input.observerTimeoutMs ?? DEFAULT_OBSERVER_TIMEOUT_MS;
  const scheduler = createAdvisorySnapshotScheduler<{
    readonly aggregate_digest: string;
    readonly base_sha: string;
    readonly files: readonly AdvisorySnapshotFile[];
  }>({
    quietMs: input.quietMs ?? ADVISORY_SNAPSHOT_QUIET_MS,
    maxWaitMs: input.maxWaitMs ?? ADVISORY_SNAPSHOT_MAX_WAIT_MS,
    includePath: path => shouldObserveShadowAdvisoryPath(path, stateRead.config),
  });

  let lastSeenAggregate: string | null = null;
  let firstDispatched = false;
  let hasRemainingBatch = false;
  let assignmentClosed = false;

  const analyzeTargets = async (
    baseSha: string,
    targets: readonly { path: string; content: string; content_digest: string }[],
  ): Promise<void> => {
    const targetPaths = new Set(targets.map(target => target.path));
    const depCandidates = new Set<string>();
    for (const target of targets) {
      for (const candidate of extractRelativeModuleCandidatePaths(target.path, target.content)) {
        if (!targetPaths.has(candidate)) depCandidates.add(candidate);
      }
    }
    const candidateList = [...depCandidates];
    const depDigests = candidateList.length > 0 ? (readWorktreeAdvisoryDigests(worktreeRoot, candidateList) ?? {}) : {};
    const dependencies: AdvisoryDependency[] = [];
    const dependencyTexts: Array<{ path: string; content: string }> = [];
    for (const path of candidateList) {
      const digest = depDigests[path];
      if (typeof digest !== 'string') continue;
      dependencies.push({ path, content_digest: digest });
      if (dependencyTexts.length < MAX_DEPS_PER_RUN) {
        const content = readSafeUtf8File(worktreeRoot, path, MAX_DEP_BYTES);
        if (content !== null && sha256Prefixed(content) === digest) {
          dependencyTexts.push({ path, content });
        }
      }
    }

    const prompt = buildShadowAdvisoryObserverPrompt({
      specText,
      targets: targets.map(target => ({ path: target.path, content: target.content })),
      dependencies: dependencyTexts,
      maxItemsPerFile: ADVISORY_MAX_PER_SUBJECT_DIGEST,
    });

    if (input.signal?.aborted) {
      throw new DOMException('observer aborted', 'AbortError');
    }
    let stdout: string;
    try {
      stdout = await invokeObserver({
        worktreeRoot,
        observerModel,
        prompt,
        timeoutMs: observerTimeoutMs,
        signal: input.signal,
      });
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw new DOMException('observer aborted', 'AbortError');
      }
      if (error instanceof ShadowAdvisoryError) throw error;
      throw new ShadowAdvisoryError('shadow_advisory_observer_failed', error instanceof Error ? error.message : String(error));
    }
    if (input.signal?.aborted) {
      throw new DOMException('observer aborted', 'AbortError');
    }

    const items: ParsedShadowAdvisoryItem[] = parseShadowAdvisoryObserverOutput(
      stdout,
      targetPaths,
      ADVISORY_MAX_PER_SUBJECT_DIGEST,
    );
    const targetDigestByPath = new Map(targets.map(target => [target.path, target.content_digest]));
    for (const item of items) {
      if (input.signal?.aborted) {
        throw new DOMException('observer aborted', 'AbortError');
      }
      const contentDigest = targetDigestByPath.get(item.path);
      if (!contentDigest) continue;
      const response = await mailboxClientRequestAsync(env, supervisorKey, {
        op: 'submit_advisory',
        advisory_id: randomUUID(),
        repository_id: input.repositoryId,
        assignment_id: input.assignmentId,
        observer_model: observerModel,
        kind: item.kind,
        subject: {
          base_sha: baseSha,
          path: item.path,
          content_digest: contentDigest,
          hunk_digest: sha256Prefixed(`${item.path}:${item.kind}:${item.invariant}:${item.trigger}`),
          dependencies,
        },
        invariant: item.invariant,
        trigger: item.trigger,
        expected: item.expected,
        observed: item.observed,
        ttl_ms: ttlMs,
      });
      if (!response.ok) {
        if (response.error === 'mail_scope_denied' || response.error === 'mail_assignment_not_current') {
          assignmentClosed = true;
          runs += 1;
          return;
        }
        throw new ShadowAdvisoryError('shadow_advisory_observer_failed', `submit_advisory failed: ${response.error}`);
      }
      submitted += 1;
      if (isRecord(response.result) && response.result.deduplicated === true) deduplicated += 1;
    }
    runs += 1;
  };

  const runCycle = async (snap: {
    readonly aggregate_digest: string;
    readonly base_sha: string;
    readonly files: readonly AdvisorySnapshotFile[];
  }): Promise<boolean> => {
    const changed = scheduler.changedFiles(snap);
    if (changed.length === 0) {
      const skipped = scheduler.enqueue(snap);
      if (skipped.status === 'skipped_unchanged') skippedUnchanged += 1;
      return false;
    }

    const changedPaths = new Set(changed.map(file => file.path));
    const readableTargets: Array<{ path: string; content: string; content_digest: string }> = [];
    for (const file of changed) {
      if (readableTargets.length >= MAX_TARGETS_PER_RUN) break;
      if (file.content_digest === null) continue;
      const content = readSafeUtf8File(worktreeRoot, file.path, MAX_TARGET_BYTES);
      if (content === null || sha256Prefixed(content) !== file.content_digest) continue;
      readableTargets.push({ path: file.path, content, content_digest: file.content_digest });
    }
    if (readableTargets.length === 0) return false;

    const analyzedPaths = new Set(readableTargets.map(target => target.path));
    const batchFiles = snap.files.filter(file => !changedPaths.has(file.path) || analyzedPaths.has(file.path));
    const batchSnap = {
      aggregate_digest: computeAdvisorySnapshotDigest(batchFiles),
      base_sha: snap.base_sha,
      files: batchFiles,
    };
    const enq = scheduler.enqueue(batchSnap);
    if (enq.status === 'skipped_unchanged') {
      skippedUnchanged += 1;
      return false;
    }
    if (enq.status !== 'dispatch') return false;
    let outcome: 'completed' | 'failed' = 'failed';
    try {
      await analyzeTargets(enq.dispatch.base_sha, readableTargets);
      outcome = 'completed';
      consecutiveFailures = 0;
    } finally {
      scheduler.completeInFlight(outcome);
    }
    return scheduler.changedFiles(snap).length > 0;
  };

  const dispatchWatchCycle = async (snap: {
    readonly aggregate_digest: string;
    readonly base_sha: string;
    readonly files: readonly AdvisorySnapshotFile[];
  }): Promise<boolean> => {
    try {
      hasRemainingBatch = await runCycle(snap);
      return true;
    } catch (error) {
      if (isAbortError(error) || input.signal?.aborted) {
        throw new DOMException('observer aborted', 'AbortError');
      }
      if (!(error instanceof ShadowAdvisoryError) || error.code !== 'shadow_advisory_observer_failed') {
        throw error;
      }
      failedRuns += 1;
      consecutiveFailures += 1;
      lastError = formatShadowAdvisoryErrorDetail(error.message) ?? error.code;
      hasRemainingBatch = false;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        throw new ShadowAdvisoryError(
          'shadow_advisory_observer_failed',
          `observer failed ${String(consecutiveFailures)} consecutive times: ${lastError}`,
        );
      }
      scheduler.recordChange(Date.now());
      return false;
    }
  };

  try {
    if (input.watch !== true) {
      if (input.signal?.aborted) return buildSummary('aborted');
      const snap = captureSnapshot(worktreeRoot);
      if (snap.status !== 'captured') {
        throw new ShadowAdvisoryError('shadow_advisory_observer_failed', `worktree snapshot inconsistent: ${snap.reason}`);
      }
      if (snap.files.length > 0) {
        await runCycle(snap);
      }
      return buildSummary(input.signal?.aborted ? 'aborted' : assignmentClosed ? 'assignment_closed' : 'completed');
    }

    for (;;) {
      if (input.signal?.aborted) return buildSummary('aborted');
      if (assignmentClosed || (input.maxRuns !== undefined && runs >= input.maxRuns)) {
        return buildSummary(assignmentClosed ? 'assignment_closed' : 'completed');
      }
      const snap = captureSnapshot(worktreeRoot);
      if (snap.status === 'captured') {
        const nowMs = Date.now();
        if (lastSeenAggregate === null && snap.files.length === 0) {
          lastSeenAggregate = snap.aggregate_digest;
        } else if (snap.aggregate_digest !== lastSeenAggregate) {
          lastSeenAggregate = snap.aggregate_digest;
          scheduler.recordChange(nowMs);
        }
        const hasChangedTargets = scheduler.changedFiles(snap).length > 0;
        if (!firstDispatched && hasChangedTargets) {
          firstDispatched = true;
          scheduler.flush(nowMs);
          if (await dispatchWatchCycle(snap)) continue;
        } else if (hasRemainingBatch) {
          if (await dispatchWatchCycle(snap)) continue;
        } else if (scheduler.pollDue(nowMs) !== null) {
          if (await dispatchWatchCycle(snap)) continue;
        }
      }
      await waitMs(pollMs, input.signal);
    }
  } catch (error) {
    if (isAbortError(error)) return buildSummary('aborted');
    throw error;
  }
}
