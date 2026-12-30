/**
 * Route registry — single source of truth for hook events × routes × handlers.
 *
 * The (event, route-id, matcher) tuple is the **public contract** that host
 * adapters (`~/.codex/hooks.json`, `~/.claude/settings.json`) bind to. Handler
 * identities are stable internal authority names and do not alter the tuple.
 *
 * Derived from `.codex/hooks.json` reality verified Phase 0 canary
 * 2026-05-28 (see docs/architecture/modules/runtime-harness/hook-adapters.md and Codex consult
 * session 019e6df7-e7c9-70e2-8872-db9869420bd0). The matcher dimension was
 * the missing piece in the X (event-only) design — see
 * tasks/notes/hook-global-runtime.notes.md § Phase 1B Design Pivot.
 *
 * Order matters: it is the stable adapter entry order. Codex hashes adapter
 * entries by `(absolute-path, event-snake, i, j)`, so any reordering re-prompts
 * trust (verified Phase 0 Trust UX § Confirmed).
 */

export type HookEvent =
  | 'SessionStart'
  | 'PreToolUse'
  | 'UserPromptSubmit'
  | 'SubagentStart'
  | 'Stop'
  | 'PostToolBatch';

export const ROUTE_HOSTS = ['claude', 'codex', 'pi', 'antigravity'] as const;

export type RouteHost = (typeof ROUTE_HOSTS)[number];

/**
 * Hosts that read a JSON hook adapter file written by the installer
 * (`~/.claude/settings.json`, `~/.codex/hooks.json`). Pi has no adapter
 * file: its repo-harness package entry calls the hook runtime directly.
 */
export type AdapterHost = 'claude' | 'codex';

/** Stable route id within an event. Public contract — never rename without coordinated adapter migration. */
export type RouteId =
  | 'default'
  | 'edit'
  | 'bash'
  | 'subagent'
  | 'question'
  | 'seat-tools'
  | 'inbox'
  | 'context'
  | 'mail-hint';

/** The in-process authority bound to a public route. */
export type HookHandlerId =
  | 'session-context'
  | 'mutation-guard'
  | 'bash-mutation-guard'
  | 'return-channel'
  | 'question-guard'
  | 'antigravity-seat-tools'
  | 'subagent-context'
  | 'inbox'
  | 'stop'
  | 'mail-hint';

export interface Route {
  readonly event: HookEvent;
  readonly routeId: RouteId;
  /**
   * Tool matcher written to host adapter `matcher` field. Undefined means
   * no matcher — fires for all tools at this event.
   */
  readonly matcher?: string;
  /** Host adapters this route is installed into. Undefined means all supported hosts. */
  readonly hosts?: readonly RouteHost[];
  /** Exactly one typed in-process handler owns this route. */
  readonly handler: HookHandlerId;
  /**
   * A handler crash exits 2, so the host blocks the tool call. Only an
   * admission route sets this: exit 2 on Stop or UserPromptSubmit would trap
   * the user. Installer projections do not read this field.
   */
  readonly failClosed?: true;
  /**
   * Errors, refusals, or invalid payloads exit 0 silently so the route never
   * blocks or disrupts an active turn. Mutually exclusive with `failClosed`.
   * Installer projections do not read this field.
   */
  readonly silentOnError?: true;
  /**
   * Human-readable matcher label for documentation when `matcher` is unset or
   * host adapters add a non-derived alias. Installer projections do not read this field.
   */
  readonly docMatcher?: string;
  /**
   * Canonical route responsibility projected into `hook-operations.md`.
   * Installer projections do not read this field.
   */
  readonly responsibility: string;
}

export const ROUTES: readonly Route[] = Object.freeze([
  Object.freeze({
    event: 'SessionStart' as const,
    routeId: 'default' as const,
    // HRD-04: context assembly is owned by the in-process session-context
    // handler and is invoked directly by the runtime.
    handler: 'session-context',
    docMatcher: 'all sessions',
    responsibility:
      'Emit edit-guard-scope, optional orchestrator judgment card, optional Antigravity seat brief, and architecture-debt under one budget; bind seat mailbox and record reset-seat session state.',
  }),
  Object.freeze({
    event: 'PreToolUse' as const,
    routeId: 'edit' as const,
    matcher: 'Edit|Write',
    // HRD-03: mutation decisions are owned by the in-process guard handler.
    handler: 'mutation-guard',
    failClosed: true as const,
    responsibility:
      'Safety hook: enforce seat edit scope and block an `Edit`, `Write`, Codex `apply_patch`, or Antigravity `write_file`/`edit_file` removal or overwrite of an existing user file outside the worktree and temp roots (I2), or input without a parseable target path. See [Safety hook coverage](#safety-hook-coverage).',
  }),
  Object.freeze({
    event: 'PreToolUse' as const,
    routeId: 'subagent' as const,
    matcher: 'Agent',
    hosts: ['claude'] as const,
    handler: 'return-channel',
    responsibility: 'Append the return-channel contract and standing orders to a Claude `Agent` prompt.',
  }),
  Object.freeze({
    event: 'PreToolUse' as const,
    routeId: 'bash' as const,
    matcher: 'Bash',
    hosts: ['claude', 'pi', 'antigravity'] as const,
    handler: 'bash-mutation-guard',
    // Exit 2 denies a credential read (I1), a removal or overwrite of an existing user file (I2) and a whole-repository recursive delete.
    // A crash must deny too: on exit 1 Claude runs the command with neither guard (#3267).
    failClosed: true as const,
    responsibility:
      'Safety hook: deny a credential read (I1), a removal or overwrite of an existing user file outside the worktree and temp roots (I2), and whole-repository recursion (`git clean -x`, `find -delete`, `rm -r` of the root).',
  }),
  Object.freeze({
    event: 'PreToolUse' as const,
    routeId: 'question' as const,
    matcher: 'AskUserQuestion',
    hosts: Object.freeze(['claude', 'pi', 'antigravity'] as const),
    handler: 'question-guard',
    docMatcher: 'Pi: `ask_user_question`',
    responsibility:
      'Deny blocking question modals (`AskUserQuestion`, `ask_user_question`, `ask_question`) only when `REPO_HARNESS_SEAT=orchestrator`, so the orchestrator asks the owner in plain text instead of blocking asynchronous notices.',
  }),
  Object.freeze({
    event: 'PreToolUse' as const,
    routeId: 'seat-tools' as const,
    // The Antigravity adapter supplies its host-specific matcher.
    hosts: ['antigravity'] as const,
    handler: 'antigravity-seat-tools',
    failClosed: true as const,
    responsibility:
      'Enforce Antigravity native seat tool scope when `REPO_HARNESS_SEAT` is set: permit only research `invoke_subagent` with unset or `inherit` workspace on orchestrator and non-light worker seats, and deny all other matched delegation and `schedule` tools.',
  }),
  Object.freeze({
    event: 'UserPromptSubmit' as const,
    routeId: 'inbox' as const,
    // Preserve the installed tuple and adapter order.
    handler: 'inbox',
    hosts: ['claude', 'codex', 'pi', 'antigravity'] as const,
    docMatcher: 'all prompts (Antigravity: `PreInvocation`)',
    responsibility:
      'Record the orchestrator session id and monotone input sequence without the prompt text, prepend the new mailbox message delta for this seat with a cursor, settle an id-addressed owner answer in the worker or orchestrator pane, recover the asking seat unfinished questions and deliver ordinary card answers to workers, and keep the Antigravity soft-watermark Stop advisory in the same context output. The tuple stays installed: removing it changes the Codex adapter order, which asks for trust again.',
  }),
  Object.freeze({
    event: 'SubagentStart' as const,
    routeId: 'context' as const,
    hosts: Object.freeze(['codex'] as const),
    handler: 'subagent-context',
    docMatcher: 'subagent start',
    responsibility: 'Record the native role and model observation. Add the bounded child context and standing orders.',
  }),
  Object.freeze({
    event: 'Stop' as const,
    routeId: 'default' as const,
    // HRD-06: Stop orchestration is owned by the in-process stop-handler.
    handler: 'stop',
    docMatcher: 'session stop',
    responsibility:
      'Request a seat handoff reset when a reset seat reaches the transcript size bound (or emit a soft-watermark context/worker meter advisory), and report protected path changes.',
  }),
  Object.freeze({
    event: 'PostToolBatch' as const,
    routeId: 'mail-hint' as const,
    hosts: ['claude'] as const,
    handler: 'mail-hint',
    silentOnError: true as const,
    docMatcher: 'after tool batch',
    responsibility:
      'Prepend the new mailbox message metadata delta after a tool batch with a separate hint cursor, skipping unbound sessions and subagents; never exits 2 or blocks the loop.',
  }),
]);

/** Host argv can still name a retired event or route; such a tuple has no route. */
export function getRoute(event: string, routeId: string): Route | undefined {
  return ROUTES.find((r) => r.event === event && r.routeId === routeId);
}

export function routeSupportsHost(route: Route, host: RouteHost): boolean {
  return route.hosts === undefined || route.hosts.includes(host);
}

export function routesForHost(host: RouteHost, routes: readonly Route[] = ROUTES): readonly Route[] {
  return routes.filter((route) => routeSupportsHost(route, host));
}
