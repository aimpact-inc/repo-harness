import * as fs from 'fs';
import * as path from 'path';
import { getRoute, routeSupportsHost, type HookEvent, type HookHandlerId, type RouteHost, type RouteId } from './route-registry';
import { AntigravityToolInputError, HOST_ADAPTERS, antigravityEnvironment, resolveAntigravityRepository } from './host-adapter';
import { getHandlerForRoute } from './handler-registry';
import { budgetSessionContext } from './session-context-budget';
import { writeAllSync } from '../../effects/write-all-sync';
import { createHookEventTelemetry } from './event-telemetry';
import type { HookHandlerResult, HookPermission } from './handler-contract';
import { HookPayloadError, hookIdentity, payloadString, type HookIdentity, type HookPayload } from './hook-input';
import type { HookOutcome } from './hook-protocol';
import { FORMER_OPT_IN_MARKER_PATH, WORKFLOW_MARKER_GATE_EVENTS, formerMarkerRefusal } from '../../core/adoption/minimum-harness-version';
import { POLICY_PATH } from '../../core/workflow/policy-schema';
import { inspectWorkflowMarker } from '../../effects/adoption/workflow-marker';
import { gitExecFileSync } from '../../effects/git/runner';

export const HOOK_COMMAND_NAME = 'repo-harness-hook';
const HOOK_HOSTS = Object.keys(HOST_ADAPTERS);

export interface RunHookOptions {
  readonly event: HookEvent;
  readonly routeId: RouteId;
  readonly cwd?: string;
  readonly input?: string | Buffer;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunHookResult {
  readonly exitCode: number;
  readonly reason: string;
  readonly repoRoot?: string;
  readonly handler?: HookHandlerId;
}

export function resolveRepoRoot(cwd: string): string | null {
  try {
    const out = gitExecFileSync(['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The managed command already ran `git rev-parse --show-toplevel` in the hook
 * cwd and exported the result, so a managed call spawns no second git. A
 * direct call without `HOOK_REPO_ROOT` resolves from its cwd.
 */
export function resolveHookRepoRoot(cwd: string, env: NodeJS.ProcessEnv): string | null {
  const explicit = env.HOOK_REPO_ROOT?.trim();
  if (!explicit) return resolveRepoRoot(cwd);
  try {
    return fs.realpathSync(explicit);
  } catch {
    return null;
  }
}

/**
 * The repository opt-in decision. The managed host command repeats this test
 * in sh so that a repository without the policy file never starts the hook bin.
 */
export function isOptIn(repoRoot: string): boolean {
  return fs.existsSync(path.join(repoRoot, POLICY_PATH));
}

function hostFrom(env: NodeJS.ProcessEnv): RouteHost | null {
  const host = env.HOOK_HOST;
  return host && Object.hasOwn(HOST_ADAPTERS, host) ? host as RouteHost : null;
}

function writeText(fd: 1 | 2, value: string): void {
  if (value) writeAllSync(fd, value);
}

function outcomeReason(result: HookHandlerResult): string {
  if (result.reason) return result.reason;
  if (result.exitCode === 0) return result.permission?.decision === 'deny' ? 'blocked' : 'ok';
  return result.exitCode === 2 ? 'blocked' : 'handler-exit';
}

interface PreparedHook {
  readonly route: NonNullable<ReturnType<typeof getRoute>>;
  readonly host: RouteHost;
  readonly adapter: (typeof HOST_ADAPTERS)[RouteHost];
  readonly antigravity: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly repoRoot: string;
  readonly payload: HookPayload | undefined;
  readonly handler: ReturnType<typeof getHandlerForRoute>;
  readonly telemetry: ReturnType<typeof createHookEventTelemetry>;
  readonly now: Date;
  readonly emit: (outcome: HookOutcome) => number;
}

function prepareHook(opts: RunHookOptions): { readonly early: RunHookResult } | { readonly ready: PreparedHook } {
  const inputEnv = opts.env ?? process.env;
  const route = getRoute(opts.event, opts.routeId);
  const host = hostFrom(inputEnv);
  if (!host) {
    if (route?.silentOnError) return { early: { exitCode: 0, reason: 'unknown-host' } };
    writeText(2, `${HOOK_COMMAND_NAME}: HOOK_HOST must be one of ${HOOK_HOSTS.join(', ')}\n`);
    return { early: { exitCode: route?.failClosed ? 2 : 1, reason: 'unknown-host' } };
  }
  const adapter = HOST_ADAPTERS[host];
  const antigravity = host === 'antigravity';
  const env = antigravity ? antigravityEnvironment(inputEnv) : inputEnv;
  const emit = (outcome: HookOutcome): number => {
    const output = adapter.render(outcome);
    writeText(2, output.stderr);
    writeText(1, output.stdout);
    return output.exitCode;
  };
  const early = (code: number, reason: string, repoRoot: string | null, diagnostics = '', permission?: HookPermission): { readonly early: RunHookResult } => {
    const exitCode = emit({
      event: opts.event, routeId: opts.routeId, repoRoot, exitCode: code, reason, additionalContext: null, diagnostics, permission,
    });
    return { early: { exitCode, reason, ...(repoRoot ? { repoRoot } : {}) } };
  };
  // Open sessions can retain a released command until the host reloads its hooks.
  // A retired event has no decision. Pi still needs its normal bridge response.
  if (!route && opts.event === 'PreToolUse' && String(opts.routeId) === 'bash') {
    return early(0, 'retired-route', null);
  }
  const refuseFormerMarker = (root: string): { readonly early: RunHookResult } => {
    if (route?.silentOnError) return early(0, 'former-marker', root);
    const message = formerMarkerRefusal(root);
    // Only an admission route denies. Exit 2 on a session or turn event would trap the user.
    return early(route?.failClosed ? 2 : 1, 'former-marker', root, `${HOOK_COMMAND_NAME}: ${message}\n`,
      route?.failClosed ? { decision: 'deny', reason: message } : undefined);
  };

  let repoRoot: string;
  let payload: HookPayload | undefined;
  if (antigravity) {
    try {
      payload = adapter.decode(opts.input, opts);
    } catch (error) {
      const permission = error instanceof AntigravityToolInputError ? { decision: 'deny' as const, reason: error.message } : undefined;
      return early(1, 'invalid-payload', null, '', permission);
    }
    try {
      const repository = resolveAntigravityRepository(payload);
      if (repository.status === 'former-marker') return refuseFormerMarker(repository.repoRoot);
      if (repository.status !== 'opted-in') return early(0, repository.status, repository.repoRoot);
      repoRoot = repository.repoRoot;
      payload = { ...payload, cwd: repository.cwd };
    } catch {
      return early(1, 'repo-lookup-failed', null);
    }
  } else {
    const resolved = resolveHookRepoRoot(opts.cwd ?? process.cwd(), env);
    if (!resolved) return early(0, 'not-in-git-repo', null);
    if (!isOptIn(resolved)) {
      return fs.existsSync(path.join(resolved, FORMER_OPT_IN_MARKER_PATH)) ? refuseFormerMarker(resolved) : early(0, 'non-opt-in', resolved);
    }
    repoRoot = resolved;
  }
  const repair = `Run rh install --target ${host} --location global.`;
  if (!route) {
    return early(2, 'unknown-route', repoRoot, `${HOOK_COMMAND_NAME}: unknown route ${opts.event}.${opts.routeId}. ${repair}\n`);
  }
  if (!routeSupportsHost(route, host)) {
    return early(2, 'unsupported-host-route', repoRoot,
      `${HOOK_COMMAND_NAME}: unsupported-host-route: ${opts.event}.${opts.routeId} is not installed for ${host}. ${repair}\n`);
  }
  // Session and turn events report the gate with exit 1, which does not block. Tool events skip it, so every guard still runs.
  const markerGate = WORKFLOW_MARKER_GATE_EVENTS.has(opts.event) ? inspectWorkflowMarker(repoRoot) : null;
  if (markerGate) return early(1, markerGate.code, repoRoot, `${HOOK_COMMAND_NAME}: ${markerGate.message}\n`);

  const handler = getHandlerForRoute(route);
  const telemetry = createHookEventTelemetry({ repoRoot, event: opts.event, routeId: opts.routeId, pathValue: env.PATH });
  const now = new Date();
  return { ready: { route, host, adapter, antigravity, env, repoRoot, payload, handler, telemetry, now, emit } };
}

function failureResult(prepared: PreparedHook, error: unknown): { readonly result: HookHandlerResult; readonly reason: string } {
  const reason = error instanceof HookPayloadError ? 'invalid-payload' : 'handler-failed';
  // A crash of an admission route must not admit the tool call: hosts read
  // only exit 2 as a block. The text is fixed: an exception message can
  // carry a path or a value from the command (#3267).
  const result: HookHandlerResult = prepared.route.silentOnError
    ? { exitCode: 0 }
    : {
      exitCode: prepared.route.failClosed ? 2 : 1,
      diagnostics: `${HOOK_COMMAND_NAME}: ${prepared.handler.id} failed (${reason})\n`,
    };
  return { result, reason };
}

function finishHook(
  opts: RunHookOptions,
  prepared: PreparedHook,
  identity: HookIdentity,
  shellCommand: string,
  result: HookHandlerResult,
  reason: string,
): RunHookResult {
  const additionalContext = result.sessionContexts
    ? budgetSessionContext(result.sessionContexts) || null
    : result.additionalContext ?? null;
  const exitCode = prepared.emit({
    event: opts.event,
    routeId: opts.routeId,
    repoRoot: prepared.repoRoot,
    exitCode: result.exitCode,
    reason,
    permission: result.permission,
    additionalContext,
    systemMessage: result.systemMessage,
    diagnostics: result.diagnostics ?? '',
  });
  prepared.telemetry.finalize({
    identity,
    exitCode,
    blocked: result.exitCode === 2 || result.permission?.decision === 'deny',
    reason,
    command: shellCommand,
  });
  return { exitCode, reason, repoRoot: prepared.repoRoot, handler: prepared.handler.id };
}

export function runHook(opts: RunHookOptions): RunHookResult {
  const state = prepareHook(opts);
  if ('early' in state) return state.early;
  const prepared = state.ready;
  let identity: HookIdentity = { host: prepared.host, sessionId: null, runId: null, turnId: null };
  let shellCommand = '';
  let result: HookHandlerResult;
  let reason: string;
  try {
    const payload = prepared.payload ?? prepared.adapter.decode(opts.input, opts);
    identity = hookIdentity(payload, prepared.host);
    if (!prepared.antigravity && opts.event === 'PreToolUse') shellCommand = payloadString(payload, 'tool_input.command');
    result = prepared.handler.run({
      event: opts.event, repoRoot: prepared.repoRoot, payload, identity, env: prepared.env, now: prepared.now,
    });
    reason = outcomeReason(result);
  } catch (error) {
    ({ result, reason } = failureResult(prepared, error));
  }
  return finishHook(opts, prepared, identity, shellCommand, result, reason);
}

/** Async hook entry used by the CLI process so handlers can perform non-blocking socket I/O without spawning helper processes. */
export async function runHookAsync(opts: RunHookOptions): Promise<RunHookResult> {
  const state = prepareHook(opts);
  if ('early' in state) return state.early;
  const prepared = state.ready;
  let identity: HookIdentity = { host: prepared.host, sessionId: null, runId: null, turnId: null };
  let shellCommand = '';
  let result: HookHandlerResult;
  let reason: string;
  try {
    const payload = prepared.payload ?? prepared.adapter.decode(opts.input, opts);
    identity = hookIdentity(payload, prepared.host);
    if (!prepared.antigravity && opts.event === 'PreToolUse') shellCommand = payloadString(payload, 'tool_input.command');
    const context = {
      event: opts.event, repoRoot: prepared.repoRoot, payload, identity, env: prepared.env, now: prepared.now,
    };
    result = prepared.handler.runAsync ? await prepared.handler.runAsync(context) : prepared.handler.run(context);
    reason = outcomeReason(result);
  } catch (error) {
    ({ result, reason } = failureResult(prepared, error));
  }
  return finishHook(opts, prepared, identity, shellCommand, result, reason);
}
