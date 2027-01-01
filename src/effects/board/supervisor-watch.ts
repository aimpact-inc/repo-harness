import { createConnection } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import { githubRemoteRepository } from '../../core/board/source';
import { isRecord } from '../../core/evidence/is-record';
import { resolveGitCommonDirectoryAsync } from '../git/common-directory';
import { withoutRepositorySelectingGitEnv } from '../git/runner';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { seatMailboxKey } from '../seat-mailbox-key';
import { hcGetAsync } from '../terminal/herdr-core';
import { RH_ATTENTION_SERVICE_LABELS, RH_LABEL } from '../terminal/herdr-labels';
import { withoutOsc7577Token } from '../terminal/osc7577';
import { AttentionWatchError } from './attention-inbox/attention-watch';
import { readLocalRepositoryIdAsync } from './github-reads';
import { mailboxClientRequestAsync } from './mailbox-client';
import { mailboxClientProtocol, type MailboxClientTransport } from './mailbox-client-protocol';
import { mailboxServicePaths } from './mailbox-paths';
import { readAutopilotStateIfGitRepo } from './seats-dispatch/autopilot-store';
import type { SupervisorWatch } from './supervisor';
import {
  assertSupervisorLauncher, ensureSupervisor, isSeatContext, readSupervisorKey, SupervisorStartError,
} from './supervisor-start';

export function supervisorEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped = withoutRepositorySelectingGitEnv(withoutOsc7577Token(env));
  delete scoped.GH_REPO;
  return scoped;
}

/** A labelled service runs outside the seat. Check the originating seat before opening it. */
export async function assertAttentionCaller(env: NodeJS.ProcessEnv, repositoryId: number): Promise<void> {
  const key = seatMailboxKey();
  if (!isSeatContext(env)) return;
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
  signal.throwIfAborted();
  const repoRoot = dirname(await resolveGitCommonDirectoryAsync(repo_root, undefined, undefined, env));
  signal.throwIfAborted();
  const entry = readRepoHarnessRegistryStrictSnapshot({ env }).repos.find(repo => repo.path === repoRoot);
  if (!entry || !registeredRootReadable(entry)) throw new AttentionWatchError('Supervisor needs a registered local checkout');
  // The duties of a delivering watch read this state. The caller sees the error here; the daemon replies only with a code.
  if (deliver) readAutopilotStateIfGitRepo(repoRoot);
  const repositoryId = await readLocalRepositoryIdAsync({ repo_root: repoRoot, env, signal }, url => githubRemoteRepository(url) !== null);
  if (repositoryId === null) throw new AttentionWatchError('Supervisor checkout has no GitHub remote');
  return { repoRoot, repositoryId, registrationId:entry.id, parent, deliver, review };
}

/** The local terminal checks before key access. The daemon checks again before scheduling. */
export async function admitAttentionWatch(
  request: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<SupervisorWatch> {
  const { terminal, repository_id, parent, repo_root, deliver, review } = request;
  if (typeof terminal !== 'string' || typeof repository_id !== 'string' || typeof parent !== 'number'
    || typeof repo_root !== 'string' || typeof deliver !== 'boolean' || typeof review !== 'boolean') {
    throw new AttentionWatchError('Invalid attention registration');
  }
  const current = await hcGetAsync(terminal, { env, signal });
  if (current.state !== 'live' || current.address !== terminal
    || current.labels[RH_LABEL.seat] !== undefined
    || current.labels[RH_LABEL.service] !== RH_ATTENTION_SERVICE_LABELS[RH_LABEL.service]
    || current.labels[RH_LABEL.repository] !== repository_id || current.labels[RH_LABEL.parent] !== String(parent)) {
    throw new AttentionWatchError('Attention terminal does not match its registration');
  }
  const scope = await selectSupervisorWatch({ repo_root, parent, deliver, review }, env, signal);
  if (String(scope.repositoryId) !== repository_id) throw new AttentionWatchError('Attention checkout does not match the repository label');
  signal.throwIfAborted();
  return scope;
}

/** The labelled terminal holds the connection for the watch lifetime. Only the daemon reads boards. */
export async function attachAttentionWatch(
  selection: WatchSelection & { readonly terminal: string; readonly repository_id: string },
  cliEntry: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<void> {
  assertSupervisorLauncher(env);
  if (signal.aborted) return;
  if (!env.HC_TERMINAL_ID || selection.terminal !== env.HC_TERMINAL_ID) {
    throw new AttentionWatchError('Attention must attach from its own local terminal');
  }
  try {
    const request = { ...selection, op: 'watch_attention' };
    await admitAttentionWatch(request, supervisorEnvironment(env), signal);
    await ensureSupervisor(env, { cliArgv: [process.execPath, cliEntry], signal });
    signal.throwIfAborted();
    const key = readSupervisorKey(env);
    if (key === null) throw new SupervisorStartError('supervisor_key_unreadable');
    const result = await mailboxClientProtocol({
      socketPath: mailboxServicePaths(env).socketPath, key, request,
      timeoutMs: 0,
      net: { createConnection: (path: string) => createConnection({ path, signal }) } as unknown as MailboxClientTransport,
    });
    if (!result.ok) throw new AttentionWatchError(result.error);
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}
