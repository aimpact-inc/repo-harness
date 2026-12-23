import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { bodyLinks, type BoardHostPortsV1, type BoardV1 } from '../../../core/board/board-contract';
import { readMergeHold, type BoardMergeHoldV1 } from '../../../core/board/merge-hold';
import {
  OWNER_DIGEST_EVENT_KIND,
  OWNER_DIGEST_LOCK_RELATIVE_PATH,
  OWNER_DIGEST_STATE_PROTOCOL,
  OWNER_DIGEST_STATE_RELATIVE_PATH,
  OWNER_INBOX_PROTOCOL,
  OwnerInboxError,
  assertOwnerDigestNowAllowed,
  buildOwnerDigestWebhookData,
  classifyBoardBlockedContext,
  decodeOwnerDigestState,
  defaultOwnerDigestState,
  dueDigestSlot,
  formatOwnerInboxDigest,
  mergeNotifyChannelProgress,
  notifyContentSha256,
  notifyEventRepositoryName,
  projectOwnerInbox,
  recordOwnerDigestPartialState,
  recordOwnerDigestSentState,
  resolveConfiguredOwnerDigestTimes,
  reusableSentChunks,
  type BlockedBoardContextV1,
  type OwnerDigestStateV1,
  type OwnerInboxBoardInputV1,
  type OwnerInboxV1,
} from '../../../core/board/attention-inbox/owner-inbox';
import type { BoardParentsV1 } from '../../../core/board/board-snapshot/parents';
import { BoardSourceError, githubRemoteRepository, type BoardCommentPageV1 } from '../../../core/board/source';
import type { NotifyChannel } from '../../../core/decision/notify-relay-record';
import { isRecord } from '../../../core/evidence/is-record';
import { publishFileByRename } from '../../atomic-append';
import { resolveGitCommonDirectory, resolveGitCommonDirectoryAsync } from '../../git/common-directory';
import { acquireExclusiveDirectoryLock } from '../../locking/exclusive-directory-lock';
import { readRegisteredRepoHarnessRepos } from '../../repo-registry';
import { readNotifyConfig } from '../../terminal/notify-read';
import { collectBoard, type BoardCollectInput } from '../collect';
import { BoardCollectError, readGhJson, type GhCallResult } from '../collect-gh';
import { readIssueComments, readLocalRepositoryId } from '../github-reads';
import { seatBranch } from '../board-snapshot/collect-seat-observations';
import { BoardParentsError, collectBoardParentsWithRepository } from '../board-snapshot/parents';

export const OWNER_DIGEST_KIND = 'repo-harness.owner-digest' as const;
export const OWNER_DIGEST_RETRY_BACKOFF_MS = 5 * 60_000;
const BLOCKED_CLASSIFY_TIMEOUT_MS = 4_000;

export interface OwnerNotifyDeliveryV1 {
  readonly status: 'sent' | 'failed' | 'not_configured';
  readonly succeeded_channels: readonly NotifyChannel[];
  readonly failed_channels: readonly NotifyChannel[];
  readonly channel_chunks_sent?: Readonly<Partial<Record<NotifyChannel, number>>>;
  readonly channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  readonly channel_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

/** Core notify port for owner digests and urgent producers; composition root (`src/cli/index.ts`) supplies `postNotifyEventDetailed` when `peer-runtime` is selected. */
export type OwnerDigestNotify = (
  env: NodeJS.ProcessEnv,
  event: {
    readonly repository: string | null;
    readonly kind: string;
    readonly data: Record<string, unknown>;
    readonly text: string;
    readonly skip_channels?: readonly NotifyChannel[];
    readonly skip_chunks?: Readonly<Partial<Record<NotifyChannel, number>>>;
    readonly skip_channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
    readonly skip_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
  },
) => Promise<OwnerNotifyDeliveryV1>;

export interface OwnerDigestStateReadV1 {
  readonly path: string;
  readonly exists: boolean;
  readonly state: OwnerDigestStateV1;
}

export interface OwnerInboxCollectInput {
  readonly repo_root: string;
  /** Refuses a checkout that now reads a different repository. */
  readonly repository_id?: number;
  readonly host: BoardHostPortsV1;
  readonly gh_bin?: string;
  readonly timeout_ms?: number;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  readonly readiness?: BoardCollectInput['readiness'];
  readonly archctx?: BoardCollectInput['archctx'];
  readonly now?: () => Date;
  /** Effect seam for tests: override open-parent discovery. */
  readonly collect_parents?: () => BoardParentsV1;
  /** Effect seam for tests: override single-parent board collection. */
  readonly collect_board?: (parent: number, repository: string) => BoardV1;
  /** Effect seam for tests: override comment reads for a thread number. */
  readonly read_comments?: (repository: string, number: number) => BoardCommentPageV1;
}

export interface OwnerDigestRunInput extends OwnerInboxCollectInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly times?: readonly string[];
  readonly at?: Date;
  /** Wall-clock reference used to refuse future local dates on live `--now` sends; defaults to `input.now ?? () => new Date()`. */
  readonly real_now?: () => Date;
  readonly dry_run?: boolean;
  readonly notify?: OwnerDigestNotify;
  /** Optional cheap notify-config precheck before `readInbox()` on live sends; returning `false` yields `not_configured` with zero GitHub reads. */
  readonly is_notify_configured?: (env: NodeJS.ProcessEnv) => boolean;
  /** Effect seam for tests: provide an already-collected inbox directly. */
  readonly collect_inbox?: () => OwnerInboxV1 | Promise<OwnerInboxV1>;
  /** Runs a due digest after the checks that need no lock and no GitHub read. The Supervisor gives a thread. */
  readonly run_due?: (at: Date) => Promise<OwnerDigestResultV1>;
}

/** True when a local notify config file exists (malformed configs return true so delivery surfaces `failed`). */
export function isOwnerNotifyConfigured(env: NodeJS.ProcessEnv): boolean {
  try {
    return readNotifyConfig(env) !== null;
  } catch {
    return true;
  }
}

export type OwnerDigestOutcome =
  | 'sent'
  | 'dry_run'
  | 'skipped_not_due'
  | 'skipped_empty'
  | 'not_configured'
  | 'failed';

export interface OwnerDigestResultV1 {
  readonly protocol: typeof OWNER_INBOX_PROTOCOL;
  readonly kind: typeof OWNER_DIGEST_KIND;
  readonly outcome: OwnerDigestOutcome;
  readonly slot: string | null;
  readonly times: readonly [string, string];
  readonly state_path: string;
  readonly last_sent_slot: string | null;
  readonly item_count: number;
  readonly text: string | null;
  readonly inbox: OwnerInboxV1 | null;
}

function assertSafeLocalPath(target: string): void {
  const dir = dirname(target);
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) {
    throw new OwnerInboxError('owner_inbox_store_failed', `owner digest state directory is not a regular directory: ${dir}`);
  }
  const fileStat = lstatSync(target, { throwIfNoEntry: false });
  if (fileStat !== undefined && (!fileStat.isFile() || fileStat.isSymbolicLink())) {
    throw new OwnerInboxError('owner_inbox_store_failed', `owner digest state path is not a regular file: ${target}`);
  }
}

function commonDirFailure(repoRoot: string, error: unknown): OwnerInboxError {
  return new OwnerInboxError(
    'owner_inbox_store_failed',
    `cannot resolve git common directory for ${repoRoot}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

function resolveCommonDir(repoRoot: string): string {
  try {
    return resolveGitCommonDirectory(repoRoot);
  } catch (error) {
    throw commonDirFailure(repoRoot, error);
  }
}

/** Local per-repository path: `<git-common-dir>/repo-harness/owner-digest-state.json`. */
export function ownerDigestStatePath(repoRoot: string): string {
  return join(resolveCommonDir(repoRoot), OWNER_DIGEST_STATE_RELATIVE_PATH);
}

/** Read and strictly validate the owner digest state file; missing file returns default empty state. */
export function readOwnerDigestStateAtPath(path: string): OwnerDigestStateReadV1 {
  assertSafeLocalPath(path);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { path, exists: false, state: defaultOwnerDigestState() };
    }
    throw new OwnerInboxError(
      'owner_inbox_store_failed',
      `failed to read owner digest state at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OwnerInboxError('owner_inbox_invalid_state', `owner digest state at ${path} is not valid JSON`);
  }
  return { path, exists: true, state: decodeOwnerDigestState(parsed) };
}

export function readOwnerDigestState(repoRoot: string): OwnerDigestStateReadV1 {
  return readOwnerDigestStateAtPath(ownerDigestStatePath(repoRoot));
}

function writeOwnerDigestStateAtomically(target: string, state: OwnerDigestStateV1): void {
  assertSafeLocalPath(target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  publishFileByRename(target, Buffer.from(`${JSON.stringify(state, null, 2)}\n`, 'utf8'), temporary);
}

function threadNumbersToRead(board: BoardV1): number[] {
  const numbers = new Set<number>([board.parent.number]);
  for (const item of board.items) {
    if (item.state === 'open') numbers.add(item.number);
  }
  for (const pr of board.pull_requests) {
    if (pr.state === 'open') numbers.add(pr.number);
  }
  return [...numbers].sort((left, right) => left - right);
}

/**
 * Read-only owner inbox collector across all open batch parents.
 * Reuses `collectBoardParentsWithRepository` and `collectBoard`, then fetches thread comments for open parents,
 * open child issues, and open linked PRs so active holds, parks, and `repo-harness release set go`
 * records are always projected from GitHub comments even when no merge hold exists.
 */
export async function collectOwnerInbox(input: OwnerInboxCollectInput): Promise<OwnerInboxV1> {
  const now = input.now ?? (() => new Date());
  const observedAt = now().toISOString();
  const readParents = (): BoardParentsV1 => {
    const { repository_id, parents } = collectBoardParentsWithRepository({
      repo_root: input.repo_root,
      host: input.host,
      gh_runner: input.gh_runner
        ? (args) => {
            const res = input.gh_runner!(args);
            return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
          }
        : undefined,
      now,
    });
    if (input.repository_id !== undefined && repository_id !== input.repository_id) {
      throw new OwnerInboxError('owner_inbox_read_failed', `the checkout of repository ${input.repository_id} now reads ${parents.repository}`);
    }
    return parents;
  };
  try {
    const parentsDoc = input.collect_parents ? input.collect_parents() : readParents();
    const commentCache = new Map<number, BoardCommentPageV1>();
    const readThread = (repository: string, number: number): BoardCommentPageV1 => {
      const cached = commentCache.get(number);
      if (cached !== undefined) return cached;
      const page = input.read_comments
        ? input.read_comments(repository, number)
        : readIssueComments(input, repository, number);
      commentCache.set(number, page);
      return page;
    };
    const boards: OwnerInboxBoardInputV1[] = [];
    for (const parentEntry of parentsDoc.parents) {
      const board = input.collect_board
        ? input.collect_board(parentEntry.number, parentsDoc.repository)
        : await collectBoard({
            repo_root: input.repo_root,
            repository: parentsDoc.repository,
            parent: parentEntry.number,
            gh_bin: input.gh_bin,
            timeout_ms: input.timeout_ms,
            gh_runner: input.gh_runner,
            readiness: input.readiness,
            archctx: input.archctx,
            host: input.host,
            now,
          });
      if (board.parent.state !== 'open') continue;
      const comments = new Map<number, BoardCommentPageV1>();
      for (const number of threadNumbersToRead(board)) {
        comments.set(number, readThread(board.repository, number));
      }
      boards.push({ board, comments });
    }
    return projectOwnerInbox({
      observed_at: observedAt,
      repository: parentsDoc.repository,
      boards,
    });
  } catch (error) {
    if (error instanceof OwnerInboxError) throw error;
    if (error instanceof BoardParentsError || error instanceof BoardCollectError || error instanceof BoardSourceError) {
      throw new OwnerInboxError('owner_inbox_read_failed', error.message);
    }
    throw error;
  }
}

/**
 * Evaluate and optionally send the scheduled owner inbox digest.
 * Checks `dueDigestSlot` against `<git-common-dir>/repo-harness/owner-digest-state.json`,
 * forbids future local dates on live sends, sends via `notify` (`postNotifyEventDetailed`) ONLY when due
 * and non-empty, persists partially succeeded channels without advancing `last_sent_slot` on partial failures,
 * and advances `last_sent_slot` only after every selected channel succeeds.
 */
export async function runOwnerInboxDigest(input: OwnerDigestRunInput): Promise<OwnerDigestResultV1> {
  const effectiveEnv = input.env ?? process.env;
  const times = resolveConfiguredOwnerDigestTimes(input.times, effectiveEnv);
  const realNow = (input.real_now ?? input.now ?? (() => new Date()))();
  const effectiveNow = input.at ?? realNow;
  assertOwnerDigestNowAllowed(effectiveNow, realNow, input.dry_run === true);
  const commonDir = await resolveGitCommonDirectoryAsync(input.repo_root, undefined, undefined, input.env)
    .catch(error => { throw commonDirFailure(input.repo_root, error); });
  const statePath = join(commonDir, OWNER_DIGEST_STATE_RELATIVE_PATH);
  const readInbox = async (): Promise<OwnerInboxV1> => (
    input.collect_inbox
      ? input.collect_inbox()
      : collectOwnerInbox({ ...input, now: () => effectiveNow })
  );

  const makeResult = (
    outcome: OwnerDigestOutcome,
    slot: string | null,
    inbox: OwnerInboxV1 | null,
    text: string | null,
    lastSentSlot: string | null,
  ): OwnerDigestResultV1 => Object.freeze({
    protocol: OWNER_INBOX_PROTOCOL,
    kind: OWNER_DIGEST_KIND,
    outcome,
    slot,
    times,
    state_path: statePath,
    last_sent_slot: lastSentSlot,
    item_count: inbox?.items.length ?? 0,
    text,
    inbox,
  });

  const evaluate = async (locked: { readonly assertOwned: () => void } | null): Promise<OwnerDigestResultV1> => {
    const current = readOwnerDigestStateAtPath(statePath);
    const slot = dueDigestSlot(effectiveNow, times, current.state.last_sent_slot);
    if (slot === null) return makeResult('skipped_not_due', null, null, null, current.state.last_sent_slot);
    if (input.dry_run !== true && (input.notify === undefined || input.is_notify_configured?.(effectiveEnv) === false)) {
      return makeResult('not_configured', slot, null, null, current.state.last_sent_slot);
    }
    const inbox = await readInbox();
    const text = formatOwnerInboxDigest(inbox);
    if (text === null) return makeResult('skipped_empty', slot, inbox, null, current.state.last_sent_slot);
    if (input.dry_run === true) return makeResult('dry_run', slot, inbox, text, current.state.last_sent_slot);
    const notify = input.notify!;
    const contentSha256 = notifyContentSha256(text);
    const pendingForSlot = current.state.pending_slot?.slot === slot ? current.state.pending_slot : null;
    const alreadySent = pendingForSlot?.sent_channels ?? [];
    const alreadyChunks = reusableSentChunks(pendingForSlot?.sent_chunks, pendingForSlot?.content_sha256, contentSha256);
    const alreadyTargets = pendingForSlot?.channel_targets;
    const alreadyChunksSha = alreadyChunks === undefined ? undefined : pendingForSlot?.chunk_sequence_sha256;
    const delivery = await notify(effectiveEnv, {
      repository: notifyEventRepositoryName(inbox.repository),
      kind: OWNER_DIGEST_EVENT_KIND,
      data: buildOwnerDigestWebhookData(slot, inbox, text),
      text,
      ...(alreadySent.length > 0 ? { skip_channels: [...alreadySent] } : {}),
      ...(alreadyChunks !== undefined ? { skip_chunks: alreadyChunks } : {}),
      ...(alreadyTargets !== undefined && Object.keys(alreadyTargets).length > 0 ? { skip_channel_targets: alreadyTargets } : {}),
      ...(alreadyChunksSha !== undefined && Object.keys(alreadyChunksSha).length > 0 ? { skip_chunks_sha256: alreadyChunksSha } : {}),
    });
    if (delivery.status === 'not_configured') {
      return makeResult('not_configured', slot, inbox, text, current.state.last_sent_slot);
    }
    if (delivery.status === 'failed') {
      const merged = mergeNotifyChannelProgress(
        alreadySent,
        alreadyChunks,
        delivery.succeeded_channels,
        delivery.channel_chunks_sent,
        alreadyTargets,
        delivery.channel_targets,
        alreadyChunksSha,
        delivery.channel_chunks_sha256,
        delivery.failed_channels,
      );
      const hasProgress = merged.sent_channels.length > 0 || merged.sent_chunks !== undefined;
      const nextContentSha256 = merged.sent_chunks !== undefined ? contentSha256 : undefined;
      const changed = pendingForSlot === null
        || merged.sent_channels.length !== alreadySent.length
        || JSON.stringify(merged.sent_chunks ?? null) !== JSON.stringify(pendingForSlot.sent_chunks ?? null)
        || (nextContentSha256 ?? null) !== (pendingForSlot.content_sha256 ?? null)
        || JSON.stringify(merged.channel_targets ?? null) !== JSON.stringify(pendingForSlot.channel_targets ?? null)
        || JSON.stringify(merged.chunk_sequence_sha256 ?? null) !== JSON.stringify(pendingForSlot.chunk_sequence_sha256 ?? null);
      if (hasProgress && changed) {
        locked?.assertOwned();
        writeOwnerDigestStateAtomically(
          statePath,
          recordOwnerDigestPartialState(
            current.state,
            slot,
            merged.sent_channels,
            merged.sent_chunks,
            nextContentSha256,
            merged.channel_targets,
            merged.chunk_sequence_sha256,
          ),
        );
      } else if (!hasProgress && pendingForSlot !== null) {
        locked?.assertOwned();
        writeOwnerDigestStateAtomically(statePath, Object.freeze({
          protocol: OWNER_DIGEST_STATE_PROTOCOL,
          last_sent_slot: current.state.last_sent_slot,
          last_sent_at: current.state.last_sent_at,
        }));
      }
      return makeResult('failed', slot, inbox, text, current.state.last_sent_slot);
    }
    locked?.assertOwned();
    const next = recordOwnerDigestSentState(slot, effectiveNow);
    writeOwnerDigestStateAtomically(statePath, next);
    return makeResult('sent', slot, inbox, text, next.last_sent_slot);
  };

  if (input.dry_run === true) {
    return evaluate(null);
  }
  const precheck = readOwnerDigestStateAtPath(statePath);
  const precheckSlot = dueDigestSlot(effectiveNow, times, precheck.state.last_sent_slot);
  if (precheckSlot === null) {
    return makeResult('skipped_not_due', null, null, null, precheck.state.last_sent_slot);
  }
  if (input.notify === undefined || input.is_notify_configured?.(effectiveEnv) === false) {
    return makeResult('not_configured', precheckSlot, null, null, precheck.state.last_sent_slot);
  }
  if (input.run_due !== undefined) return input.run_due(effectiveNow);
  const lock = acquireExclusiveDirectoryLock(commonDir, OWNER_DIGEST_LOCK_RELATIVE_PATH);
  try {
    lock.assertOwned();
    return await evaluate(lock);
  } finally {
    lock.release();
  }
}

export interface ScheduledOwnerDigestRunnerInput extends Omit<OwnerDigestRunInput, 'times' | 'at' | 'real_now' | 'dry_run'> {
  /** Backoff (ms) before retrying a failed delivery or collection error inside the resident loop (default 5 min). */
  readonly retry_backoff_ms?: number;
  /** Optional observer for tests or logging. */
  readonly on_result?: (result: OwnerDigestResultV1) => void;
}

/**
 * Owner digest runner of one repository for the Supervisor clock.
 * Checks due local digest slots (`09:00`, `18:00` by default) on every cycle with zero GitHub calls
 * outside due windows or when notify is unconfigured, settles empty and unconfigured slots in memory
 * for the current slot without touching `owner-digest-state.json`, and retries failed deliveries or
 * thrown collection errors on a bounded backoff without repeating succeeded channels.
 */
export function createScheduledOwnerDigestRunner(
  input: ScheduledOwnerDigestRunnerInput,
): (at: Date) => Promise<OwnerDigestResultV1 | null> {
  const times = resolveConfiguredOwnerDigestTimes(undefined, input.env ?? process.env);
  const retryBackoffMs = Math.max(0, input.retry_backoff_ms ?? OWNER_DIGEST_RETRY_BACKOFF_MS);
  let settledSlot: string | null = null;
  let retrySlot: string | null = null;
  let retryAfterMs = 0;

  return async (at: Date): Promise<OwnerDigestResultV1 | null> => {
    const candidateSlot = dueDigestSlot(at, times, null);
    if (candidateSlot === null) return null;
    if (candidateSlot === settledSlot) return null;
    if (candidateSlot === retrySlot && at.getTime() < retryAfterMs) return null;
    let result: OwnerDigestResultV1;
    try {
      result = await runOwnerInboxDigest({
        ...input,
        times,
        at,
        real_now: () => at,
        dry_run: false,
      });
    } catch (error) {
      retrySlot = candidateSlot;
      retryAfterMs = at.getTime() + retryBackoffMs;
      throw error;
    }
    if (result.outcome === 'sent') {
      settledSlot = null;
      retrySlot = null;
      retryAfterMs = 0;
    } else if (result.outcome === 'skipped_empty' || result.outcome === 'not_configured') {
      settledSlot = result.slot;
      retrySlot = null;
      retryAfterMs = 0;
    } else if (result.outcome === 'failed') {
      retrySlot = result.slot;
      retryAfterMs = at.getTime() + retryBackoffMs;
    }
    input.on_result?.(result);
    return result;
  };
}

export interface BlockedTurnBoardClassifyPorts {
  readonly env?: NodeJS.ProcessEnv;
  readonly gh_bin?: string;
  readonly timeout_ms?: number;
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
  readonly resolve_repo_root?: (facts: { readonly cwd: string | null; readonly repository: string | null }) => string | null;
  readonly read_branch?: (cwd: string | null) => string | null;
  readonly resolve_open_pr?: (repoRoot: string, input: { readonly issue_number: number | null; readonly branch: string | null }) => number | null;
  readonly read_comments?: (repoRoot: string, number: number) => BoardCommentPageV1;
  readonly read_pr?: (repoRoot: string, prNumber: number) => {
    readonly head_sha: string | null;
    readonly files: readonly string[] | null;
    readonly labels: readonly string[];
    readonly linked_issues?: readonly number[];
  } | null;
  readonly read_issue_labels?: (repoRoot: string, issueNumber: number) => readonly string[];
  readonly read_issue_metadata?: (repoRoot: string, issueNumber: number) => {
    readonly state: 'open' | 'closed' | null;
    readonly labels: readonly string[];
  };
}

function positiveInteger(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9][0-9]*$/u.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const registeredRepoIdCache = new Map<string, string | null>();

function resolveRepoRootForBlockedTerminal(
  facts: { readonly cwd: string | null; readonly repository: string | null },
  env: NodeJS.ProcessEnv,
): string | null {
  if (facts.cwd !== null && existsSync(facts.cwd)) {
    try {
      if (statSync(facts.cwd).isDirectory()) return facts.cwd;
    } catch { /* fall through to registered repos */ }
  }
  if (facts.repository === null) return null;
  const repos = readRegisteredRepoHarnessRepos({ env });
  for (const repo of repos) {
    if (basename(repo.path) === facts.repository) return repo.path;
  }
  if (/^[1-9][0-9]*$/u.test(facts.repository)) {
    for (const repo of repos) {
      let repoId = registeredRepoIdCache.get(repo.path);
      if (repoId === undefined) {
        try {
          const resolved = readLocalRepositoryId(
            { repo_root: repo.path, timeout_ms: BLOCKED_CLASSIFY_TIMEOUT_MS },
            url => githubRemoteRepository(url) !== null,
          );
          repoId = resolved === null ? null : String(resolved);
        } catch {
          repoId = null;
        }
        registeredRepoIdCache.set(repo.path, repoId);
      }
      if (repoId === facts.repository) return repo.path;
    }
  }
  return null;
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const names: string[] = [];
  for (const entry of rawLabels) {
    if (typeof entry === 'string') names.push(entry);
    else if (isRecord(entry) && typeof entry.name === 'string') names.push(entry.name);
  }
  return names;
}

const MAX_LINKED_ISSUES_FOR_BLOCKED_CLASSIFY = 12;
const PR_API_REPO_PATTERN = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\//i;
const PR_HTML_REPO_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/[1-9][0-9]*(?:$|[/?#])/i;

function pullRequestRepositoryFullName(pr: Record<string, unknown>): string {
  if (isRecord(pr.base) && isRecord(pr.base.repo) && typeof pr.base.repo.full_name === 'string' && pr.base.repo.full_name.trim() !== '') {
    return pr.base.repo.full_name.trim();
  }
  if (typeof pr.url === 'string') {
    const apiMatch = PR_API_REPO_PATTERN.exec(pr.url.trim());
    if (apiMatch !== null) return apiMatch[1]!;
  }
  if (typeof pr.html_url === 'string') {
    const htmlMatch = PR_HTML_REPO_PATTERN.exec(pr.html_url.trim());
    if (htmlMatch !== null) return htmlMatch[1]!;
  }
  return '';
}

function defaultReadPullRequestMetadata(
  repoRoot: string,
  prNumber: number,
  ports: BlockedTurnBoardClassifyPorts,
): {
  readonly head_sha: string | null;
  readonly files: readonly string[] | null;
  readonly labels: readonly string[];
  readonly linked_issues: readonly number[];
} | null {
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const pr = readGhJson(ghInput, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/pulls/${prNumber}`]);
  if (!isRecord(pr)) return null;
  const head = isRecord(pr.head) && typeof pr.head.sha === 'string' ? pr.head.sha : null;
  const labels = extractLabelNames(pr.labels);
  const repoFullName = pullRequestRepositoryFullName(pr);
  const body = typeof pr.body === 'string' ? pr.body : '';
  const links = bodyLinks(repoFullName, body);
  const linked_issues = [...new Set([...links.closes, ...links.refs])];
  const changedFilesCount = typeof pr.changed_files === 'number' ? pr.changed_files : null;
  let files: string[] | null = null;
  try {
    const filePages = readGhJson(ghInput, ['api', '--hostname', 'github.com', '--paginate', '--slurp', `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100`]);
    if (Array.isArray(filePages) && filePages.every(Array.isArray)) {
      const paths = new Set<string>();
      const entries = filePages.flat();
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        if (typeof entry.filename === 'string' && entry.filename !== '') paths.add(entry.filename);
        if (typeof entry.previous_filename === 'string' && entry.previous_filename !== '') paths.add(entry.previous_filename);
      }
      if (changedFilesCount === null || entries.length >= changedFilesCount) {
        files = [...paths];
      }
    }
  } catch {
    files = null;
  }
  return { head_sha: head, files, labels, linked_issues };
}

function defaultResolveOpenPullRequest(
  repoRoot: string,
  input: { readonly issue_number: number | null; readonly branch: string | null },
  ports: BlockedTurnBoardClassifyPorts,
): number | null {
  const branch = input.branch !== null && input.branch !== '' && input.branch !== 'main' && input.branch !== 'master'
    ? input.branch
    : null;
  if (input.issue_number === null && branch === null) return null;
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const pages = readGhJson(ghInput, ['api', '--hostname', 'github.com', '--paginate', '--slurp', 'repos/{owner}/{repo}/pulls?state=open&per_page=100']);
  if (!Array.isArray(pages)) return null;
  const rawPrs = pages.every(Array.isArray) ? pages.flat() : pages;
  const both: number[] = [];
  const byBranch: number[] = [];
  const byIssue: number[] = [];
  for (const entry of rawPrs) {
    if (!isRecord(entry) || typeof entry.number !== 'number' || !Number.isSafeInteger(entry.number) || entry.number < 1) continue;
    const headRef = isRecord(entry.head) && typeof entry.head.ref === 'string' ? entry.head.ref : null;
    const headRepoFullName = isRecord(entry.head) && isRecord(entry.head.repo) && typeof entry.head.repo.full_name === 'string'
      ? entry.head.repo.full_name
      : null;
    const baseRef = isRecord(entry.base) && typeof entry.base.ref === 'string' ? entry.base.ref : null;
    const repoFullName = pullRequestRepositoryFullName(entry);
    const body = typeof entry.body === 'string' ? entry.body : '';
    const isSameRepoHead = headRepoFullName === null || repoFullName === '' || headRepoFullName.toLowerCase() === repoFullName.toLowerCase();
    const matchesBranch = branch !== null && isSameRepoHead && headRef === branch && headRef !== baseRef;
    let linksIssue = false;
    if (input.issue_number !== null) {
      const links = bodyLinks(repoFullName, body);
      linksIssue = links.closes.includes(input.issue_number) || links.refs.includes(input.issue_number);
    }
    if (matchesBranch && linksIssue) both.push(entry.number);
    else if (matchesBranch) byBranch.push(entry.number);
    else if (linksIssue) byIssue.push(entry.number);
  }
  const pick = (numbers: number[]): number | null => (numbers.length === 0 ? null : Math.max(...numbers));
  return pick(both) ?? pick(byBranch) ?? (branch !== null ? null : pick(byIssue));
}

function defaultReadIssueMetadata(
  repoRoot: string,
  issueNumber: number,
  ports: BlockedTurnBoardClassifyPorts,
): { readonly state: 'open' | 'closed' | null; readonly labels: readonly string[] } {
  const ghInput = { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner };
  const issue = readGhJson(ghInput, ['api', '--hostname', 'github.com', `repos/{owner}/{repo}/issues/${issueNumber}`]);
  if (!isRecord(issue)) return { state: null, labels: [] };
  const rawState = typeof issue.state === 'string' ? issue.state.trim().toLowerCase() : '';
  const state = rawState === 'open' || rawState === 'closed' ? rawState : null;
  return { state, labels: extractLabelNames(issue.labels) };
}

/**
 * Board-derived park / I1-I2 classifier for `agent.blocked` turns in `rh herdr notify relay` (#3819).
 * Reads real GitHub park holds, `touches:credentials` labels, and PR changed paths from the terminal's
 * `repo-harness.pr`, `repo-harness.issue`, `repo-harness.parent`, or numeric `repo-harness.task` labels.
 * When `repo-harness.pr` is absent, resolves the open board-linked PR from `issueNumber` and the worker
 * branch/cwd. Fails closed to `null` (Bot webhook only) when no board item is bound or GitHub cannot be read.
 */
export function classifyBlockedTurnFromBoard(
  facts: {
    readonly terminal: string;
    readonly cwd: string | null;
    readonly repository: string | null;
    readonly task: string | undefined;
    readonly labels: Readonly<Record<string, string | undefined>>;
    readonly blocked_kind: string | null;
  },
  ports: BlockedTurnBoardClassifyPorts = {},
): BlockedBoardContextV1 | null {
  let prNumber = positiveInteger(facts.labels['repo-harness.pr']);
  const issueNumber = positiveInteger(facts.labels['repo-harness.issue']) ?? positiveInteger(facts.task);
  const parentNumber = positiveInteger(facts.labels['repo-harness.parent']);
  if (prNumber === null && issueNumber === null && parentNumber === null) return null;

  const env = ports.env ?? process.env;
  const repoRoot = ports.resolve_repo_root
    ? ports.resolve_repo_root({ cwd: facts.cwd, repository: facts.repository })
    : resolveRepoRootForBlockedTerminal({ cwd: facts.cwd, repository: facts.repository }, env);
  if (repoRoot === null) return null;

  if (prNumber === null) {
    let branch: string | null = null;
    try {
      branch = ports.read_branch ? ports.read_branch(facts.cwd) : seatBranch(facts.cwd);
    } catch {
      branch = null;
    }
    try {
      prNumber = ports.resolve_open_pr
        ? ports.resolve_open_pr(repoRoot, { issue_number: issueNumber, branch })
        : defaultResolveOpenPullRequest(repoRoot, { issue_number: issueNumber, branch }, ports);
    } catch {
      prNumber = null;
    }
  }

  const readComments = (number: number): BoardCommentPageV1 | null => {
    try {
      return ports.read_comments
        ? ports.read_comments(repoRoot, number)
        : readIssueComments(
            { repo_root: repoRoot, gh_bin: ports.gh_bin, timeout_ms: ports.timeout_ms ?? BLOCKED_CLASSIFY_TIMEOUT_MS, gh_runner: ports.gh_runner },
            '{owner}/{repo}',
            number,
          );
    } catch {
      return null;
    }
  };

  let prHold = null;
  let prFiles: readonly string[] | null | undefined = undefined;
  let prLabels: readonly string[] | undefined = undefined;
  let linkedIssues: readonly number[] = [];
  if (prNumber !== null) {
    let meta: {
      readonly head_sha: string | null;
      readonly files: readonly string[] | null;
      readonly labels: readonly string[];
      readonly linked_issues?: readonly number[];
    } | null = null;
    try {
      meta = ports.read_pr ? ports.read_pr(repoRoot, prNumber) : defaultReadPullRequestMetadata(repoRoot, prNumber, ports);
    } catch {
      meta = null;
    }
    if (meta !== null) {
      prFiles = meta.files;
      prLabels = meta.labels;
      linkedIssues = meta.linked_issues ?? [];
    }
    const prComments = readComments(prNumber);
    if (prComments !== null) prHold = readMergeHold(prComments, false, meta?.head_sha ?? null);
  }

  const issueNumbers = [...new Set([
    ...(issueNumber === null ? [] : [issueNumber]),
    ...linkedIssues.filter(number => Number.isSafeInteger(number) && number > 0),
  ])].slice(0, MAX_LINKED_ISSUES_FOR_BLOCKED_CLASSIFY);
  const openIssueNumbers: number[] = [];
  const issueHolds: BoardMergeHoldV1[] = [];
  const issueLabels: string[] = [];
  for (const linkedIssueNumber of issueNumbers) {
    let issueState: 'open' | 'closed' | null = null;
    let labels: readonly string[] = [];
    try {
      if (ports.read_issue_metadata) {
        const meta = ports.read_issue_metadata(repoRoot, linkedIssueNumber);
        issueState = meta.state;
        labels = meta.labels;
      } else if (ports.read_issue_labels) {
        labels = ports.read_issue_labels(repoRoot, linkedIssueNumber);
      } else {
        const meta = defaultReadIssueMetadata(repoRoot, linkedIssueNumber, ports);
        issueState = meta.state;
        labels = meta.labels;
      }
    } catch {
      // Metadata read failure on one linked issue does not discard holds/labels from sibling issues.
    }
    if (issueState === 'closed') continue;
    openIssueNumbers.push(linkedIssueNumber);
    issueLabels.push(...labels);
    const issueComments = readComments(linkedIssueNumber);
    if (issueComments !== null) issueHolds.push(readMergeHold(issueComments, false));
  }

  let parentHold = null;
  if (parentNumber !== null) {
    const parentComments = readComments(parentNumber);
    if (parentComments !== null) parentHold = readMergeHold(parentComments, true);
  }

  return classifyBoardBlockedContext({
    pr_hold: prHold,
    pr_files: prFiles,
    pr_labels: prLabels,
    issue_holds: issueHolds,
    issue_labels: issueLabels.length > 0 ? issueLabels : undefined,
    parent_hold: parentHold,
    issue_numbers: openIssueNumbers.length > 0 ? openIssueNumbers : issueNumbers,
  });
}

export function formatOwnerDigestResultText(result: OwnerDigestResultV1): string {
  switch (result.outcome) {
    case 'sent':
      return `Owner digest sent for slot ${result.slot} (${result.item_count} open item${result.item_count === 1 ? '' : 's'}).`;
    case 'dry_run':
      return `[dry-run] Owner digest due for slot ${result.slot}:\n${result.text ?? ''}`;
    case 'skipped_not_due':
      return `Owner digest not due (times ${result.times.join(',')}; last sent ${result.last_sent_slot ?? 'never'}).`;
    case 'skipped_empty':
      return `Owner digest skipped for slot ${result.slot}: inbox is empty (0 open items).`;
    case 'not_configured':
      return `Owner digest not sent for slot ${result.slot}: notify channels are not configured.`;
    case 'failed':
      return `Owner digest delivery failed for slot ${result.slot}.`;
  }
}
