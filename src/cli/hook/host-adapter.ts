import { lstatSync, realpathSync, statSync } from 'fs';
import { dirname, isAbsolute, join } from 'path';
import { CMD_MANAGED_HOOK_PREFIX } from '../../core/adoption/managed-hook-config';
import { FORMER_OPT_IN_MARKER_PATH } from '../../core/adoption/minimum-harness-version';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { POLICY_PATH } from '../../core/workflow/policy-schema';
import { shellQuote } from '../../core/shell-quote';
import { HookPayloadError, parseHookPayload, payloadValue, type HookPayload } from './hook-input';
import { HOST_RENDERERS, type HookOutcome, type HostOutput } from './hook-protocol';
import type { HookEvent, Route, RouteHost, RouteId } from './route-registry';

interface HostCapabilities {
  readonly handoff: 'clear' | 'relaunch' | false;
  readonly sessionRecord: boolean;
  readonly ask: boolean;
}

export interface HostAdapter {
  readonly decode: (input: string | Buffer | undefined, tuple: Pick<Route, 'event' | 'routeId'>) => HookPayload;
  readonly render: (outcome: HookOutcome) => HostOutput & { readonly exitCode: number };
  readonly capabilities: HostCapabilities;
}

const LEGACY_CAPABILITIES: HostCapabilities = { handoff: false, sessionRecord: false, ask: false };

function legacyAdapter(host: keyof typeof HOST_RENDERERS, capabilities: Partial<HostCapabilities>): HostAdapter {
  return {
    decode: parseHookPayload,
    render: outcome => ({ ...HOST_RENDERERS[host](outcome), exitCode: outcome.exitCode }),
    capabilities: { ...LEGACY_CAPABILITIES, ...capabilities },
  };
}

function decodeOptionalField<T extends 'boolean' | 'string'>(
  wire: HookPayload,
  camel: string,
  snake: string,
  expectedType: T,
): (T extends 'boolean' ? boolean : string) | undefined {
  const camelValue = Object.hasOwn(wire, camel) ? wire[camel] : undefined;
  const snakeValue = Object.hasOwn(wire, snake) ? wire[snake] : undefined;
  if (camelValue !== undefined && typeof camelValue !== expectedType) {
    throw new HookPayloadError(`${camel} must be a ${expectedType}`);
  }
  if (snakeValue !== undefined && typeof snakeValue !== expectedType) {
    throw new HookPayloadError(`${snake} must be a ${expectedType}`);
  }
  if (camelValue !== undefined && snakeValue !== undefined && camelValue !== snakeValue) {
    throw new HookPayloadError(`${camel} and ${snake} must match`);
  }
  return (camelValue ?? snakeValue) as (T extends 'boolean' ? boolean : string) | undefined;
}

function decodeAntigravity(input: string | Buffer | undefined, tuple: Pick<Route, 'event' | 'routeId'>): HookPayload {
  const wire = parseHookPayload(input);
  const parentConversationId = decodeOptionalField(wire, 'parentConversationId', 'parent_conversation_id', 'string');
  const rootConversationId = decodeOptionalField(wire, 'rootConversationId', 'root_conversation_id', 'string');
  const payload = {
    cwd: wire.cwd,
    ...(Object.hasOwn(wire, 'workspacePaths') ? { workspace_paths: wire.workspacePaths } : {}),
    session_id: wire.conversationId,
    transcript_path: wire.transcriptPath,
    ...(parentConversationId !== undefined ? { parent_conversation_id: parentConversationId } : {}),
    ...(rootConversationId !== undefined ? { root_conversation_id: rootConversationId } : {}),
  };
  if (tuple.event === 'SessionStart') return { ...payload, source: 'startup' };
  if (tuple.event === 'Stop') {
    const fullyIdle = decodeOptionalField(wire, 'fullyIdle', 'fully_idle', 'boolean');
    const terminationReason = decodeOptionalField(wire, 'terminationReason', 'termination_reason', 'string');
    return {
      ...payload,
      stop_hook_active: wire.executionNum !== 0,
      ...(fullyIdle !== undefined ? { fully_idle: fullyIdle } : {}),
      ...(terminationReason !== undefined ? { termination_reason: terminationReason } : {}),
    };
  }
  // PreInvocation uses the common fields for the inbox route.
  return payload;
}

export function antigravityEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set([
    'HOME',
    'PATH',
    'TMPDIR',
    'BUN_INSTALL',
    'HOOK_HOST',
    'HC_SOCKET',
    'HC_SESSION',
    'HC_TERMINAL_ID',
    'REPO_HARNESS_HOME',
  ]);
  const windows = process.platform === 'win32';
  if (windows) {
    for (const name of ['USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT']) allowed.add(name);
  }
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = windows ? key.toUpperCase() : key;
    return allowed.has(name) || name === 'REPO_HARNESS_SEAT' || name.startsWith('REPO_HARNESS_SEAT_');
  }));
}

type AntigravityRepository =
  | { readonly status: 'opted-in'; readonly cwd: string; readonly repoRoot: string }
  | { readonly status: 'former-marker'; readonly repoRoot: string }
  | { readonly status: 'not-in-git-repo' | 'non-opt-in'; readonly repoRoot: string | null };

function canonicalDirectory(value: unknown, label: string): string {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new HookPayloadError(`${label} must be absolute`);
  }
  const dir = realpathSync(value);
  if (!statSync(dir).isDirectory()) throw new HookPayloadError(`${label} must be a directory`);
  return dir;
}

/**
 * A workspace folder that no longer exists (a reclaimed worktree, a broken link) holds no files, so it is skipped.
 * Every other unresolvable entry still fails closed.
 */
function existingWorkspace(entry: unknown): string | null {
  try {
    return canonicalDirectory(entry, 'workspacePaths entry');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function findAntigravityRepository(dir: string): { readonly status: 'opted-in' | 'former-marker' | 'non-opt-in'; readonly repoRoot: string } | { readonly status: 'not-in-git-repo'; readonly repoRoot: null } {
  for (let current = dir; ; current = dirname(current)) {
    const git = lstatSync(join(current, '.git'), { throwIfNoEntry: false });
    if (git) {
      if (!git.isDirectory() && !git.isFile()) throw new HookPayloadError('invalid .git entry');
      const has = (marker: string) => lstatSync(join(current, marker), { throwIfNoEntry: false }) !== undefined;
      return { status: has(POLICY_PATH) ? 'opted-in' : has(FORMER_OPT_IN_MARKER_PATH) ? 'former-marker' : 'non-opt-in', repoRoot: current };
    }
    if (dirname(current) === current) return { status: 'not-in-git-repo', repoRoot: null };
  }
}

/**
 * Resolve the opted-in repository across `cwd` and `workspacePaths`, keeping the canonical command `cwd`. A repository
 * with only the former marker comes first: a tool call can reach each folder, and no policy guards that one.
 */
export function resolveAntigravityRepository(payload: HookPayload): AntigravityRepository {
  const rawCwd = payloadValue(payload, 'cwd');
  const rawWorkspaces = payloadValue(payload, 'workspace_paths');
  // agy sends an empty cwd when the conversation has no workspace. With no workspace entries either, no repository can apply.
  if (rawCwd === '' && (rawWorkspaces === undefined || (Array.isArray(rawWorkspaces) && rawWorkspaces.length === 0))) {
    return { status: 'not-in-git-repo', repoRoot: null };
  }
  const cwd = canonicalDirectory(rawCwd, 'cwd');
  const candidates = [cwd];
  const seen = new Set<string>(candidates);
  if (rawWorkspaces !== undefined) {
    if (!Array.isArray(rawWorkspaces)) throw new HookPayloadError('workspacePaths must be an array');
    for (const entry of rawWorkspaces) {
      const dir = existingWorkspace(entry);
      if (dir !== null && !seen.has(dir)) {
        seen.add(dir);
        candidates.push(dir);
      }
    }
  }
  const optedIn = new Set<string>();
  let nonOptInRoot: string | null = null;
  for (const dir of candidates) {
    const found = findAntigravityRepository(dir);
    if (found.status === 'former-marker') return { status: 'former-marker', repoRoot: found.repoRoot };
    if (found.status === 'opted-in') optedIn.add(found.repoRoot);
    else if (found.status === 'non-opt-in' && nonOptInRoot === null) nonOptInRoot = found.repoRoot;
  }
  if (optedIn.size > 1) throw new HookPayloadError('multiple opted-in repositories in workspacePaths');
  const [repoRoot] = optedIn;
  if (repoRoot !== undefined) return { status: 'opted-in', cwd, repoRoot };
  if (nonOptInRoot !== null) return { status: 'non-opt-in', repoRoot: nonOptInRoot };
  return { status: 'not-in-git-repo', repoRoot: null };
}

function renderAntigravity(outcome: HookOutcome): ReturnType<HostAdapter['render']> {
  const emit = (value: Record<string, unknown>) => ({ stdout: `${JSON.stringify(value)}\n`, stderr: '', exitCode: 0 });
  if (outcome.reason === 'unknown-route' || outcome.reason === 'unsupported-host-route') {
    return { stdout: '', stderr: 'repo-harness-hook: invalid Antigravity route\n', exitCode: outcome.exitCode };
  }
  // Lifecycle hooks do not stop the host; the refusal is an operator diagnostic.
  if (outcome.reason === 'former-marker') return { stdout: '', stderr: outcome.diagnostics, exitCode: 0 };
  if (outcome.event === 'Stop' && outcome.reason === 'blocked') {
    return emit({ decision: 'continue', reason: outcome.diagnostics.trimEnd() });
  }
  if ((outcome.event === 'SessionStart' || outcome.event === 'UserPromptSubmit') && outcome.exitCode === 0) {
    const context = [outcome.additionalContext, outcome.systemMessage].filter(Boolean).join('\n');
    if (context) return emit({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  }
  // Empty tool and Stop responses leave permission and termination to Antigravity.
  return { stdout: '', stderr: '', exitCode: 0 };
}

export const HOST_ADAPTERS: Readonly<Record<RouteHost, HostAdapter>> = Object.freeze({
  claude: legacyAdapter('claude', { handoff: 'clear', sessionRecord: true, ask: true }),
  codex: legacyAdapter('codex', { sessionRecord: true }),
  pi: legacyAdapter('pi', { handoff: 'clear', sessionRecord: true }),
  antigravity: {
    decode: decodeAntigravity,
    render: renderAntigravity,
    capabilities: { handoff: 'relaunch', sessionRecord: true, ask: false },
  },
});

/** Shell short-circuit emitted before Git/Bun startup for seat-only hook routes. */
export function seatHookShellGuard(event: HookEvent, routeId: RouteId, shell: 'posix' | 'cmd' | 'powershell'): string {
  if (shell === 'posix') {
    if (event === 'UserPromptSubmit' && routeId === 'inbox') {
      return `[ -n "\${${SEAT_ENV}-}\${${SEAT_MAILBOX_KEY_ENV}-}" ] || exit 0; `;
    }
    return '';
  }
  if (shell === 'powershell') {
    if (event === 'UserPromptSubmit' && routeId === 'inbox') {
      return `if (-not $env:${SEAT_ENV} -and -not $env:${SEAT_MAILBOX_KEY_ENV}) { exit 0 }; `;
    }
    return '';
  }
  // Wrap `if ... exit /b 0` in parentheses so CMD does not swallow `& set ...` into the `if` body.
  if (event === 'UserPromptSubmit' && routeId === 'inbox') {
    return `(if not defined ${SEAT_ENV} if not defined ${SEAT_MAILBOX_KEY_ENV} exit /b 0) & `;
  }
  return '';
}

/** Command used for one Antigravity handler in hooks.json. */
export function renderAntigravityHookCommand(
  bun: string,
  entry: string,
  event: HookEvent,
  routeId: RouteId,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    // CMD expands percent and (with delayed expansion) exclamation marks inside quotes.
    if (/["%!\x00-\x1f]/.test(bun) || /["%!\x00-\x1f]/.test(entry)) {
      throw new Error('Cannot render the Antigravity hook for a runtime path with CMD expansion or control characters.');
    }
    return String.raw`${CMD_MANAGED_HOOK_PREFIX}${seatHookShellGuard(event, routeId, 'cmd')}set "HOOK_HOST=antigravity" && "${bun}" --no-env-file --config=\\.\nul "${entry}" ${event} --route ${routeId}`;
  }
  return `${seatHookShellGuard(event, routeId, 'posix')}HOOK_HOST=antigravity exec ${shellQuote(bun)} --no-env-file --config='/dev/null' ${shellQuote(entry)} ${event} --route ${routeId}`;
}
