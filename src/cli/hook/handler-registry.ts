import { buildSessionStartSections, EDIT_GUARD_SCOPE_SECTION, orchestratorCardSection } from './session-context';
import { runMutationGuard } from './mutation-guard';
import { runBashMutationGuard } from './mutation-bash';
import { runMailboxInbox } from './mailbox-inbox';
import { isAntigravityChildConversation, runStopHandler } from './stop-handler';
import { HOST_ADAPTERS } from './host-adapter';
import { runReturnChannel } from './return-channel';
import { runQuestionGuard } from './question-guard';
import { runSubagentContext } from './subagent-context';
import type { HookHandlerId, Route } from './route-registry';
import type { HookHandlerContext, HookHandlerResult, HookPermission, TypedHookHandler } from './handler-contract';
import type { SessionContextSection } from './session-context-budget';
import { collectArchitectureNotice } from './hook-protocol';
import { payloadString, payloadValue } from './hook-input';
import { isSeatSessionSource, SEAT_ENV, seatLaunchModel, seatResetIdentity, type SeatSessionHost } from '../../core/board/seats-dispatch/seat-reset';
import { agySeatBrief } from '../../core/board/seats-dispatch/seat-launch';
import { SEAT_TOOLS, isLaunchSeatId, isWorkerSeat, type SeatTool } from '../../core/board/seats-settings';
import { recordSeatResetSessionStarted, recordSeatSession } from '../../effects/board/seats-dispatch/seat-reset';
import { AGY_REVIEW_LAUNCH_ENV, recordAgyReviewSession } from '../../effects/board/agy-review-session';
import { mailboxClientRequest } from '../../effects/board/mailbox-client';
import { seatMailboxKey } from '../../effects/seat-mailbox-key';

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
function seatMailboxDiagnostic(context: HookHandlerContext): string {
  const key = seatMailboxKey();
  const sessionId = context.identity.sessionId;
  if (key === null || key.length === 0 || sessionId === null) return '';
  const hcAddress = context.env.HC_TERMINAL_ID;
  const result = mailboxClientRequest(context.env, key, {
    op: 'bind_session',
    session_id: sessionId,
    source: payloadString(context.payload, 'source'),
    host: context.identity.host,
    ...(hcAddress === undefined || hcAddress.length === 0 ? {} : { hc_address: hcAddress }),
  });
  return result.ok ? '' : `repo-harness: mailbox session not recorded: ${result.error}\n`;
}

function seatSessionDiagnostic(context: HookHandlerContext): string {
  const mailboxDiagnostic = seatMailboxDiagnostic(context);
  if (!HOST_ADAPTERS[context.identity.host].capabilities.sessionRecord) return mailboxDiagnostic;
  const transcriptPath = payloadString(context.payload, 'transcript_path');
  const reviewLaunch = context.env[AGY_REVIEW_LAUNCH_ENV];
  if (context.identity.host === 'antigravity' && reviewLaunch !== undefined) {
    try {
      recordAgyReviewSession(reviewLaunch, { sessionId: context.identity.sessionId ?? '', transcriptPath }, context.env);
      return mailboxDiagnostic;
    } catch {
      return `repo-harness: agy review session not recorded\n${mailboxDiagnostic}`;
    }
  }
  const identity = seatResetIdentity(context.env);
  const source = payloadString(context.payload, 'source');
  if (identity === null || !isSeatSessionSource(source)) return mailboxDiagnostic;
  try {
    const host: SeatSessionHost = context.identity.host === 'antigravity' || context.identity.host === 'pi' || context.identity.host === 'codex'
      ? context.identity.host : 'claude';
    if (transcriptPath !== '') {
      recordSeatSession(identity, { sessionId: context.identity.sessionId, transcriptPath, source, host, ...seatLaunchModel(context.env) }, context.now);
    }
    if (host !== 'codex') {
      recordSeatResetSessionStarted(identity, { sessionId: context.identity.sessionId, transcriptPath: transcriptPath === '' ? null : transcriptPath, source, host }, context.now);
    }
    return mailboxDiagnostic;
  } catch (error) {
    return `repo-harness: seat session not recorded: ${(error as Error).message}\n${mailboxDiagnostic}`;
  }
}

function parseAntigravitySeatTools(value: string | undefined): readonly SeatTool[] | null {
  if (!value) return null;
  const tools = value.split(',');
  return tools.every((tool): tool is SeatTool => SEAT_TOOLS.includes(tool as SeatTool)) ? tools : null;
}

function isAllowedAntigravityResearchSubagent(seat: string, payload: HookHandlerContext['payload']): boolean {
  if (seat !== 'advisor' && seat !== 'orchestrator' && !(isWorkerSeat(seat) && seat !== 'worker-light')) return false;
  if (payloadString(payload, 'tool_name') !== 'invoke_subagent') return false;
  if (payloadValue(payload, 'tool_input.TypeName') !== 'research') return false;
  const workspace = payloadValue(payload, 'tool_input.Workspace');
  return workspace === undefined || workspace === 'inherit';
}

export const ANTIGRAVITY_SEAT_TOOL_DENIAL = 'rh hook: the native seat tool scope forbids this tool';
export const ANTIGRAVITY_SEND_MESSAGE_DENIAL = 'rh hook: native send_message is forbidden on managed seats; report via run_command with `rh mail send --repository-id "$REPO_HARNESS_SEAT_REPOSITORY" --role orchestrator --purpose report --body \'<message>\'` (use `--purpose review_result` for a gatekeeper) instead';

function runAntigravitySeatTools({ env, payload }: HookHandlerContext): HookHandlerResult {
  const seat = env[SEAT_ENV];
  if (seat === undefined) return { exitCode: 0 };
  if (isAllowedAntigravityResearchSubagent(seat, payload)) return { exitCode: 0 };
  const reason = payloadString(payload, 'tool_name') === 'send_message'
    ? ANTIGRAVITY_SEND_MESSAGE_DENIAL
    : ANTIGRAVITY_SEAT_TOOL_DENIAL;
  return {
    exitCode: 2,
    reason: 'seat-tool-scope',
    permission: { decision: 'deny', reason },
  };
}

/** True for a labelled orchestrator seat with a bound repository. An Antigravity child conversation inherits the label only. */
function isOrchestratorSession(context: HookHandlerContext): boolean {
  return seatResetIdentity(context.env)?.seat === 'orchestrator'
    && !(context.identity.host === 'antigravity' && isAntigravityChildConversation(context.payload));
}

function antigravitySeatBrief(context: HookHandlerContext, withCard: boolean): SessionContextSection | null {
  const seatValue = context.env[SEAT_ENV];
  const toolList = context.env.REPO_HARNESS_SEAT_TOOLS;
  if (context.identity.host !== 'antigravity' || seatValue === undefined || toolList === undefined) return null;
  const seat = isLaunchSeatId(seatValue) ? seatValue : undefined;
  const tools = parseAntigravitySeatTools(toolList);
  const section = { id: 'agy-seat-brief', priority: 1, mandatory: true, source: 'rh seats argv' };
  if (seat === undefined) return { ...section, content: '[SeatBrief] Invalid REPO_HARNESS_SEAT. Start the seat with rh seats launch.' };
  if (tools === null) {
    return { ...section, content: '[SeatBrief] Invalid REPO_HARNESS_SEAT_TOOLS. Start the seat with rh seats launch.' };
  }
  return { ...section, content: agySeatBrief(seat, {
    runtime: 'agy', advisor_model: null, ...seatLaunchModel(context.env), tools, fleet: [],
  }, undefined, withCard) };
}

function runSessionContext(context: HookHandlerContext): HookHandlerResult {
  const seatDiagnostic = seatSessionDiagnostic(context);
  const resolution = context.collector.getEffectiveState();
  const sections: SessionContextSection[] = [...buildSessionStartSections(resolution), EDIT_GUARD_SCOPE_SECTION];
  const withCard = isOrchestratorSession(context);
  if (withCard) sections.push(orchestratorCardSection(context.identity.host));
  const seatBrief = antigravitySeatBrief(context, withCard);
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
  // The inbox route stays installed: removing it changes the Codex adapter entry order, which asks for trust again.
  // It injects the new mailbox message delta with a cursor and delivers any pending Antigravity soft-watermark Stop advisory once.
  inbox: { id: 'inbox', run: runMailboxInbox },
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
