import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSessionStartSections, EDIT_GUARD_SCOPE_SECTION } from './session-context';
import { runMutationGuard } from './mutation-guard';
import { runBashMutationGuard } from './mutation-bash';
import { runStopHandler } from './stop-handler';
import { HOST_ADAPTERS } from './host-adapter';
import { runReturnChannel } from './return-channel';
import { runQuestionGuard } from './question-guard';
import { runSubagentContext } from './subagent-context';
import type { HookHandlerId, Route } from './route-registry';
import type { HookHandlerContext, HookHandlerResult, HookPermission, TypedHookHandler } from './handler-contract';
import type { SessionContextSection } from './session-context-budget';
import { collectArchitectureNotice } from './hook-protocol';
import { resolveCapabilityOwnership } from '../../effects/state/resolve-effective-state';
import { payloadString, payloadValue } from './hook-input';
import { isSeatSessionSource, SEAT_ENV, seatLaunchModel, seatResetIdentity } from '../../core/board/seat-reset';
import { agySeatBrief } from '../../core/board/seat-launch';
import { LAUNCH_SEAT_IDS, SEAT_TOOLS, WORKER_SEAT_IDS, type SeatTool } from '../../core/board/seats-settings';
import { recordSeatSession } from '../../effects/board/seat-reset';
import { AGY_REVIEW_LAUNCH_ENV, recordAgyReviewSession } from '../../effects/board/agy-review-session';

/**
 * A text handler's result. Successful stdout is the model-facing advisory, so
 * it becomes additionalContext; stderr stays operator text. A failed run has
 * no model-facing output, so both streams become operator text.
 */
function textResult(value: { readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly reason?: string; readonly systemMessage?: string; readonly permission?: HookPermission }): HookHandlerResult {
  const additionalContext = value.exitCode === 0 ? value.stdout.trimEnd() : '';
  const diagnostics = value.exitCode === 0 ? value.stderr : `${value.stderr}${value.stdout}`;
  return {
    exitCode: value.exitCode,
    ...(additionalContext ? { additionalContext } : {}),
    ...(value.exitCode === 0 && value.systemMessage ? { systemMessage: value.systemMessage } : {}),
    ...(diagnostics ? { diagnostics } : {}),
    ...(value.reason ? { reason: value.reason } : {}),
    ...(value.permission && (value.exitCode === 0 || value.permission.decision === 'deny') ? { permission: value.permission } : {}),
  };
}

/**
 * A new session segment of a reset seat (startup, clear or compact; #1972, #2625) records the new-session
 * signal of its reset and closes its open reset request. A failed write gives one
 * diagnostic and leaves the context unchanged. Sessions without the seat env write nothing.
 */
function seatSessionDiagnostic(context: HookHandlerContext): string {
  if (!HOST_ADAPTERS[context.identity.host].capabilities.sessionRecord) return '';
  const transcriptPath = payloadString(context.payload, 'transcript_path');
  const reviewLaunch = context.env[AGY_REVIEW_LAUNCH_ENV];
  if (context.identity.host === 'antigravity' && reviewLaunch !== undefined) {
    try {
      recordAgyReviewSession(reviewLaunch, { sessionId: context.identity.sessionId ?? '', transcriptPath }, context.env);
      return '';
    } catch {
      return 'repo-harness: agy review session not recorded\n';
    }
  }
  const identity = seatResetIdentity(context.env);
  const source = payloadString(context.payload, 'source');
  if (identity === null || !isSeatSessionSource(source) || transcriptPath === '') return '';
  try {
    const host = context.identity.host;
    recordSeatSession(identity, { sessionId: context.identity.sessionId, transcriptPath, source,
      host: host === 'antigravity' || host === 'pi' ? host : 'claude', ...seatLaunchModel(context.env) }, context.now);
    return '';
  } catch (error) {
    return `repo-harness: seat session not recorded: ${(error as Error).message}\n`;
  }
}

function parseAntigravitySeatTools(value: string | undefined): readonly SeatTool[] | null {
  if (!value) return null;
  const tools = value.split(',');
  return tools.every((tool): tool is SeatTool => SEAT_TOOLS.includes(tool as SeatTool)) ? tools : null;
}

const ANTIGRAVITY_RESEARCH_SUBAGENT_SEATS: ReadonlySet<string> = new Set([
  'advisor',
  'orchestrator',
  ...WORKER_SEAT_IDS.filter(seat => seat !== 'worker-light'),
]);

function isAllowedAntigravityResearchSubagent(seat: string, payload: HookHandlerContext['payload']): boolean {
  if (!ANTIGRAVITY_RESEARCH_SUBAGENT_SEATS.has(seat)) return false;
  if (payloadString(payload, 'tool_name') !== 'invoke_subagent') return false;
  if (payloadValue(payload, 'tool_input.TypeName') !== 'research') return false;
  const workspace = payloadValue(payload, 'tool_input.Workspace');
  return workspace === undefined || workspace === 'inherit';
}

function runAntigravitySeatTools({ env, payload }: HookHandlerContext): HookHandlerResult {
  const seat = env[SEAT_ENV];
  if (seat === undefined) return { exitCode: 0 };
  if (isAllowedAntigravityResearchSubagent(seat, payload)) return { exitCode: 0 };
  return {
    exitCode: 2,
    reason: 'seat-tool-scope',
    permission: { decision: 'deny', reason: 'rh hook: the native seat tool scope forbids this tool' },
  };
}

function antigravitySeatBrief(context: HookHandlerContext): SessionContextSection | null {
  const seatValue = context.env[SEAT_ENV];
  const toolList = context.env.REPO_HARNESS_SEAT_TOOLS;
  if (context.identity.host !== 'antigravity' || seatValue === undefined || toolList === undefined) return null;
  const seat = LAUNCH_SEAT_IDS.find(value => value === seatValue);
  const tools = parseAntigravitySeatTools(toolList);
  const section = { id: 'agy-seat-brief', priority: 1, mandatory: true, source: 'rh seats argv' };
  if (seat === undefined) return { ...section, content: '[SeatBrief] Invalid REPO_HARNESS_SEAT. Start the seat with rh seats launch.' };
  if (tools === null) {
    return { ...section, content: '[SeatBrief] Invalid REPO_HARNESS_SEAT_TOOLS. Start the seat with rh seats launch.' };
  }
  return { ...section, content: agySeatBrief(seat, {
    runtime: 'agy', advisor_model: null, ...seatLaunchModel(context.env), tools, fleet: [],
  }) };
}

declare const REPO_HARNESS_SINGLE_FILE_BUNDLE: boolean | undefined;
const IS_SINGLE_FILE_HOOK_BUNDLE = typeof REPO_HARNESS_SINGLE_FILE_BUNDLE === 'boolean' && REPO_HARNESS_SINGLE_FILE_BUNDLE;
const BOARD_CLI_ENTRY = IS_SINGLE_FILE_HOOK_BUNDLE
  ? resolve(dirname(fileURLToPath(import.meta.url)), '../src/cli/index.ts')
  : resolve(dirname(fileURLToPath(import.meta.url)), '../index.ts');

/**
 * Ensure the repository advisor timer runs when a reset seat (`orchestrator` or `advisor`) starts or resumes (#3762, #3795).
 * Runs before sessionRecord, source, and transcript_path checks so `resume` also starts it.
 * Antigravity seat hooks run it when `HC_TERMINAL_ID` is present so the child reaches
 * the seat's hc core; without `HC_TERMINAL_ID`, Antigravity hooks start nothing.
 * Passes the repository id from the seat identity so the detached child makes no GitHub call.
 */
function ensureAdvisorTimerStarted(context: HookHandlerContext): void {
  if (context.identity.host === 'antigravity' && !context.env.HC_TERMINAL_ID?.trim()) return;
  const identity = seatResetIdentity(context.env);
  if (identity === null) return;
  try {
    // Isolate Bun from checkout `.env` and `bunfig.toml` preloads (same form as `src/effects/operator/board-read.ts`).
    const child = spawn(
      process.execPath,
      ['--no-env-file', `--config=${devNull}`, BOARD_CLI_ENTRY, 'board', 'advisor-timer', 'start', '--repository', identity.repository],
      { cwd: context.repoRoot, env: context.env, detached: true, stdio: 'ignore' },
    );
    child.on('error', () => {});
    child.unref();
  } catch {
    // Never delay or fail SessionStart when spawning the detached start command fails.
  }
}

function runSessionContext(context: HookHandlerContext): HookHandlerResult {
  ensureAdvisorTimerStarted(context);
  const seatDiagnostic = seatSessionDiagnostic(context);
  const resolution = context.collector.getEffectiveState();
  const sections: SessionContextSection[] = [...buildSessionStartSections(resolution), EDIT_GUARD_SCOPE_SECTION];
  const seatBrief = antigravitySeatBrief(context);
  if (seatBrief) sections.push(seatBrief);
  const notice = resolution.ok ? collectArchitectureNotice(context.repoRoot, () => resolution.state.capability_ownership, { env: context.env }, 'session-start') : {};
  if (notice.content) sections.push({ id: 'architecture-debt', priority: 2, mandatory: true, content: notice.content, source: 'rh arch debt --json', systemMessage: notice.systemMessage });
  const systemMessage = sections.map((section) => section.systemMessage).filter(Boolean).join('\n');
  const diagnostics = `${notice.diagnostics ?? ''}${seatDiagnostic}`;
  return { exitCode: 0, sessionContexts: sections, ...(systemMessage ? { systemMessage } : {}), ...(diagnostics ? { diagnostics } : {}), ...(resolution.ok ? {} : { reason: 'context-unavailable' }) };
}

const handlers: Readonly<Record<HookHandlerId, TypedHookHandler>> = Object.freeze({
  'session-context': { id: 'session-context', run: runSessionContext },
  'mutation-guard': {
    id: 'mutation-guard',
    run: (context: HookHandlerContext) => textResult(runMutationGuard({
      repoRoot: context.repoRoot,
      payload: context.payload,
      identity: context.identity,
      env: context.env,
    })),
  },
  'bash-mutation-guard': {
    id: 'bash-mutation-guard',
    run: (context: HookHandlerContext) => textResult(runBashMutationGuard({
      repoRoot: context.repoRoot,
      payload: context.payload,
      identity: context.identity,
      env: context.env,
    })),
  },
  'return-channel': {
    id: 'return-channel',
    run: (context: HookHandlerContext) => runReturnChannel({
      collector: context.collector,
      payload: context.payload,
    }),
  },
  'question-guard': {
    id: 'question-guard',
    run: (context: HookHandlerContext) => runQuestionGuard({
      payload: context.payload,
      env: context.env,
    }),
  },
  'antigravity-seat-tools': { id: 'antigravity-seat-tools', run: runAntigravitySeatTools },
  'subagent-context': {
    id: 'subagent-context',
    run: (context: HookHandlerContext) => runSubagentContext({
      collector: context.collector,
      payload: context.payload,
      identity: context.identity,
      env: context.env,
      now: () => context.now,
    }),
  },
  'agent-notice': {
    id: 'agent-notice',
    run: (context: HookHandlerContext) => {
      if (!HOST_ADAPTERS[context.identity.host].capabilities.inbox) return { exitCode: 0 };
      const notice = collectArchitectureNotice(context.repoRoot,
        options => resolveCapabilityOwnership(context.repoRoot, undefined, options), { env: context.env });
      return { exitCode: 0, ...(notice.content ? { additionalContext: notice.content } : {}), ...(notice.diagnostics ? { diagnostics: notice.diagnostics } : {}), ...(notice.logReason ? { reason: notice.logReason } : {}) };
    },
  },
  stop: {
    id: 'stop',
    run: (context: HookHandlerContext) => textResult(runStopHandler({
      collector: context.collector,
      payload: context.payload,
      identity: context.identity,
      env: context.env,
      dependencies: { now: () => context.now },
    })),
  },
});

export function getHandlerForRoute(route: Route): TypedHookHandler {
  return handlers[route.handler];
}
