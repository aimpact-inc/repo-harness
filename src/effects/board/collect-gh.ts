import { execFile, spawnSync, type ExecFileException } from 'child_process';
import { BoardSourceError } from '../../core/board/source';

export const GH_TIMEOUT_MS = 30_000;
/** Default concurrency ceiling for parallel `gh` reads within one board read. */
export const BOARD_GH_CONCURRENCY = 6;
/**
 * The stdout limit of one gh call. A read that reaches it fails with this
 * number, because the child is killed and its cut output is no JSON. The
 * process default of 1 MiB cut the pull request read of a parent with 92 PRs.
 */
export const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * A failed board read. `httpStatus` is the provider status of the failed gh
 * call, and `endedWithoutExit` marks a gh call that a signal or the call
 * timeout ended. Both are short availability, not a broken board. A gh call
 * that never started (a launch error such as ENOENT) also has no exit status,
 * but it is a real failure, so it leaves `endedWithoutExit` false.
 */
export class BoardCollectError extends Error {
  constructor(message: string, readonly httpStatus: number | null = null, readonly endedWithoutExit = false) {
    super(message);
    this.name = 'BoardCollectError';
  }
}

/** A gh stdout that reached `GH_MAX_BUFFER_BYTES`: the product cannot take the answer in full, so no read reports it as an unavailable provider. */
export class GhOutputLimitError extends BoardCollectError {}

/** A failed read that a later call can complete. A missing object and an answer that is too large stay as they are. */
export function isRetryableRead(error: unknown): boolean {
  return error instanceof BoardCollectError && error.httpStatus !== 404 && !(error instanceof GhOutputLimitError);
}

/** Whether one failed board read is short provider availability: a provider 5xx, or a gh call that ended with no exit status. */
export function boardAvailabilityFailure(error: unknown): error is BoardCollectError {
  return error instanceof BoardCollectError
    && (error.endedWithoutExit || (error.httpStatus !== null && error.httpStatus >= 500 && error.httpStatus <= 599));
}

/** One finished gh call, as spawnSync reports it. `signal`, the timeout error and a launch error explain a null status. */
export interface GhCallResult {
  readonly status: number | null; readonly stdout: string; readonly stderr?: string;
  readonly signal?: NodeJS.Signals | null; readonly error?: Error;
}

export interface GhInput {
  readonly repo_root: string;
  readonly gh_bin?: string;
  /** Optional environment for subprocess execution and recorded install-profile lookup. */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional per-call gh timeout in ms; defaults to `GH_TIMEOUT_MS`. */
  readonly timeout_ms?: number;
  /** Effect seam for tests: answers each gh argument list, as spawnSync reports one: no exit status with the signal, the timeout error or the launch error. */
  readonly gh_runner?: (args: readonly string[]) => GhCallResult;
}

export type GhAsyncRunner = (args: readonly string[]) => GhCallResult | Promise<GhCallResult>;
export type GhAsyncInput = Omit<GhInput, 'gh_runner'> & { readonly gh_runner?: GhAsyncRunner; readonly signal?: AbortSignal };
export type LeafGhAsync = (args: readonly string[]) => Promise<GhCallResult>;
export type ConcurrencyLimiter = <T>(task: () => Promise<T>) => Promise<T>;

export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < limit) {
      active += 1;
    } else {
      await new Promise<void>(resolve => { queue.push(resolve); });
    }
    try {
      return await task();
    } finally {
      const next = queue.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}

function preferFatalError(current: unknown, hasCurrent: boolean, next: unknown): boolean {
  return !hasCurrent || (next instanceof GhOutputLimitError && !(current instanceof GhOutputLimitError));
}

export async function allSettledOrThrow<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const settled = await Promise.allSettled(promises);
  let hasError = false;
  let firstError: unknown;
  for (const entry of settled) {
    if (entry.status === 'rejected' && preferFatalError(firstError, hasError, entry.reason)) {
      hasError = true;
      firstError = entry.reason;
    }
  }
  if (hasError) throw firstError;
  return settled.map(entry => (entry as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!hasError) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        if (preferFatalError(firstError, hasError, error)) {
          hasError = true;
          firstError = error;
        }
      }
    }
  });
  await Promise.all(workers);
  if (hasError) throw firstError;
  return results;
}

export function isBufferLimitError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

export function bufferLimitError(args: readonly string[]): GhOutputLimitError {
  return new GhOutputLimitError(`gh ${args.slice(0, 2).join(' ')} printed more than the ${GH_MAX_BUFFER_BYTES}-byte maxBuffer limit`);
}

/** A gh call killed at `GH_MAX_BUFFER_BYTES` is a `BoardCollectError` that names the limit: its signal is no short availability. */
export function runGh(input: GhInput, args: readonly string[], stdin?: string): GhCallResult {
  const env = input.env ?? process.env;
  const result = input.gh_runner?.(args) ?? spawnSync(input.gh_bin ?? env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
    cwd: input.repo_root, env: { ...env, GH_HOST: 'github.com' }, encoding: 'utf-8', input: stdin, timeout: input.timeout_ms ?? GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: GH_MAX_BUFFER_BYTES,
  });
  if (isBufferLimitError(result.error)) throw bufferLimitError(args);
  return result;
}

/** Async counterpart of `runGh`: uses `execFile` with the same timeout, SIGKILL, `GH_MAX_BUFFER_BYTES` and `gh_runner` seam. */
export async function runGhAsync(input: GhAsyncInput, args: readonly string[], stdin?: string): Promise<GhCallResult> {
  if (input.signal?.aborted) throw new DOMException("GitHub read aborted", "AbortError");
  if (input.gh_runner !== undefined) {
    const result = await input.gh_runner(args);
    if (input.signal?.aborted) throw new DOMException("GitHub read aborted", "AbortError");
    if (isBufferLimitError(result.error)) throw bufferLimitError(args);
    return result;
  }
  const env = input.env ?? process.env;
  const result = await new Promise<GhCallResult>((resolve) => {
    let outcome: GhCallResult;
    const child = execFile(input.gh_bin ?? env.REPO_HARNESS_GH_BIN ?? 'gh', [...args], {
      cwd: input.repo_root,
      env: { ...env, GH_HOST: 'github.com' },
      encoding: 'utf-8',
      signal: input.signal,
      timeout: input.timeout_ms ?? GH_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: GH_MAX_BUFFER_BYTES,
    }, (error: ExecFileException | null, stdout: string, stderr: string) => {
      if (error === null) {
        outcome = { status: 0, stdout, stderr, signal: null };
        return;
      }
      if (typeof error.code === 'number') {
        outcome = { status: error.code, stdout, stderr, signal: error.signal ?? null };
        return;
      }
      outcome = { status: null, stdout, stderr, signal: error.signal ?? null, error };
    });
    child.once("close", () => resolve(outcome));
    if (stdin !== undefined) {
      // A gh that exits before it reads its input breaks the pipe. Without a listener that error ends the process; the exit status reports the failure.
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin);
    }
  });
  if (isBufferLimitError(result.error)) throw bufferLimitError(args);
  return result;
}

/** A gh call that a signal or the call timeout ended; a launch error has neither a signal nor the timeout code. */
function endedWithoutExitStatus(result: GhCallResult): boolean {
  return result.status === null && (result.signal != null || (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT');
}

export function ghJson(args: readonly string[], result: GhCallResult): unknown {
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim();
    const status = /\(HTTP (\d{3})\)$/u.exec(stderr) ?? /^gh: HTTP (\d{3})$/mu.exec(stderr) ?? /^HTTP (\d{3}):/mu.exec(stderr);
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${stderr || `exit ${result.status}`}`, status === null ? null : Number(status[1]),
      endedWithoutExitStatus(result));
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} returned invalid JSON`);
  }
}

/** One gh call that prints JSON; a failed call or invalid JSON is a `BoardCollectError`. */
export function readGhJson(input: GhInput, args: readonly string[]): unknown {
  return ghJson(args, runGh(input, args));
}

export async function readGhJsonWith(gh: LeafGhAsync, args: readonly string[]): Promise<unknown> {
  return ghJson(args, await gh(args));
}

/** Async counterpart of `readGhJson`; preserves `BoardCollectError` and `GhOutputLimitError`. */
export async function readGhJsonAsync(input: GhAsyncInput, args: readonly string[]): Promise<unknown> {
  return ghJson(args, await runGhAsync(input, args));
}

function ghText(args: readonly string[], run: GhCallResult): string {
  if (run.error !== undefined || run.status !== 0) throw new BoardCollectError(`gh ${args.slice(0, 2).join(' ')} failed: ${(run.stderr || run.error?.message || '').trim().slice(0, 300)}`);
  return run.stdout.trim();
}

/** One gh call that prints text; the board review and the board dispatch post their comments with it. A failed call is a `BoardCollectError`. */
export function runGhText(input: { readonly repo_root: string }, args: readonly string[], stdin?: string): string {
  return ghText(args, runGh({ repo_root: input.repo_root }, args, stdin));
}

/** Async counterpart of `runGhText` for a process that also serves other callers. */
export async function runGhTextAsync(input: { readonly repo_root: string }, args: readonly string[], stdin?: string): Promise<string> {
  return ghText(args, await runGhAsync({ repo_root: input.repo_root }, args, stdin));
}

function decodeRestListPages(pages: unknown, path: string, pageLimit?: number): unknown[] {
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new BoardSourceError(`${path} has no REST page list`);
  }
  if (pageLimit !== undefined && pages.length > pageLimit) throw new BoardSourceError(`${path} has more than ${pageLimit} pages`);
  return pages.flat();
}

const restListArgs = (path: string, perPage: number): readonly string[] =>
  ['api', '--hostname', 'github.com', `${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}`, '--paginate', '--slurp'];

/** gh consumes the REST Link header and returns one array per page. */
export function readRestList(input: GhInput, path: string, perPage = 100, pageLimit?: number): unknown[] {
  const pages = readGhJson(input, restListArgs(path, perPage));
  return decodeRestListPages(pages, path, pageLimit);
}

export async function readRestListAsync(gh: LeafGhAsync, path: string, perPage = 100, pageLimit?: number): Promise<unknown[]> {
  const pages = await readGhJsonWith(gh, restListArgs(path, perPage));
  return decodeRestListPages(pages, path, pageLimit);
}

function decodeRestObjectListPages(pages: unknown, endpoint: string, key: string): unknown[] {
  if (!Array.isArray(pages) || pages.length === 0) throw new BoardSourceError(`${endpoint} has no pages`);
  const rows = pages.flatMap(page => {
    if (!Array.isArray(page?.[key])) throw new BoardSourceError(`${endpoint} has no ${key} list`);
    return page[key] as unknown[];
  });
  if (rows.length !== (pages[0] as { total_count?: unknown }).total_count) throw new BoardSourceError(`${endpoint} has incomplete ${key}`);
  return rows;
}

export async function readRestObjectList(gh: LeafGhAsync, endpoint: string, key: string): Promise<unknown[]> {
  const pages = await readGhJsonWith(gh, ['api', '--hostname', 'github.com', endpoint, '--paginate', '--slurp']);
  return decodeRestObjectListPages(pages, endpoint, key);
}
