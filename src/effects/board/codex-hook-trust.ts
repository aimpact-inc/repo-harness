import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../../core/evidence/is-record';
import { runProcess } from '../process-runner';
import { catalogRpc, SEAT_POOL_MEMBER_MS, withCatalogChannel } from './host-catalog-reader';

/** One command hook of the user's `hooks.json`, as Codex reports it. */
export interface CodexUserHook {
  readonly event: string;
  readonly command: string;
  readonly enabled: boolean;
  /** `trusted`, `modified`, `untrusted` or `managed`. Codex compares the hook with the hash that the user approved. */
  readonly trust: string;
}

function decodeHooks(value: unknown): readonly CodexUserHook[] {
  if (!Array.isArray(value)) throw new Error('Codex did not return a hook list');
  return value.flatMap(entry => {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) throw new Error('Invalid Codex hook entry');
    return entry.hooks.flatMap(hook => {
      if (!isRecord(hook)) throw new Error('Invalid Codex hook');
      if (hook.source !== 'user' || typeof hook.command !== 'string') return [];
      if (typeof hook.eventName !== 'string' || typeof hook.trustStatus !== 'string' || typeof hook.enabled !== 'boolean') {
        throw new Error('Invalid Codex hook');
      }
      return [{ event: hook.eventName, command: hook.command, enabled: hook.enabled, trust: hook.trustStatus }];
    });
  });
}

/** `undefined` when Codex gives no usable answer. The query starts no thread and no model turn. */
export function readCodexUserHooks(command: string, env: NodeJS.ProcessEnv = process.env): readonly CodexUserHook[] | undefined {
  const child = runProcess(process.execPath, [fileURLToPath(import.meta.url), command], {
    cwd: env.HOME ?? env.USERPROFILE ?? homedir(), env, inheritEnv: false, timeoutMs: 2 * SEAT_POOL_MEMBER_MS, processGroup: true,
  });
  if (!child.ok) return undefined;
  try {
    return JSON.parse(child.stdout) as readonly CodexUserHook[];
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const { value } = await withCatalogChannel(process.argv[2]!, ['app-server', '--listen', 'stdio://'],
    { env: process.env }, Date.now() + SEAT_POOL_MEMBER_MS, async channel => {
      const rpc = catalogRpc(channel, false);
      await rpc.request('initialize', { clientInfo: { name: 'repo-harness', version: '1.0.0' } });
      rpc.notify('initialized', {});
      return decodeHooks((await rpc.request('hooks/list', { cwds: [process.cwd()] })).data);
    });
  if (value === undefined) process.exit(1);
  process.stdout.write(`${JSON.stringify(value)}\n`, () => process.exit(0));
}
