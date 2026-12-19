import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { seatModelShapeValid, type AgyCatalogModel } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { signalProcessGroup } from '../process-group-termination';
import { resolveWindowsLaunchTarget, resolveWindowsPathCommand } from '../process-windows-launcher.mjs';
import { withoutSeatMailboxKey } from '../../core/board/seats-dispatch/seat-reset';

export const SEAT_POOL_MEMBER_MS = 15_000;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const CATALOG_EXIT_GRACE_MS = 150;
const AGY_VERSION_TIMEOUT_MS = 30_000;
const AGY_ACP_MINIMUM_VERSION = '1.5.0';
const AGY_CLEAN_MINIMUM_VERSION = '1.5.19';
const NATIVE_CONVERSATION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const STABLE_VERSION = /^\d+\.\d+\.\d+$/u;

type CatalogRecord = Record<string, unknown>;
export interface AgyInstallation {
  readonly kind: 'available';
  readonly via: 'executable';
  readonly command: string;
  readonly version: string;
}
export type AgyProbe =
  | { readonly kind: 'available'; readonly installation: AgyInstallation; readonly models: readonly AgyCatalogModel[] }
  | { readonly kind: 'not_installed' | 'unsupported' | 'signed_out' | 'catalog_unknown' | 'unknown' };

interface HostContext {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
}

function launchTarget(path: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== 'win32') return { command: path, args: [] };
  const target = resolveWindowsLaunchTarget(path, { env });
  if (target?.launchError === null) return target;
  throw new Error('Cannot resolve host executable');
}

export function runHostProbe(path: string, args: readonly string[], context: HostContext, timeoutMs: number): Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const cleanContext = { ...context, env: withoutSeatMailboxKey(context.env) };
  const target = launchTarget(path, cleanContext.env);
  return new Promise(resolve => {
    execFile(target.command, [...target.args, ...args], {
      ...cleanContext, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      const status = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
      resolve({ status, stdout, stderr });
    });
  });
}

interface CatalogChannel {
  request(message: CatalogRecord, matches: (row: CatalogRecord) => boolean): Promise<CatalogRecord>;
  notify(message: CatalogRecord): void;
}

/** One request at a time. Replies and diagnostics never reach the parent process. */
export async function withCatalogChannel<T>(
  path: string,
  args: readonly string[],
  context: HostContext,
  deadline: number,
  query: (channel: CatalogChannel) => Promise<T>,
): Promise<{ readonly value: T | undefined; readonly closed: boolean }> {
  const cleanContext = { ...context, env: withoutSeatMailboxKey(context.env) };
  const target = launchTarget(path, cleanContext.env);
  const child = spawn(target.command, [...target.args, ...args], {
    ...cleanContext, stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true,
  });
  const interrupted = Promise.withResolvers<never>();
  const stop = () => interrupted.reject(new Error('Host catalog reply unavailable'));
  const closed = new Promise<true>(resolve => child.once('close', () => { resolve(true); stop(); }));
  child.once('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
  let pending: { matches: (row: CatalogRecord) => boolean; resolve: (row: CatalogRecord) => void } | undefined;
  let size = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_CATALOG_BYTES) stop();
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('error', stop);
  lines.on('line', line => {
    if (size > MAX_CATALOG_BYTES || line.trim() === '') return;
    try {
      const row: unknown = JSON.parse(line);
      if (isRecord(row) && pending?.matches(row)) {
        const { resolve } = pending;
        pending = undefined;
        resolve(row);
      }
    } catch {
      stop();
    }
  });
  const notify = (message: CatalogRecord) => { child.stdin.write(`${JSON.stringify(message)}\n`); };
  const channel: CatalogChannel = {
    notify,
    request(message, matches) {
      return Promise.race([new Promise<CatalogRecord>(resolve => {
        pending = { matches, resolve };
        notify(message);
      }), interrupted.promise]);
    },
  };
  const value = await Promise.race([query(channel), interrupted.promise]).catch(() => undefined);
  clearTimeout(timer);
  lines.close();
  child.stdin.end();
  const waitForClose = () => Promise.race([closed, delay(Math.max(0, Math.min(CATALOG_EXIT_GRACE_MS, deadline - Date.now())), false)]);
  if (await waitForClose()) return { value, closed: true };
  if (child.pid !== undefined) {
    try {
      if (!signalProcessGroup(child.pid, 'SIGKILL')) child.kill('SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
  child.stdout.destroy();
  return { value, closed: await waitForClose() };
}

export class CatalogRpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export function catalogRpc(channel: CatalogChannel, jsonrpc: boolean) {
  let nextId = 0;
  const protocol = jsonrpc ? { jsonrpc: '2.0' } : {};
  return {
    notify(method: string, params: CatalogRecord) {
      channel.notify({ ...protocol, method, params });
    },
    async request(method: string, params: CatalogRecord): Promise<CatalogRecord> {
      const id = ++nextId;
      const row = await channel.request({ ...protocol, id, method, params }, reply => reply.id === id && reply.method === undefined);
      if (isRecord(row.error) && typeof row.error.code === 'number' && typeof row.error.message === 'string') {
        throw new CatalogRpcError(row.error.code, row.error.message);
      }
      if (!isRecord(row.result) || row.error !== undefined) throw new Error('Invalid host catalog reply');
      return row.result;
    },
  };
}

function locateAgy(env: NodeJS.ProcessEnv): readonly string[] {
  const find = (name: string) => process.platform === 'win32'
    ? resolveWindowsPathCommand(name, { env })?.path ?? null
    : Bun.which(name, { PATH: env.PATH ?? '' });
  const pinned = env.OAR_ANTIGRAVITY_BIN;
  if (pinned) {
    const path = /[/\\]/u.test(pinned) ? (existsSync(pinned) ? resolve(pinned) : null) : find(pinned);
    return path === null ? [] : [path];
  }
  const home = env.HOME ?? homedir();
  const official = process.platform === 'win32'
    ? join(env.LOCALAPPDATA || join(env.USERPROFILE || home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : join(home, '.local', 'bin', 'agy');
  return [...new Set([find('agy'), existsSync(official) ? official : null].filter(path => path !== null))];
}

export async function readAgyInstallation(context: HostContext): Promise<AgyInstallation | {
  readonly kind: 'not_found' | 'unsupported' | 'unknown';
}> {
  const paths = locateAgy(context.env);
  if (paths.length === 0) return { kind: 'not_found' };
  try {
    for (const command of paths) {
      const help = await runHostProbe(command, ['--help'], context, SEAT_POOL_MEMBER_MS);
      if (help.status === null) return { kind: 'unknown' };
      if (help.status !== 0 || !/\bUsage of\b[\s\S]*(?:--conversation|--print-timeout|--remote-agent|\bantigravity-cli\b|Start the Agent Client Protocol \(ACP\) stdio server)/u.test(`${help.stdout}\n${help.stderr}`)) continue;
      const result = await runHostProbe(command, ['--version'], context, AGY_VERSION_TIMEOUT_MS);
      if (result.status === null) return { kind: 'unknown' };
      const version = result.stdout.trim();
      if (result.status === 0 && isAbsolute(command) && STABLE_VERSION.test(version) && Bun.semver.order(version, AGY_ACP_MINIMUM_VERSION) >= 0) {
        return { kind: 'available', via: 'executable', command, version };
      }
    }
    return { kind: 'unsupported' };
  } catch {
    return { kind: 'unknown' };
  }
}

function agySelectors(reply: CatalogRecord) {
  if (!Array.isArray(reply.configOptions) || !reply.configOptions.every(isRecord)) throw new Error('Invalid agy config options');
  return {
    model: reply.configOptions.find(option => option.id === 'model'),
    thought: reply.configOptions.find(option => option.category === 'thought_level'),
  };
}

function choiceValues(option: CatalogRecord): string[] {
  if (!Array.isArray(option.options)) throw new Error('Invalid agy model or effort menu');
  return option.options.map(choice => {
    if (!isRecord(choice) || typeof choice.value !== 'string' || choice.value.trim() === '') throw new Error('Invalid agy menu entry');
    return choice.value;
  });
}

/** The initial reply's thought menu belongs to the selected model; legacy rows report explicit variants. */
function initialAgyMenus(opened: CatalogRecord, ids: readonly string[], current: unknown, levels: readonly string[], hasThought: boolean) {
  const menus = new Map<string, readonly string[] | null>();
  const reported = new Map<string, string[]>();
  const bare = new Set<string>();
  const legacy = isRecord(opened.models) && Array.isArray(opened.models.availableModels) ? opened.models.availableModels : [];
  for (const row of legacy) {
    if (!isRecord(row) || typeof row.modelId !== 'string' || !seatModelShapeValid('agy', row.modelId)) continue;
    const id = row.modelId;
    if (ids.includes(id)) {
      bare.add(id);
      continue;
    }
    const families = ids.filter(family => id.startsWith(`${family}-`) && id.length > family.length + 1);
    const [family] = families;
    if (families.length === 1 && family !== undefined) {
      const menu = reported.get(family) ?? [];
      const level = id.slice(family.length + 1);
      if (!menu.includes(level)) menu.push(level);
      reported.set(family, menu);
    } else {
      menus.set(id, null);
    }
  }
  return new Map([
    ...ids.map(id => {
      const menu = id === current && levels.length > 0 ? levels : reported.get(id);
      const missing = (hasThought || reported.size > 0) && !bare.has(id);
      return [id, menu ?? (missing ? null : [])] as const;
    }),
    ...menus,
  ]);
}

async function readAgyMenus(rpc: ReturnType<typeof catalogRpc>, opened: CatalogRecord, sessionId: string): Promise<readonly AgyCatalogModel[]> {
  const { model: selector, thought } = agySelectors(opened);
  if (selector === undefined) throw new Error('agy did not report a model catalog');
  const ids = choiceValues(selector);
  const current = selector.currentValue;
  const levels = thought === undefined ? [] : choiceValues(thought);
  const effort = thought?.currentValue;
  const menus = initialAgyMenus(opened, ids, current, levels, thought !== undefined);

  if (typeof current === 'string' && ids.includes(current)
    && (thought === undefined || (typeof thought.id === 'string' && typeof effort === 'string' && levels.includes(effort)))) {
    const setOption = async (configId: string, value: string) => agySelectors(await rpc.request('session/set_config_option', { sessionId, configId, value }));
    let restore = false;
    try {
      for (const id of new Set(ids)) {
        const first = !restore;
        restore = true;
        try {
          const { model, thought: selectedThought } = await setOption('model', id);
          if (model?.currentValue !== id) throw new Error('agy did not select the model');
          const selectedLevels = selectedThought === undefined ? [] : choiceValues(selectedThought);
          menus.set(id, selectedThought !== undefined && selectedLevels.length === 0 ? null : selectedLevels);
        } catch (error) {
          if (first && error instanceof CatalogRpcError && error.code === -32601) {
            restore = false;
            break;
          }
          menus.set(id, null);
        }
      }
    } finally {
      if (restore) {
        const { model, thought: restoredThought } = await setOption('model', current);
        if (model?.currentValue !== current) throw new Error('agy did not restore the model');
        if (thought === undefined && restoredThought !== undefined) throw new Error('agy did not restore the effort menu');
        if (thought !== undefined) {
          if (typeof effort !== 'string' || typeof restoredThought?.id !== 'string' || !choiceValues(restoredThought).includes(effort)) {
            throw new Error('agy did not report the original effort');
          }
          const confirmed = await setOption(restoredThought.id, effort);
          if (confirmed.model?.currentValue !== current || confirmed.thought?.currentValue !== effort) {
            throw new Error('agy did not restore the effort');
          }
        }
      }
    }
  }

  const models = new Map<string, AgyCatalogModel>();
  for (const [id, menu] of menus) {
    if (seatModelShapeValid('agy', id)) models.set(id, { id, efforts: menu?.filter(level => seatModelShapeValid('agy', level)) ?? null });
  }
  // Only form launch variants from effort values the host reported for that model.
  for (const { id, efforts } of [...models.values()]) {
    for (const effort of efforts ?? []) {
      const variant = `${id}-${effort}`;
      if (!menus.has(variant) && seatModelShapeValid('agy', variant)) models.set(variant, { id: variant, efforts: [effort] });
    }
  }
  return [...models.values()];
}

function usesDefaultAgyProfile(env: NodeJS.ProcessEnv): boolean {
  const windows = process.platform === 'win32';
  const value = (name: string) => windows
    ? Object.entries(env).find(([key, setting]) => key.toUpperCase() === name && setting !== undefined)?.[1]
    : env[name];
  const profile = value('GEMINI_HOME');
  if (!profile) return true;
  const home = value(windows ? 'USERPROFILE' : 'HOME');
  if (!home) return false;
  const native = resolve(home, '.gemini');
  const requested = resolve(profile);
  return windows ? requested.toLowerCase() === native.toLowerCase() : requested === native;
}

type AgyCatalogRead =
  | { readonly kind: 'ok'; readonly models: readonly AgyCatalogModel[] }
  | { readonly kind: 'signed_out' | 'unknown' };

export async function readNativeAgyCatalog(installation: AgyInstallation, context: HostContext & { readonly cwd: string }): Promise<AgyCatalogRead> {
  const deadline = Date.now() + SEAT_POOL_MEMBER_MS;
  let openedId: string | undefined;
  let observation: Awaited<ReturnType<typeof withCatalogChannel<AgyCatalogRead>>>;
  try {
    observation = await withCatalogChannel(installation.command, ['acp', '--process-per-session'], context, deadline, async channel => {
      const rpc = catalogRpc(channel, true);
      const initialized = await rpc.request('initialize', {
        protocolVersion: 1, clientInfo: { name: 'repo-harness', version: '1.0.0' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      if (initialized.protocolVersion !== 1) return { kind: 'unknown' };
      let opened: CatalogRecord;
      try {
        opened = await rpc.request('session/new', { cwd: context.cwd, mcpServers: [] });
      } catch (error) {
        if (error instanceof CatalogRpcError && (error.code === -32000 || /auth(?:entication)?|log(?:ged)? ?in/iu.test(error.message))) {
          return { kind: 'signed_out' };
        }
        return { kind: 'unknown' };
      }
      if (typeof opened.sessionId !== 'string' || opened.sessionId === '') return { kind: 'unknown' };
      openedId = opened.sessionId;
      try {
        return { kind: 'ok', models: await readAgyMenus(rpc, opened, opened.sessionId) };
      } finally {
        const caps = initialized.agentCapabilities;
        const session = isRecord(caps) ? caps.sessionCapabilities : undefined;
        if (isRecord(session) && (session.close === true || isRecord(session.close))) {
          await rpc.request('session/close', { sessionId: opened.sessionId }).catch(() => undefined);
        }
      }
    });
  } catch {
    return { kind: 'unknown' };
  }
  const remaining = deadline - Date.now();
  if (observation.closed && remaining > 0 && openedId !== undefined && NATIVE_CONVERSATION_ID.test(openedId)
    && usesDefaultAgyProfile(context.env) && Bun.semver.order(installation.version, AGY_CLEAN_MINIMUM_VERSION) >= 0) {
    // Closing ACP can leave a saved conversation. Clean only the one created in this read.
    try {
      await runHostProbe(installation.command, ['conversations', 'clean', '--yes', openedId], context, remaining);
    } catch {
      // Cleanup does not change the catalog result.
    }
  }
  return observation.value ?? { kind: 'unknown' };
}
