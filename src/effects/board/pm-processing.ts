import { resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { hostConfigRepositoryKey } from '../git/repository-identity';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { createConcurrencyLimiter } from './collect-gh';
import type { StartedMailboxService } from './mailbox-service';
import type { PmInputRow, PmInputScope } from './mailbox-store';

/** Executor may report completed only after its actual durable outcome and execution lifecycle settle. */
export type SupervisorPmExecutor = (row: Readonly<PmInputRow>, signal: AbortSignal, registrationId: string) => Promise<{ readonly state: 'completed' | 'unknown' }>;
type Queue = Pick<StartedMailboxService, 'pendingPmInputHeads' | 'claimPmInput' | 'settlePmInput'>;
type Head = Pick<PmInputScope, 'repository_id' | 'repo_key'>;
interface Job { row: PmInputRow | null; expired: boolean; done: Promise<void> }
const FALLBACK_MS = 5000;
const BACKOFF_MAX_MS = 60000;

async function registrationFor(head: Head, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  const clean = withoutRepositorySelectingGitEnv(env);
  for (const entry of readRepoHarnessRegistryStrictSnapshot({ env }).repos) {
    if (signal.aborted) return null;
    if (entry.accessMode !== 'read_write' || !registeredRootReadable(entry)) continue;
    try {
      const common = await resolveGitCommonDirectoryAsync(entry.path, undefined, 1500, clean);
      if (hostConfigRepositoryKey(common) === head.repo_key) return entry.id;
    } catch { /* An unavailable clone does not prove another clone. */ }
  }
  return null;
}

/** The existing Supervisor owns this loop. No executor means no launch or fabricated success. */
export function startPmProcessing(queue: Queue, env: NodeJS.ProcessEnv, execute: SupervisorPmExecutor, options: {
  readonly drainMs?: number;
  readonly fallbackMs?: number;
  readonly locate?: (head: Head, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<string | null>;
} = {}) {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const active = new Map<string, Job>();
  const backoff = new Map<string, { delay: number; at: number }>();
  const identify = createConcurrencyLimiter(4);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduled = false;
  let closing: Promise<void> | undefined;
  const report = () => { if (!signal.aborted) process.stderr.write('supervisor_pm_processing_unavailable\n'); };
  function later(id: string) {
    const delay = Math.min(BACKOFF_MAX_MS, (backoff.get(id)?.delay ?? FALLBACK_MS / 2) * 2);
    backoff.set(id, { delay, at: Date.now() + delay });
  }
  function schedule(delay: number) {
    if (signal.aborted) return;
    if (scheduled) return;
    if (delay === 0) scheduled = true;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; scheduled = false; scan(); }, delay);
  }
  function wake(id?: string) {
    if (id !== undefined) backoff.delete(id);
    schedule(0);
  }
  function settle(job: Job, state: 'completed' | 'unknown') {
    const row = job.row;
    if (!row || row.attempt_id === null || job.expired) return;
    if (!queue.settlePmInput(row, row.request_id, row.attempt_id, state)) report();
  }
  function scan() {
    if (signal.aborted) return;
    try {
      const heads = queue.pendingPmInputHeads();
      const pending = new Set(heads.map(head => head.repository_id));
      for (const id of backoff.keys()) if (!pending.has(id) && !active.has(id)) backoff.delete(id);
      for (const head of heads) {
        const id = head.repository_id;
        if (active.has(id) || (backoff.get(id)?.at ?? 0) > Date.now()) continue;
        const job: Job = { row: null, expired: false, done: Promise.resolve() };
        active.set(id, job);
        job.done = Promise.resolve().then(async () => {
          const row = await identify(async () => {
            if (signal.aborted) return null;
            const registration = await (options.locate ?? registrationFor)(head, env, signal);
            if (signal.aborted || registration === null) return null;
            const claimed = await queue.claimPmInput(registration, signal, head);
            return claimed === null ? null : { row: claimed, registration };
          });
          if (row === null) { if (!signal.aborted) later(id); return; }
          const { row: claimed, registration } = row;
          job.row = claimed;
          if (claimed.attempt_id === null || claimed.repository_id !== id || claimed.repo_key !== head.repo_key) {
            settle(job, 'unknown'); report(); later(id); return;
          }
          backoff.delete(id);
          let state: 'completed' | 'unknown' = 'unknown';
          try { if (!signal.aborted && (await execute(claimed, signal, registration)).state === 'completed') state = 'completed'; }
          catch { report(); }
          settle(job, state);
        }).catch(() => {
          try { settle(job, 'unknown'); } catch { /* Restart recovery retains an unknown attempt if the DB is unavailable. */ }
          report();
          if (!signal.aborted) later(id);
        }).finally(() => {
          if (active.get(id) === job) active.delete(id);
          if (!signal.aborted) schedule(0);
        });
      }
    } catch { report(); }
    schedule(options.fallbackMs ?? FALLBACK_MS);
  }
  async function stop() {
    shutdown.abort();
    clearTimeout(timer);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...active.values()].map(job => job.done)),
      new Promise<void>(resolve => { deadline = setTimeout(resolve, options.drainMs ?? 5000); }),
    ]);
    clearTimeout(deadline);
    for (const job of active.values()) {
      try { settle(job, 'unknown'); } catch { /* Unsettled rows are recovered as unknown on restart. */ }
      finally { job.expired = true; }
    }
    // An unknown or late outcome is never a confirmed native process release.
  }
  wake();
  return { wake, close: () => closing ??= stop() };
}
