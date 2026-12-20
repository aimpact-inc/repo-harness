import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { devNull } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { githubRemoteRepository } from '../../core/board/source';
import { SEAT_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { isRecord } from '../../core/evidence/is-record';
import { resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { seatMailboxKey } from '../seat-mailbox-key';
import { hcGetAsync } from '../terminal/herdr-core';
import { RH_ATTENTION_SERVICE_LABELS, RH_LABEL } from '../terminal/herdr-labels';
import { withoutOsc7577Token } from '../terminal/osc7577';
import { AttentionWatchError } from './attention-inbox/attention-watch';
import { sleepFor } from './attention-inbox/attention-window';
import { readLocalRepositoryIdAsync } from './github-reads';
import { mailboxClientRequestAsync } from './mailbox-client';
import { mailboxClientProtocol, type MailboxClientTransport } from './mailbox-client-protocol';
import { mailboxServicePaths } from './mailbox-paths';
import type { SupervisorWatch } from './supervisor';

export function supervisorEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped = withoutRepositorySelectingGitEnv(withoutOsc7577Token(env));
  delete scoped.GH_REPO;
  return scoped;
}

export function assertSupervisorLauncher(env: NodeJS.ProcessEnv): void {
  if (env[SEAT_ENV] || seatMailboxKey() !== null) throw new AttentionWatchError('A seat cannot run the Supervisor launcher');
}

/** A labelled service runs outside the seat. Check the originating seat before opening it. */
export async function assertAttentionCaller(env: NodeJS.ProcessEnv, repositoryId: number): Promise<void> {
  const key = seatMailboxKey();
  if (!env[SEAT_ENV] && key === null) return;
  if (key === null) throw new AttentionWatchError('mail_caller_unbound');
  const response = await mailboxClientRequestAsync(env, key, { op: 'caller_assignment' });
  if (!response.ok) throw new AttentionWatchError(response.error);
  if (!isRecord(response.result) || response.result.role !== 'orchestrator' || response.result.repository_id !== String(repositoryId)) {
    throw new AttentionWatchError('mail_scope_denied');
  }
}

export interface WatchSelection {
  readonly parent: number;
  readonly repo_root: string;
  readonly deliver: boolean;
  readonly review: boolean;
}

export async function selectSupervisorWatch(
  selection: WatchSelection, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<SupervisorWatch> {
  const { parent, repo_root, deliver, review } = selection;
  if (!Number.isSafeInteger(parent) || parent < 1 || !isAbsolute(repo_root)) throw new AttentionWatchError('Invalid Supervisor target');
  if (review && !deliver) throw new AttentionWatchError('--review needs --deliver');
  const repoRoot = dirname(await resolveGitCommonDirectoryAsync(repo_root, undefined, undefined, env));
  const entry = readRepoHarnessRegistryStrictSnapshot({ env }).repos.find(repo => repo.path === repoRoot);
  if (!entry || !registeredRootReadable(entry)) throw new AttentionWatchError('Supervisor needs a registered local checkout');
  const repositoryId = await readLocalRepositoryIdAsync({ repo_root: repoRoot, env, signal }, url => githubRemoteRepository(url) !== null);
  if (repositoryId === null) throw new AttentionWatchError('Supervisor checkout has no GitHub remote');
  return { repoRoot, repositoryId, parent, deliver, review };
}

/** Only the mailbox service calls this after authenticating the local launcher. */
export async function admitAttentionWatch(
  request: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<SupervisorWatch> {
  const { terminal, repository_id, parent, repo_root, deliver, review } = request;
  if (typeof terminal !== 'string' || typeof repository_id !== 'string' || typeof parent !== 'number'
    || typeof repo_root !== 'string' || typeof deliver !== 'boolean' || typeof review !== 'boolean') {
    throw new AttentionWatchError('Invalid attention registration');
  }
  const current = await hcGetAsync(terminal, { env });
  if (current.state !== 'live' || current.address !== terminal
    || current.labels[RH_LABEL.service] !== RH_ATTENTION_SERVICE_LABELS[RH_LABEL.service]
    || current.labels[RH_LABEL.repository] !== repository_id || current.labels[RH_LABEL.parent] !== String(parent)) {
    throw new AttentionWatchError('Attention terminal does not match its registration');
  }
  const scope = await selectSupervisorWatch({ repo_root, parent, deliver, review }, env, signal);
  if (String(scope.repositoryId) !== repository_id) throw new AttentionWatchError('Attention checkout does not match the repository label');
  return scope;
}

/** The labelled terminal holds the connection for the watch lifetime. Only the daemon reads boards. */
export async function attachAttentionWatch(
  selection: WatchSelection & { readonly terminal: string; readonly repository_id: string },
  cliEntry: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<void> {
  assertSupervisorLauncher(env);
  const paths = mailboxServicePaths(env);
  const connect = async () => {
    let key: string;
    try {
      key = readFileSync(paths.supervisorKeyPath, 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'mailbox_daemon_unavailable';
      throw new AttentionWatchError('Supervisor authentication unavailable');
    }
    if (!key) throw new AttentionWatchError('Supervisor authentication unavailable');
    const result = await mailboxClientProtocol({
      socketPath: paths.socketPath, key, request: { op: 'watch_attention', ...selection },
      timeoutMs: 0,
      net: { createConnection: (path: string) => createConnection({ path, signal }) } as unknown as MailboxClientTransport,
    });
    return result.ok ? null : result.error;
  };
  let failure = await connect();
  if (!signal.aborted && failure === 'mailbox_daemon_unavailable') {
    // The daemon's exclusive home lock arbitrates concurrent first attachments.
    const childEnv = supervisorEnvironment(env);
    delete childEnv.HC_TERMINAL_ID;
    const child = spawn(process.execPath, ['--no-env-file', `--config=${devNull}`, cliEntry, 'board', 'supervisor'], {
      cwd: dirname(cliEntry), env: childEnv, detached: true, stdio: 'ignore',
    });
    let failed = false;
    child.once('error', () => { failed = true; });
    child.unref();
    const deadline = Date.now() + 5_000;
    while (!failed && !signal.aborted && failure === 'mailbox_daemon_unavailable' && Date.now() < deadline) {
      await sleepFor(100, signal);
      if (!signal.aborted) failure = await connect();
    }
  }
  if (!signal.aborted && failure !== null) throw new AttentionWatchError(failure);
}
