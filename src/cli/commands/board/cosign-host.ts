import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { MailboxCosignCaller, MailboxCosignPort, MailboxCosignRequest } from '../../../effects/board/mailbox-cosign';
import { selectSupervisorWatch, supervisorEnvironment } from '../../../effects/board/supervisor-watch';
import { resolveGitCommonDirectoryAsync } from '../../../effects/git/common-directory';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../../../effects/repo-registry';
import { hcGetAsync, type HcTerminal } from '../../../effects/terminal/herdr-core';
import { isHcAddress, RH_LABEL } from '../../../effects/terminal/herdr-labels';

export interface CosignHostTask {
  readonly request: MailboxCosignRequest;
  readonly caller: MailboxCosignCaller;
  readonly repo_root: string;
  readonly registration: string;
  readonly turn: number;
}

export type CosignHostMessage =
  | { readonly kind: 'current' | 'close'; readonly reply: Int32Array }
  | { readonly kind: 'finished'; readonly result: unknown };

/** The navigation id survives a delete and re-add. Pin the registration and the actual Git directory. */
export function cosignRegistration(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const { repos, authorizationRevision } = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = repos.find(repo => repo.path === repoRoot);
  if (!entry || !registeredRootReadable(entry)) throw new Error('repository_unverified');
  const git = lstatSync(join(repoRoot, '.git'), { bigint: true });
  if (!git.isDirectory()) throw new Error('repository_unverified');
  return JSON.stringify([entry.id, entry.registeredAt, entry.accessMode, authorizationRevision, String(git.dev), String(git.ino)]);
}

export function cosignCallerCwd(terminal: HcTerminal, caller: MailboxCosignCaller, request: MailboxCosignRequest): string {
  const { labels, cwd } = terminal;
  if (terminal.address !== caller.hc_address || terminal.state !== 'live' || terminal.status?.state !== 'working'
    || !cwd || !isAbsolute(cwd) || labels[RH_LABEL.seat] !== 'orchestrator' || labels[RH_LABEL.repository] !== caller.repository_id
    || labels[RH_LABEL.service] !== undefined || labels[RH_LABEL.cosign] !== undefined
    || (labels[RH_LABEL.harness] !== undefined && labels[RH_LABEL.harness] !== caller.host)
    || (labels[RH_LABEL.parent] !== undefined && labels[RH_LABEL.parent] !== String(request.parent))
    || (labels[RH_LABEL.pr] !== undefined && labels[RH_LABEL.pr] !== String(request.pr))) throw new Error('caller_unverified');
  return cwd;
}

/** Only the mailbox can authorize closing the bound terminal. No key or lease crosses the thread boundary. */
export function supervisorCosign(env: NodeJS.ProcessEnv): MailboxCosignPort {
  const local = supervisorEnvironment(env);
  return async (request: MailboxCosignRequest, caller: MailboxCosignCaller, assertCurrent: () => void,
    signal: AbortSignal, canClose: () => boolean) => {
    const current = () => {
      signal.throwIfAborted();
      assertCurrent();
    };
    const refused = { kind: 'refused', code: 'caller_unverified' };
    try {
      current();
      if (!isHcAddress(caller.hc_address) || !Number.isSafeInteger(request.parent) || request.parent < 1) return refused;
      const terminal = await hcGetAsync(caller.hc_address, { env: local, signal });
      const cwd = cosignCallerCwd(terminal, caller, request);
      const common = await resolveGitCommonDirectoryAsync(cwd, undefined, undefined, local);
      const repo_root = dirname(common);
      if (common !== join(repo_root, '.git')) return refused;
      const registration = cosignRegistration(repo_root, local);
      current();
      const scope = await selectSupervisorWatch({ repo_root: cwd, parent: request.parent, deliver: false, review: false }, local, signal);
      if (scope.repoRoot !== repo_root || String(scope.repositoryId) !== caller.repository_id) {
        return { kind: 'refused', code: 'repository_mismatch' };
      }
      current();
      const { parent, pr, decision_url, head_sha, subject_sha256, action } = request;
      const { repository_id, assignment_id, session_id, host, hc_address } = caller;
      const workerData: CosignHostTask = {
        request: { parent, pr, decision_url, head_sha, subject_sha256,
          ...(action === 'collect' ? { action, terminal: request.terminal } : { action }) },
        caller: { repository_id, assignment_id, session_id, host, hc_address },
        repo_root, registration, turn: terminal.turn,
      };
      return await new Promise<unknown>(resolve => {
        const worker = new Worker(new URL('./cosign-host-thread.ts', import.meta.url), { workerData, env: local });
        const failed = () => resolve({ kind: 'refused', code: 'cosign_unverified' });
        worker.once('error', failed);
        worker.once('messageerror', failed);
        worker.once('exit', failed);
        // Disconnect denies subsequent checks. Never terminate a start that may already hold a reservation.
        worker.on('message', (message: CosignHostMessage) => {
          if (!message) return failed();
          if (message.kind === 'finished') {
            try { current(); } catch { return resolve(refused); }
            return resolve(message.result);
          }
          const { reply, kind } = message;
          if (!(reply instanceof Int32Array) || reply.length !== 1 || !(reply.buffer instanceof SharedArrayBuffer)) return failed();
          let allowed = false;
          try {
            current();
            allowed = kind === 'current' || (kind === 'close' && canClose() === true);
          } catch {
            // A stale assignment or a closed store cannot authorize any further effect.
          }
          Atomics.store(reply, 0, allowed ? 1 : -1);
          Atomics.notify(reply, 0);
        });
      });
    } catch {
      return refused;
    }
  };
}
