import { join } from 'node:path';
import { isMainThread, parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { EXECUTION_SLOT_KEEP_REASON } from '../../../core/board/seats-dispatch/execution-slots';
import { githubRemoteRepository } from '../../../core/board/source';
import { readLocalRepositoryId } from '../../../effects/board/github-reads';
import { resolveGitCommonDirectory } from '../../../effects/git/common-directory';
import { boardHostPorts } from '../../../effects/terminal/herdr-board-ports';
import { hcGet } from '../../../effects/terminal/herdr-core';
import { cosignCallerCwd, cosignRegistration, type CosignHostMessage, type CosignHostTask } from './cosign-host';

/** Only this worker waits. A distinct cell prevents a late answer from authorizing a later effect. */
function confirm(port: MessagePort, kind: 'current' | 'close'): void {
  const reply = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  port.postMessage({ kind, reply } satisfies CosignHostMessage);
  if (Atomics.wait(reply, 0, 0, 5_000) === 'timed-out' || Atomics.load(reply, 0) !== 1) throw new Error('caller_unverified');
}

async function run({ request, caller, repo_root, registration, turn }: CosignHostTask, port: MessagePort) {
  const env = process.env;
  const check = (kind: 'current' | 'close') => {
    // A task can resume after revocation. Check before provider reads and again after they finish.
    confirm(port, 'current');
    if (cosignRegistration(repo_root, env) !== registration
      || String(readLocalRepositoryId({ repo_root, env }, url => githubRemoteRepository(url) !== null)) !== caller.repository_id) {
      throw new Error('repository_unverified');
    }
    const terminal = hcGet(caller.hc_address, { env });
    const cwd = cosignCallerCwd(terminal, caller, request);
    if (terminal.turn !== turn || resolveGitCommonDirectory(cwd, undefined, undefined, env) !== join(repo_root, '.git')
      || cosignRegistration(repo_root, env) !== registration) throw new Error('caller_unverified');
    confirm(port, kind);
  };
  const assertCurrent = () => check('current');
  const { readSupervisorCosignInitiator } = await import('../../../effects/review/cosign-initiator');
  assertCurrent();
  readSupervisorCosignInitiator(caller, repo_root, env);
  const { runHostCosign } = await import('./cosign');
  const raw = boardHostPorts({ env });
  let listed = false;
  const host: BoardHostPortsV1 = {
    ...raw,
    seatTerminals(id) {
      if (id !== caller.repository_id) throw new Error('repository_mismatch');
      const read = raw.seatTerminals(id);
      listed = request.action === 'collect' && read.status === 'observed'
        && read.terminals.some(row => row.address === request.terminal && row.labels.pr === String(request.pr));
      return read;
    },
    closeTerminal(address) {
      try {
        if (!listed || request.action !== 'collect' || address !== request.terminal || address === caller.hc_address) {
          throw new Error('caller_unverified');
        }
        check('close');
      } catch {
        return { status: 'unavailable', reason: EXECUTION_SLOT_KEEP_REASON.unknown };
      }
      return raw.closeTerminal(address);
    },
  };
  const result = await runHostCosign({
    request, caller, repo_root, env, host, assertCurrent, assertConnected: () => confirm(port, 'current'),
  });
  if (cosignRegistration(repo_root, env) !== registration) throw new Error('repository_unverified');
  return result;
}

// Bun sets import.meta.main to false in worker threads, including the entry module.
if (!isMainThread && parentPort && Bun.main === import.meta.path) {
  const port = parentPort;
  try {
    port.postMessage({ kind: 'finished', result: await run(workerData, port) } satisfies CosignHostMessage);
  } catch {
    port.postMessage({ kind: 'finished', result: { kind: 'refused', code: 'caller_unverified' } } satisfies CosignHostMessage);
  }
}
