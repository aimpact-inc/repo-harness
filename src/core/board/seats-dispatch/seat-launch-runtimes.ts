import { isCouncilSeat, isReviewSeat, isWorkerSeat, seatTakesFleet, type LaunchSeatId, type SeatConfigV1, type SeatTool } from '../seats-settings';
import { SEAT_EFFORT_ENV, SEAT_ENV, SEAT_MAILBOX_KEY_ENV, SEAT_MODEL_ENV, SEAT_REPOSITORY_ENV, SEAT_STARTED_AT_ENV, isResetSeat } from './seat-reset';
import { brief, type RoleName } from './seat-launch-brief';
import { SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV, SEAT_SANDBOX_SCRUB_ENV_KEYS } from '../../security/seat-sandbox';
import type { CosignReviewV1 } from '../../review/cosign-mode';
import type { SeatLaunchV1, SeatLimitLevel, SeatLimitV1 } from './seat-launch';

type SeatGroup = Exclude<SeatTool, 'read'>;
type RuntimeLaunch = Pick<SeatLaunchV1, 'argv' | 'brief' | 'limits'>;

/** A Claude seat in saving mode disables the advisor tool, which overrides the user's persistent `advisorModel` setting (#3091). */
const CLAUDE_DISABLE_ADVISOR_ENV = 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL';

/**
 * An inherited `false` re-enables agy's detached `--bg-updater` child, which then races the seat launch, so every
 * native agy launch and probe sets it itself (#3705).
 */
export const AGY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE';

/** Gateway env overrides that native Claude and Antigravity seats and probes must never inherit (#3970). */
export const AGY_GATEWAY_ENV_PREFIX = 'AGY_LLM_GATEWAY_';
export const AGY_GATEWAY_ENV_VARS = ['AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY'] as const;
export const NATIVE_ROUTE_UNSET_ENV = ['ANTHROPIC_BASE_URL', ...AGY_GATEWAY_ENV_VARS] as const;

/** Env carrying the comma-separated granted seat tool groups for hook and CLI write guards. */
export const SEAT_TOOLS_ENV = 'REPO_HARNESS_SEAT_TOOLS';

/** GitHub write commands that a missing `gh` group refuses. Other commands, such as `gh api`, still run. */
export const GITHUB_WRITE_COMMANDS = [
  'gh issue close', 'gh issue comment', 'gh issue create', 'gh issue edit',
  'gh pr close', 'gh pr comment', 'gh pr create', 'gh pr edit', 'gh pr merge', 'gh pr review',
  'gh release create', 'git push',
];

/** The only raw GitHub write command that an advisor with `gh` granted may run (#3468, #3797). */
export const ADVISOR_GH_WRITE_COMMANDS: readonly string[] = [
  'gh issue create',
];

const ADVISOR_ALWAYS_DENIED_COMMANDS: readonly string[] = [
  'gh api',
  'rh board --parent',
  'rh board attention start',
  'rh board dispatch',
  'rh board review',
  'rh board merge',
  'rh board closeout',
  'rh board reap',
  'rh board triage-apply',
  'rh board migrate-dependencies',
  'rh publication merge',
];

export const ADVISOR_DENIED_POST_COMMANDS: readonly string[] = [
  'rh board post plan',
  'rh board post release',
  'rh board post disposition',
  'rh board post question',
];

function claudeDeniedGithubCommands(seat: LaunchSeatId, hasGh: boolean): readonly string[] {
  if (seat === 'advisor') {
    const ghDenied = hasGh
      ? [...GITHUB_WRITE_COMMANDS.filter(command => !ADVISOR_GH_WRITE_COMMANDS.includes(command)), ...ADVISOR_DENIED_POST_COMMANDS]
      : [...GITHUB_WRITE_COMMANDS, 'rh board post'];
    return [...ghDenied, ...ADVISOR_ALWAYS_DENIED_COMMANDS];
  }
  return hasGh ? [] : GITHUB_WRITE_COMMANDS;
}

function seatEditScopeEnv(seat: LaunchSeatId): readonly string[] {
  if (seat === 'advisor') return ['REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only'];
  if (seat === 'orchestrator') return ['REPO_HARNESS_SEAT_EDIT_SCOPE=none'];
  return [];
}

function advisorGuardEnv(seat: LaunchSeatId, config: SeatConfigV1): readonly string[] {
  return seat === 'advisor' ? [`${SEAT_ENV}=advisor`, `${SEAT_TOOLS_ENV}=${config.tools.join(',')}`] : [];
}

/** True when a launch start timestamp is a positive safe integer epoch-ms value. */
export function isPositiveSafeInteger(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function workerSeatEnv(seat: LaunchSeatId, repositoryId: string | undefined, startedAtMs: number | undefined): readonly string[] {
  if (!isWorkerSeat(seat)) return [];
  return [
    `${SEAT_ENV}=${seat}`,
    ...(repositoryId === undefined ? [] : [`${SEAT_REPOSITORY_ENV}=${repositoryId}`]),
    ...(isPositiveSafeInteger(startedAtMs) ? [`${SEAT_STARTED_AT_ENV}=${Math.trunc(startedAtMs)}`] : []),
  ];
}

function reviewSeatEnv(seat: LaunchSeatId): readonly string[] {
  return isReviewSeat(seat) ? [`${SEAT_ENV}=${seat}`] : [];
}

/**
 * The built-in Claude tools of each group, for the `--tools` allow list (owner decision M22). Every built-in tool
 * that no enabled group names is off, also a tool that a later host version adds. `gh` names no tool: it needs the
 * shell, and a seat without `gh` denies the GitHub write command prefixes of Bash. `--tools` does not filter MCP
 * tools, so a seat without `mcp` also passes `--strict-mcp-config` (init-event probe, #1473).
 */
const CLAUDE_GROUP_TOOLS: Readonly<Record<SeatTool, readonly string[]>> = {
  read: ['Read', 'Glob', 'Grep'],
  edit: ['Edit', 'Write', 'NotebookEdit'],
  shell: ['Bash', 'Monitor', 'TaskStop'],
  net: ['WebFetch', 'WebSearch'],
  tasks: ['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'],
  schedule: ['CronCreate', 'CronList', 'CronDelete'],
  mcp: ['ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool'],
  gh: [],
};

/** Groups whose effect a shell command or an MCP tool can also reach. */
const SIDE_PATH_GROUPS: ReadonlySet<SeatGroup> = new Set(['edit', 'gh', 'net']);

/**
 * The one level rule for every runtime: a group is `enforced` only when the argv blocks every path to it. When the
 * argv blocks the direct tools of `edit`, `gh` or `net` and a shell or MCP path stays open, it is `common_commands`.
 */
function pathLevel(group: SeatGroup, direct: SeatLimitLevel, sidePathOpen: boolean): SeatLimitLevel {
  return direct === 'enforced' && sidePathOpen && SIDE_PATH_GROUPS.has(group) ? 'common_commands' : direct;
}

/** `schedule` is Claude-only (Cron tools): Codex and Pi launches report no limit for it. */
const OFF_GROUPS = (config: SeatConfigV1): SeatGroup[] =>
  (['edit', 'shell', 'net', 'tasks', 'schedule', 'mcp', 'gh'] as const).filter(group => !config.tools.includes(group) && (group !== 'schedule' || config.runtime === 'claude'));

export const MAILBOX_MCP_SERVER_NAME = 'repo-harness-mailbox';

/** The seat's pinned runtime and CLI entry start the mailbox MCP server. */
function mailboxMcpConfig(cliArgv: readonly string[]): string {
  const [command, ...args] = cliArgv;
  return JSON.stringify({
    mcpServers: {
      [MAILBOX_MCP_SERVER_NAME]: { command, args: [...args, 'mail', 'mcp'] },
    },
  });
}

/**
 * Clear inherited seat context, Pi role directories, agy's auto-update switch,
 * and Claude/Antigravity gateway overrides before assigning the new seat's environment.
 * Only an `agy` launch sets the auto-update switch back, so a `claude`, `codex` or `pi` seat never inherits it.
 */
export function seatEnv(assignments: readonly string[], piExtraAgentDirsEnv: string, extraUnset: readonly string[] = [], unsetMailboxKey = true): string[] {
  const unsets = [
    SEAT_ENV, SEAT_REPOSITORY_ENV, ...(unsetMailboxKey ? [SEAT_MAILBOX_KEY_ENV] : []), SEAT_MODEL_ENV, SEAT_EFFORT_ENV, SEAT_STARTED_AT_ENV,
    SEAT_TOOLS_ENV, 'REPO_HARNESS_SEAT_EDIT_SCOPE', SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV,
    piExtraAgentDirsEnv, AGY_DISABLE_AUTO_UPDATE_ENV,
    ...NATIVE_ROUTE_UNSET_ENV,
    ...SEAT_SANDBOX_SCRUB_ENV_KEYS,
  ];
  for (const name of extraUnset) {
    if (!unsets.includes(name)) unsets.push(name);
  }
  return ['env', ...unsets.flatMap(name => ['-u', name]), ...assignments];
}

export function claudeLaunch(
  seat: LaunchSeatId,
  config: SeatConfigV1,
  agentTypes: readonly string[],
  name: string | undefined,
  repositoryId: string | undefined,
  claudeSaving: boolean,
  orchestratorTaskListId: string,
  piExtraAgentDirsEnv: string,
  extraUnsetEnv?: readonly string[],
  sandboxEnv?: readonly string[],
  startedAtMs?: number,
  unsetMailboxKey = true,
  mailboxCliArgv?: readonly string[],
  cosign?: CosignReviewV1['mode'],
): RuntimeLaunch {
  const on = (group: SeatTool) => config.tools.includes(group);
  // `--tools` cannot name agent types (`Agent(<type>)` there removes the Agent tool), so a fleet keeps the Agent
  // tool and denies every other known type by name. Orchestrator and advisor seats keep `Skill` when `shell` is on so
  // `Skill(herdr)` stays callable without opening a shell-preprocessing side path on read-only seats.
  const tools = [
    ...config.tools.flatMap(group => CLAUDE_GROUP_TOOLS[group]),
    ...(config.fleet.length > 0 ? ['Agent'] : []),
    ...((seat === 'orchestrator' || seat === 'advisor') && on('shell') ? ['Skill'] : []),
  ];
  const denied = [
    ...(on('shell') ? claudeDeniedGithubCommands(seat, on('gh')).map(command => `Bash(${command} *)`) : []),
    ...(config.fleet.length > 0 ? [...new Set(agentTypes)].filter(type => !config.fleet.includes(type)).sort().map(type => `Agent(${type})`) : []),
  ];
  const limits: SeatLimitV1[] = [
    // A shell can schedule jobs (crontab, launchctl) and an MCP tool may, so the Cron tools are not the only path to this group.
    ...OFF_GROUPS(config).map(group => ({
      subject: group,
      level: group === 'schedule' && (on('shell') || on('mcp')) ? 'instructions_only' : pathLevel(group, 'enforced', on('shell') || on('mcp')),
    })),
    { subject: 'fleet', level: config.fleet.length === 0 ? 'enforced' : 'named_types_only' },
  ];
  const text = brief(seat, config, config.fleet, limits, undefined, repositoryId, undefined, cosign);
  // The Stop hook resets only a session whose env names its seat and repository (#1972). The launch model lets a
  // tier-2 reset see a mode change (#2633).
  const env = [
    // Saving mode must also stop the advisor that a persistent `advisorModel` setting turns on; the absent `--advisor`
    // flag leaves that setting in effect (#3091).
    ...(claudeSaving ? [`${CLAUDE_DISABLE_ADVISOR_ENV}=1`] : []),
    ...(seat === 'orchestrator' && on('tasks') ? [`CLAUDE_CODE_TASK_LIST_ID=${orchestratorTaskListId}`] : []),
    ...seatEditScopeEnv(seat),
    ...advisorGuardEnv(seat, config),
    ...(isResetSeat(seat) && repositoryId !== undefined ? [
      ...(seat === 'advisor' ? [] : [`${SEAT_ENV}=${seat}`]),
      `${SEAT_REPOSITORY_ENV}=${repositoryId}`,
      ...(config.model === null ? [] : [`${SEAT_MODEL_ENV}=${config.model}`]),
      ...(config.effort === null ? [] : [`${SEAT_EFFORT_ENV}=${config.effort}`]),
    ] : []),
    ...workerSeatEnv(seat, repositoryId, startedAtMs),
    ...reviewSeatEnv(seat),
    ...(sandboxEnv ?? []),
  ];
  return {
    argv: [
      ...seatEnv(env, piExtraAgentDirsEnv, extraUnsetEnv, unsetMailboxKey),
      'claude',
      ...(name === undefined ? [] : ['-n', name]),
      ...(config.model === null ? [] : ['--model', config.model]),
      ...(config.advisor_model === null ? [] : ['--advisor', config.advisor_model]),
      ...(config.effort === null ? [] : ['--effort', config.effort]),
      '--tools', ...tools,
      ...(on('mcp') ? [] : ['--strict-mcp-config']),
      ...(mailboxCliArgv === undefined ? [] : ['--mcp-config', mailboxMcpConfig(mailboxCliArgv)]),
      ...(denied.length === 0 ? [] : ['--disallowedTools', ...denied]),
      '--append-system-prompt', text,
    ],
    brief: text,
    limits,
  };
}

export function codexLaunch(
  seat: LaunchSeatId,
  config: SeatConfigV1,
  piExtraAgentDirsEnv: string,
  options: { readonly outerSeatbelt?: boolean; readonly sandboxEnv?: readonly string[]; readonly reviewCwd?: string; readonly unsetMailboxKey?: boolean; readonly repositoryId?: string; readonly cosign?: CosignReviewV1['mode'] } = {},
): RuntimeLaunch {
  const off = OFF_GROUPS(config);
  const writable = config.tools.includes('edit');
  const network = config.tools.includes('net');
  const outerSeatbelt = options.outerSeatbelt === true;
  // On macOS, Seatbelt cannot nest (inner `sandbox-exec` exits 71), so when an outer Seatbelt wraps the
  // seat process Codex runs with `-s danger-full-access` while the outer Seatbelt enforces I1/I2 in the kernel.
  // Because the outer Seatbelt must keep network open for Codex's model API, `!net` is instructions-only there.
  // On Linux/Windows or unwrapped launches, Codex's own `-s workspace-write`/`read-only` sandbox stays active.
  // No `-c` override disables every inherited MCP server (probe, #1473), so an MCP path always stays open.
  const direct = (group: SeatGroup): SeatLimitLevel => (
    group === 'edit' || (!outerSeatbelt && group === 'net') ? 'enforced' : 'instructions_only'
  );
  const limits: SeatLimitV1[] = [
    ...off.map(group => ({ subject: group, level: pathLevel(group, direct(group), true) })),
    { subject: 'fleet', level: 'instructions_only' },
  ];
  const text = brief(seat, config, config.fleet, limits, undefined, options.repositoryId, undefined, options.cosign);
  return {
    argv: [
      ...seatEnv([...seatEditScopeEnv(seat), ...advisorGuardEnv(seat, config), ...reviewSeatEnv(seat), ...(options.sandboxEnv ?? [])], piExtraAgentDirsEnv, [], options.unsetMailboxKey !== false),
      'codex',
      ...(config.model === null ? [] : ['-m', config.model]),
      ...(config.effort === null ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(config.effort)}`]),
      '-s', outerSeatbelt ? 'danger-full-access' : (writable ? 'workspace-write' : 'read-only'),
      ...(!outerSeatbelt && writable ? ['-c', `sandbox_workspace_write.network_access=${network}`] : []),
      ...(network ? [] : ['-c', 'web_search="disabled"']),
      // PR review uses restricted project settings. Other seats keep the user's saved trust.
      // The inline table preserves periods inside the project key in Codex's dotted override parser.
      ...(options.reviewCwd === undefined ? [] : [
        '--cd', options.reviewCwd,
        '-c', `projects={${JSON.stringify(options.reviewCwd)}={trust_level="untrusted"}}`,
      ]),
      // A JSON string is a TOML basic string, so `-c` reads it back as the same text.
      '-c', `developer_instructions=${JSON.stringify(text)}`,
    ],
    brief: text,
    limits,
  };
}

export function usesExplicitPiExtensions(seat: LaunchSeatId): boolean {
  return isReviewSeat(seat) || isWorkerSeat(seat) || isCouncilSeat(seat);
}

export function piLaunch(
  seat: LaunchSeatId,
  config: SeatConfigV1,
  roleDirectory: string | undefined,
  hookExtension: string | undefined,
  repositoryId: string | undefined,
  piExtraAgentDirsEnv: string,
  roleName: RoleName,
  providerExtension?: string,
  subagentsExtension?: string,
  sandboxEnv?: readonly string[],
  startedAtMs?: number,
  unsetMailboxKey = true,
  cosign?: CosignReviewV1['mode'],
): RuntimeLaunch {
  const review = isReviewSeat(seat);
  const explicitExtensions = usesExplicitPiExtensions(seat);
  const disableMcp = explicitExtensions && !config.tools.includes('mcp');
  const fleetExtension = config.fleet.length > 0 && roleDirectory !== undefined ? subagentsExtension : undefined;
  const excludeEdits = review || isCouncilSeat(seat);
  const excludedTools = [
    ...(excludeEdits ? ['edit', 'write'] : []),
    ...(seat === 'orchestrator' ? ['ask_user_question'] : []),
  ];
  // Pi's denylist blocks the edit/write tools; shell paths stay open. pi-subagents does not refuse a role outside the fleet.
  const limits: SeatLimitV1[] = [
    ...OFF_GROUPS(config).map((group): SeatLimitV1 => {
      if (group === 'mcp' && disableMcp) return { subject: group, level: 'enforced' };
      return { subject: group, level: excludeEdits && group === 'edit' ? pathLevel(group, 'enforced', true) : 'instructions_only' };
    }),
    ...(seatTakesFleet(config) ? [{ subject: 'fleet' as const, level: 'instructions_only' as const }] : []),
    ...(explicitExtensions && hookExtension !== undefined ? [{ subject: 'hook' as const, level: 'enforced' as const }] : []),
  ];
  const text = brief(seat, config, config.fleet, limits, roleName, repositoryId, undefined, cosign);
  const slash = config.model?.indexOf('/') ?? -1;
  const env = [
    ...seatEditScopeEnv(seat),
    ...advisorGuardEnv(seat, config),
    ...(isResetSeat(seat) && repositoryId !== undefined ? [
      ...(seat === 'advisor' ? [] : [`${SEAT_ENV}=${seat}`]),
      `${SEAT_REPOSITORY_ENV}=${repositoryId}`,
      ...(config.model === null ? [] : [`${SEAT_MODEL_ENV}=${config.model}`]),
      ...(config.effort === null ? [] : [`${SEAT_EFFORT_ENV}=${config.effort}`]),
    ] : []),
    ...workerSeatEnv(seat, repositoryId, startedAtMs),
    ...reviewSeatEnv(seat),
    ...(roleDirectory === undefined ? [] : [`${piExtraAgentDirsEnv}=${roleDirectory}`]),
    ...(sandboxEnv ?? []),
  ];
  return {
    argv: [...seatEnv(env, piExtraAgentDirsEnv, [], unsetMailboxKey), 'pi', ...(config.model === null ? [] : ['--provider', config.model.slice(0, slash), '--model', config.model.slice(slash + 1)]),
      ...(config.effort === null ? [] : ['--thinking', config.effort]),
      ...(excludedTools.length > 0 ? ['--exclude-tools', excludedTools.join(',')] : []),
      ...(explicitExtensions ? [
        '--no-extensions',
        ...[hookExtension, providerExtension, fleetExtension].flatMap(extension => extension === undefined ? [] : ['-e', extension]),
        ...(review ? ['--no-skills'] : []),
        '--no-prompt-templates',
        ...(review ? ['--no-context-files'] : []),
        ...(disableMcp ? ['--no-mcp'] : ['-e', 'builtin:mcp']),
      ] : []),
      '--append-system-prompt', text],
    brief: text, limits,
  };
}
