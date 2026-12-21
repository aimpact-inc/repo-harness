import { join } from 'node:path';
import { isMainThread, parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { BoardHostPortsV1 } from '../../../core/board/board-contract';
import { githubRemoteRepository } from '../../../core/board/source';
import { readLocalRepositoryId } from '../../../effects/board/github-reads';
import { resolveGitCommonDirectory } from '../../../effects/git/common-directory';
import { boardHostPorts } from '../../../effects/terminal/herdr-board-ports';
import { hcGet } from '../../../effects/terminal/herdr-core';
import { cosignCallerCwd, cosignRegistration, type CosignHostMessage, type CosignHostTask } from './cosign-host';

/** Only this worker waits. A distinct cell prevents a late answer from authorizing a later effect. */
function confirm(port: MessagePort): void {
  const reply = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  port.postMessage({ kind: 'current', reply } satisfies CosignHostMessage);
  if (Atomics.wait(reply, 0, 0, 5_000) === 'timed-out' || Atomics.load(reply, 0) !== 1) throw new Error('caller_unverified');
}

async function run({ request, caller, repo_root, registration, turn }: CosignHostTask, port: MessagePort) {
  const env = process.env;
  const assertCurrent = () => {
    // A task can resume after revocation. Check before provider reads and again after they finish.
    confirm(port);
    if (cosignRegistration(repo_root, env) !== registration
      || String(readLocalRepositoryId({ repo_root, env }, url => githubRemoteRepository(url) !== null)) !== caller.repository_id) {
      throw new Error('repository_unverified');
    }
    const terminal = hcGet(caller.hc_address, { env });
    const cwd = cosignCallerCwd(terminal, caller, request);
    if (terminal.turn !== turn || resolveGitCommonDirectory(cwd, undefined, undefined, env) !== join(repo_root, '.git')
      || cosignRegistration(repo_root, env) !== registration) throw new Error('caller_unverified');
    confirm(port);
  };
  const { readSupervisorCosignInitiator } = await import('../../../effects/review/cosign-initiator');
  assertCurrent();
  readSupervisorCosignInitiator(caller, repo_root, env);
  const { runHostCosign } = await import('./cosign');
  const raw = boardHostPorts({ env });
  const host: BoardHostPortsV1 = {
    ...raw,
    seatTerminals(id) {
      if (id !== caller.repository_id) throw new Error('repository_mismatch');
      return raw.seatTerminals(id);
    },
  };
  const result = await runHostCosign({
    request, caller, repo_root, env, host, assertCurrent, assertConnected: () => confirm(port),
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
