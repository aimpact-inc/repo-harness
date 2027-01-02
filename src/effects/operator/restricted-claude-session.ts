import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { isRecord } from '../../core/evidence/is-record';
import { restrictedClaudeConfigurationArgs } from '../../core/operator/restricted-claude-launch';
import { terminateProcessGroup } from '../process-group-termination';
import { resolveWindowsPathCommand } from '../process-windows-launcher.mjs';

export interface ClaudeSessionOptions {
  readonly cwd: string;
  readonly launchArgs: readonly string[];
  readonly excludeUserSettings: boolean;
  readonly appendSystemPrompt: string;
  /** Absent for the account default. */
  readonly model?: string;
  readonly resume?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mcpServer?: ClaudeMcpServer;
}

export interface ClaudeMcpServer {
  readonly name: string;
  readonly type: 'http';
  readonly url: string;
  readonly headers: Record<string, string>;
}

interface ClaudeToolUse {
  readonly name: string;
  readonly state: 'running' | 'ok' | 'failed';
}

interface ClaudeTurnView {
  readonly text: readonly string[];
  readonly tools: readonly ClaudeToolUse[];
  readonly model: string | null;
}

interface ClaudeTurnResult extends ClaudeTurnView {
  readonly state: 'completed' | 'aborted' | 'failed';
}

export interface ClaudeSession {
  readonly id: string;
  readonly closed: boolean;
  /** Exact process-group/tree confirmation when available, not merely a closed stream. */
  readonly cleanupConfirmed?: boolean;
  readonly view: () => ClaudeTurnView | null;
  readonly prompt: (text: string, options: {
    readonly inputId: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
  }) => Promise<ClaudeTurnResult>;
  readonly dispose: () => Promise<void>;
}

const OPEN_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE_MS = 500;
const WINDOWS = process.platform === 'win32';

function comparable(path: string): string {
  return WINDOWS ? path.toLowerCase() : path;
}

function contains(directory: string, cwd: string): boolean {
  const path = relative(comparable(directory), comparable(cwd));
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function claudePaths(env: NodeJS.ProcessEnv, cwd: string) {
  const read = (key: string) => WINDOWS ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : env[key];
  const home = resolve(cwd, read(WINDOWS ? 'USERPROFILE' : 'HOME') || homedir());
  return { home, config: resolve(cwd, read('CLAUDE_CONFIG_DIR') || join(home, '.claude')) };
}

async function canonicalIfPresent(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
    throw error;
  }
}

async function claudeMemoryExclusions({ home, config }: ReturnType<typeof claudePaths>, cwd: string): Promise<readonly string[]> {
  const [realCwd, realHome, realConfig] = await Promise.all([canonicalIfPresent(cwd), canonicalIfPresent(home), canonicalIfPresent(config)]);
  // Claude's ancestor scan can load a symlink to the user config as project config.
  for (const candidate of WINDOWS && realCwd !== cwd ? [cwd, realCwd] : [realCwd]) {
    if ((contains(realHome, realCwd) && !contains(home, candidate)) ||
        (contains(realConfig, realCwd) && !contains(config, candidate))) {
      throw new Error('Claude user directory has an aliased ancestor');
    }
    for (let ancestor = candidate; ; ancestor = dirname(ancestor)) {
      const path = join(ancestor, '.claude');
      if (comparable(path) !== comparable(config) && comparable(await canonicalIfPresent(path)) === comparable(realConfig)) {
        throw new Error('Claude user directory has an aliased ancestor');
      }
      if (dirname(ancestor) === ancestor) break;
    }
  }
  return [...new Set([join(home, '.claude', '**'), join(config, '**'), join(home, 'CLAUDE.md'), join(home, 'CLAUDE.local.md')])]
    .map(path => WINDOWS ? path.replaceAll('\\', '/') : path);
}

async function executableFile(path: string) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    if (!WINDOWS) await access(path, constants.X_OK);
    return { command: path, args: [], mtimeMs: info.mtimeMs };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

async function resolveClaude(env: NodeJS.ProcessEnv, home: string) {
  const pathTarget = resolveWindowsPathCommand('claude', {
    env, label: 'claude', requireDirectLaunch: true, failOnRefusal: true,
    packageBin: { packageName: '@anthropic-ai/claude-code', binName: 'claude' },
  });
  if (pathTarget !== null) return pathTarget;
  const native = await executableFile(join(home, '.local', 'bin', WINDOWS ? 'claude.exe' : 'claude'));
  if (native !== null || process.platform !== 'darwin') return native;
  // Desktop-only installations keep versioned CLI bundles outside PATH.
  const root = join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  const versions = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const ordered = versions.filter(version => version.isDirectory()).map(version => version.name)
    .filter(version => /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version))
    .sort((left, right) => Bun.semver.order(right, left));
  for (const version of ordered) {
    const directory = join(root, version);
    const builds = await readdir(directory, { withFileTypes: true });
    const found = await Promise.all(builds.filter(build => build.isDirectory()).map(build =>
      executableFile(join(directory, build.name, 'claude.app', 'Contents', 'MacOS', 'claude')),
    ));
    const newest = found.filter(target => target !== null).sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
    if (newest !== undefined) return newest;
  }
  return null;
}

function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  // The operator can itself run under Claude. Its child starts an independent session.
  const markers = new Set([
    'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
    'CLAUDE_CODE_CHROME_MCP_ORG_DENIED', 'CLAUDE_CODE_EVAL_INTERVIEW_SESSION', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
    'CLAUDE_CODE_HOST_WORKTREE', 'CLAUDE_CODE_HOST_WORKTREE_FENCE', 'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'ENABLE_CLAUDEAI_MCP_SERVERS',
  ]);
  for (const key of Object.keys(child)) {
    if (markers.has(WINDOWS ? key.toUpperCase() : key)) delete child[key];
  }
  return { ...child, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

class ClaudeTurn {
  readonly end = Promise.withResolvers<ClaudeTurnResult['state']>();
  private readonly text: string[] = [];
  private readonly tools = new Map<string, ClaudeToolUse>();
  private partial = '';
  private model: string | null = null;
  private refused = false;

  view(): ClaudeTurnView {
    return { text: this.partial ? [...this.text, this.partial] : [...this.text], tools: [...this.tools.values()], model: this.model };
  }

  private modelReported(value: unknown): void {
    if (typeof value === 'string' && value.length > 0 && value !== '<synthetic>') this.model = value;
  }

  private toolStarted(value: Record<string, unknown>): void {
    if (value.type === 'tool_use' && typeof value.id === 'string' && typeof value.name === 'string' && !this.tools.has(value.id)) {
      this.tools.set(value.id, { name: value.name, state: 'running' });
    }
  }

  receive(frame: Record<string, unknown>, id: string): void {
    const root = frame.parent_tool_use_id == null;
    const message = record(frame.message);
    if (frame.type === 'assistant') {
      if (frame.is_api_error_message === true || message.model === '<synthetic>') {
        if (root) this.refused = true;
        return;
      }
      if (root) {
        this.modelReported(message.model);
        this.refused = message.stop_reason === 'refusal';
      }
      for (const block of records(message.content)) {
        this.toolStarted(block);
        if (root && block.type === 'text' && typeof block.text === 'string') {
          this.text.push(block.text);
          this.partial = '';
        }
      }
    } else if (frame.type === 'stream_event') {
      const event = record(frame.event);
      if (event.type === 'message_start' && root) {
        this.partial = '';
        this.modelReported(record(event.message).model);
      }
      if (event.type === 'content_block_start') {
        const block = record(event.content_block);
        this.toolStarted(block);
        if (root && block.type === 'text' && typeof block.text === 'string') this.partial = block.text;
      }
      const delta = record(event.delta);
      if (root && event.type === 'content_block_delta' && delta.type === 'text_delta' && typeof delta.text === 'string') {
        this.partial += delta.text;
      }
    } else if (frame.type === 'user') {
      for (const block of records(message.content)) {
        if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const tool = this.tools.get(block.tool_use_id);
        if (tool) this.tools.set(block.tool_use_id, { ...tool, state: block.is_error === true ? 'failed' : 'ok' });
      }
    } else if (frame.type === 'result' && root) {
      const completed = frame.session_id === id && frame.subtype === 'success' &&
        frame.is_error === false && frame.stop_reason !== 'refusal' && !this.refused;
      this.end.resolve(completed ? 'completed' : 'failed');
    }
  }
}

/** Own the print-mode process and keep private control responses off the public turn surface. */
function startProcess(
  command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, id: string,
) {
  const child = spawn(command, args, { cwd, env, detached: !WINDOWS, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const exited = Promise.withResolvers<void>();
  let childExited = false;
  let cleanupConfirmed = false;
  let active: ClaudeTurn | null = null;
  let pending: { readonly id: string; readonly resolve: (value: Record<string, unknown> | null) => void } | null = null;
  let stopping: Promise<void> | null = null;

  const write = (value: object) => child.stdin.write(`${JSON.stringify(value)}\n`);
  const dispose = (): Promise<void> => stopping ??= (async () => {
    pending?.resolve(null);
    try {
      let reclaimed=child.pid===undefined;
      if (child.pid !== undefined && (!WINDOWS || !childExited)) {
        // Windows can only reach the tree while its root still exists.
        const result = await terminateProcessGroup(child.pid, TERMINATION_GRACE_MS, { initialSignal: WINDOWS ? 'SIGKILL' : 'SIGTERM' });
        reclaimed=result.confirmed;
        if (!result.confirmed && (!WINDOWS || !childExited)) throw new Error('Claude process cleanup failed');
      }
      await exited.promise;
      cleanupConfirmed=reclaimed;
    } finally {
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
    }
  })();

  const onExit = () => {
    childExited = true;
    exited.resolve();
    pending?.resolve(null);
    active?.end.resolve('failed');
    void dispose().catch(() => {});
  };
  child.once('exit', onExit);
  child.once('error', onExit);
  child.stdin.on('error', () => {
    pending?.resolve(null);
    active?.end.resolve('failed');
    void dispose().catch(() => {});
  });
  lines.on('line', line => {
    let frame: Record<string, unknown>;
    try { frame = record(JSON.parse(line)); } catch { return; }
    if (frame.type === 'control_response') {
      const answer = record(frame.response);
      if (pending !== null && answer.request_id === pending.id) {
        pending.resolve(answer.subtype === 'success' ? record(answer.response) : null);
      }
    } else if (frame.type === 'result' && pending !== null) {
      pending.resolve(null);
    } else {
      active?.receive(frame, id);
    }
  });

  const control = async (subtype: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const requestId = randomUUID();
    const answer = Promise.withResolvers<Record<string, unknown> | null>();
    const timeout = () => answer.resolve(null);
    if (stopping !== null || signal.aborted) throw new Error('Claude session unavailable');
    pending = { id: requestId, resolve: answer.resolve };
    signal.addEventListener('abort', timeout, { once: true });
    try {
      write({ type: 'control_request', request_id: requestId, request: { subtype } });
      const result = await answer.promise;
      if (result === null) throw new Error('Claude session unavailable');
      return result;
    } finally {
      pending = null;
      signal.removeEventListener('abort', timeout);
    }
  };

  const session: ClaudeSession = {
    id,
    get closed() { return stopping !== null; },
    get cleanupConfirmed(){return cleanupConfirmed;},
    view: () => active?.view() ?? null,
    async prompt(text, { inputId, signal, timeoutMs }) {
      if (stopping !== null || active !== null) throw new Error('Claude session unavailable');
      const turn = new ClaudeTurn();
      active = turn;
      const abort = () => turn.end.resolve('aborted');
      const timer = setTimeout(() => turn.end.resolve('failed'), timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) abort();
        else write({ type: 'user', uuid: inputId, message: { role: 'user', content: [{ type: 'text', text }] } });
        const state = await turn.end.promise;
        if (state !== 'completed') await dispose();
        return { ...turn.view(), state };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        active = null;
      }
    },
    dispose,
  };
  return { session, control };
}

/** The same executable discovery used by the actual restricted launch; no inference process starts. */
export async function restrictedClaudeAvailable(env: NodeJS.ProcessEnv, home: string): Promise<boolean> {
  return (await resolveClaude(childEnvironment(env), home)) !== null;
}

export async function openRestrictedClaudeSession(
  options: ClaudeSessionOptions,
  executable?: { readonly command: string; readonly args: readonly string[] },
): Promise<ClaudeSession> {
  const env = childEnvironment(options.env ?? process.env);
  const cwd = resolve(options.cwd);
  const paths = claudePaths(env, cwd);
  const exclusions = await claudeMemoryExclusions(paths, cwd);
  const target = executable ?? await resolveClaude(env, paths.home);
  if (target === null) throw new Error('Claude executable unavailable');
  const id = options.resume ?? randomUUID();
  const args = [
    ...target.args, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--replay-user-messages', '--include-partial-messages',
    options.resume === undefined ? `--session-id=${id}` : `--resume=${id}`,
    ...(options.model === undefined ? [] : [`--model=${options.model}`]),
    '--append-system-prompt', options.appendSystemPrompt, '--permission-prompts', 'none',
    ...restrictedClaudeConfigurationArgs(options.excludeUserSettings, exclusions),
    ...options.launchArgs,
  ];
  const directory = options.mcpServer === undefined ? null : await mkdtemp(join(tmpdir(), 'rh-claude-mcp-'));
  let session: ClaudeSession | undefined;
  try {
    if (directory !== null && options.mcpServer !== undefined) {
      const { name, ...server } = options.mcpServer;
      const path = join(directory, 'mcp.json');
      // Do not put the loopback bearer token in the process arguments.
      await writeFile(path, JSON.stringify({ mcpServers: { [name]: server } }), { mode: 0o600 });
      args.push('--mcp-config', path);
    }
    const opened = startProcess(target.command, args, cwd, env, id);
    session = opened.session;
    const signal = AbortSignal.timeout(OPEN_TIMEOUT_MS);
    await opened.control('initialize', signal);
    if (options.resume !== undefined) {
      const status = await opened.control('get_status', signal);
      const rows = records(status.sections).flatMap(section => records(section.rows));
      if (rows.find(row => row.label === 'Session ID')?.value !== id) throw new Error('Claude did not confirm the resumed session');
    }
    if (directory !== null) await rm(directory, { recursive: true, force: true });
    return session;
  } catch (error) {
    try {
      await session?.dispose();
    } finally {
      if (directory !== null) await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }
}

export const DEFAULT_CLAUDE_DISPOSE_TIMEOUT_MS = 10_000;

/** A runtime whose dispose hangs must not keep its repository locked to one run or repair. */
export async function disposeClaudeSessionBounded(
  session: ClaudeSession,
  timeoutMs: number = DEFAULT_CLAUDE_DISPOSE_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    session.dispose().catch(() => {}),
    new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}
