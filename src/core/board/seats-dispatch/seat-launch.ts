// The launch of one seat in a Herdr pane (#1473): the argv for its runtime and
// the seat brief. Each limit names what the host does with it, so the output
// never claims a limit that the host cannot apply.
import { AgySeatSettingsError, agyEffortValid, isWorkerSeat, seatConfigField, type LaunchSeatId, type SeatConfigV1, type SeatTool } from '../seats-settings';
import { SEAT_EFFORT_ENV, SEAT_ENV, SEAT_MODEL_ENV, SEAT_REPOSITORY_ENV, SEAT_STARTED_AT_ENV, isResetSeat } from './seat-reset';
import type { CosignReviewV1 } from '../../review/cosign-mode';
import { brief } from './seat-launch-brief';
import { ADVISOR_DENIED_POST_COMMANDS, ADVISOR_GH_WRITE_COMMANDS, AGY_DISABLE_AUTO_UPDATE_ENV, GITHUB_WRITE_COMMANDS, SEAT_TOOLS_ENV, claudeLaunch, codexLaunch, isPositiveSafeInteger, piLaunch, seatEnv } from './seat-launch-runtimes';

/** `seats`: the stored section. `defaults`: no section, so `DEFAULT_SEATS_CONFIG`. */
export type SeatLaunchSource = 'seats' | 'defaults';

/**
 * - `enforced`: the argv blocks every path to the effect.
 * - `named_types_only`: the host refuses the agent types that the argv names; other types are not refused.
 * - `common_commands`: the argv blocks the direct tools, but a shell command or an MCP tool can still reach the same effect.
 * - `instructions_only`: written into the launch instructions only; the host does not refuse it.
 */
export type SeatLimitLevel = 'enforced' | 'named_types_only' | 'common_commands' | 'instructions_only';

/** A tool group that a seat can turn off. `read` is always on. */
type SeatGroup = Exclude<SeatTool, 'read'>;

export interface SeatLimitV1 {
  readonly subject: SeatGroup | 'fleet' | 'hook';
  readonly level: SeatLimitLevel;
}

export interface SeatLaunchV1 {
  readonly protocol: 1;
  readonly kind: 'seat_launch';
  readonly seat: LaunchSeatId;
  readonly runtime: SeatConfigV1['runtime'];
  readonly source: SeatLaunchSource;
  readonly argv: readonly string[];
  readonly brief: string;
  readonly limits: readonly SeatLimitV1[];
}

/** Built-in Claude Code agent types (Claude Code 2.1.316 and 2.1.317 init events and Agent tool), and `fork`. */
export const CLAUDE_BUILTIN_AGENT_TYPES = ['claude', 'claude-code-guide', 'Explore', 'fork', 'general-purpose', 'Plan', 'statusline-setup', 'web-fetch'] as const;

/** pi-subagents reads this variable per process for extra role directories. */
export const PI_EXTRA_AGENT_DIRS_ENV = 'PI_SUBAGENT_EXTRA_AGENT_DIRS';

/** The triage queue of the orchestrator seat keeps its name when the seat restarts (#1510). */
export const ORCHESTRATOR_TASK_LIST_ID = 'repo-harness-orchestrator';

/**
 * pi-subagents 0.87.0 ranks the extra role directory below the user and project role directories, so a
 * hand-written `explorer` there would shadow a generated one. The generated roles carry this prefix instead.
 */
export const piRoleName = (role: string): string => `rh-${role}`;

type RuntimeLaunch = Pick<SeatLaunchV1, 'argv' | 'brief' | 'limits'>;

const AGY_ORCHESTRATOR_COMMAND_PREFIXES: readonly string[] = [
  'rh board read', 'rh board attention', 'rh board parents', 'rh board cluster', 'rh board triage-check', 'rh board triage-apply',
  'rh board dispatch', 'rh board review', 'rh board merge', 'rh board seats', 'rh board retro',
  'rh board closeout', 'rh board reap', 'rh board post', 'rh board migrate-dependencies', 'rh board advisor-timer', 'rh autopilot',
  'rh seats argv', 'rh seats launch', 'rh seats add', 'rh seats set', 'rh seats remove', 'rh seats council', 'rh seats pool', 'rh seats use', 'rh seats reset', 'rh seats handoff',
  'rh publication readiness', 'rh publication merge', 'rh review collect', 'rh review publish',
  'rh worktrees start', 'rh worktrees list', 'rh worktrees clean',
  'rh mail', 'rh ask',
  'rh arch projection status', 'rh arch projection slice', 'rh arch projection publish', 'rh quota', 'rh doctor',
  'hc ls', 'hc get', 'hc read', 'hc wait', 'hc send', 'hc label', 'hc file read', 'herdr-app ls', 'herdr-app do',
  'gh issue view', 'gh issue list', 'gh issue create', 'gh issue comment', 'gh issue edit', 'gh issue close', 'gh issue reopen',
  'gh pr view', 'gh pr list', 'gh pr checks', 'gh pr diff', 'gh pr create', 'gh pr comment', 'gh pr edit', 'gh pr ready',
  'gh run view', 'gh run list', 'gh run watch', 'gh run rerun',
  'git fetch', 'git status', 'git worktree list',
];

const AGY_ORCHESTRATOR_DENIED_COMMANDS: readonly string[] = [
  'git reset --hard', 'git clean', 'gh release create', 'npm publish', 'bun publish',
];

const AGY_DENIED_RH_COMMANDS: readonly string[] = [
  'rh board --parent',
  'rh board attention start',
  'rh board merge', 'rh board dispatch', 'rh board review', 'rh board post',
  'rh board triage-apply', 'rh board closeout', 'rh board reap', 'rh board migrate-dependencies',
  'rh seats launch', 'rh seats reset', 'rh publication merge',
  'rh review collect', 'rh review publish',
];

export const AGY_READONLY_COMMAND_PREFIXES: readonly string[] = [
  'hc ls', 'hc get', 'hc read', 'hc file read', 'hc wait', 'hc send',
  'git log', 'git show', 'git diff', 'git status', 'git grep', 'git rev-parse', 'git ls-remote', 'git fetch',
  'gh pr view', 'gh pr list', 'gh pr checks', 'gh pr diff',
  'gh issue view', 'gh issue list', 'gh run view', 'gh run list',
  'rh board read', 'rh board attention --parent', 'rh board parents', 'rh board cluster', 'rh board seats', 'rh board retro',
  'rh doctor', 'rh quota', 'rh seats pool', 'rh mail', 'rh ask',
  'rh arch projection status', 'rh arch debt',
  'rh arch refactor recommendations', 'rh arch refactor list', 'rh arch refactor show',
  'rh arch module list', 'rh arch module review-prompt',
  'rg', 'ls', 'cat',
];

export const AGY_READONLY_DENIED_COMMANDS: readonly string[] = [
  ...GITHUB_WRITE_COMMANDS,
  ...AGY_DENIED_RH_COMMANDS,
  'gh run rerun', 'git reset --hard', 'git clean',
];

export const AGY_WORKER_COMMAND_PREFIXES: readonly string[] = [
  'hc ls', 'hc get', 'hc read', 'hc wait', 'hc send',
  'git log', 'git show', 'git diff', 'git status', 'git grep', 'git rev-parse', 'git ls-remote', 'git fetch',
  'git add', 'git commit', 'git branch',
  'git worktree list',
  // Include the first path's ./ so even a string prefix cannot match an option after the `--`.
  'git merge-tree', 'git restore --staged -- ./', 'git mv -- ./',
  'git stash push', 'git stash list', 'git stash show',
  'gh pr view', 'gh pr list', 'gh pr checks', 'gh pr diff',
  'gh issue view', 'gh issue list', 'gh run view', 'gh run list',
  'rh arch projection status', 'rh arch projection slice', 'rh arch prepare', 'rh arch checkpoint',
  'rh arch complete', 'rh arch verify', 'rh arch debt', 'rh arch refactor verify', 'rh arch refactor resolve',
  'rh capability resolve', 'rh state', 'rh doctor', 'rh quota', 'rh seats pool', 'rh mail', 'rh ask', 'rh run',
  'bash scripts/check-ci.sh', 'bun', 'node', 'npm',
  'rg', 'ls', 'cat',
];

const AGY_WORKER_GH_COMMAND_PREFIXES: readonly string[] = [
  'git push', 'gh pr create', 'gh pr edit', 'gh pr comment', 'gh issue comment', 'gh run rerun',
];

export const AGY_WORKER_DENIED_COMMANDS: readonly string[] = [
  ...AGY_DENIED_RH_COMMANDS,
  'rh board', 'gh pr merge', 'gh release create', 'gh issue close',
  'git reset --hard', 'git clean',
];

const ADVISOR_SAFE_COMMAND_PREFIXES: readonly string[] = [
  'rh board triage-check',
  'rh board advisor-timer start',
  'rh autopilot status',
  'herdr-app ls',
  'rh seats council',
  'rh seats reset',
  'rh seats handoff',
  'rh arch refactor decide',
];

const ADVISOR_POST_COMMAND_PREFIXES: readonly string[] = [
  'rh board post decision',
  'rh board post advisor-plan',
  'rh board post hold',
  'rh board post release-set-go',
];

export function agySeatCommandRules(seat: LaunchSeatId, config: SeatConfigV1): { readonly allow: readonly string[]; readonly deny: readonly string[] } {
  if (seat === 'orchestrator') return { allow: AGY_ORCHESTRATOR_COMMAND_PREFIXES, deny: AGY_ORCHESTRATOR_DENIED_COMMANDS };
  if (isWorkerSeat(seat)) {
    const hasGh = config.tools.includes('gh');
    return {
      allow: hasGh ? [...AGY_WORKER_COMMAND_PREFIXES, ...AGY_WORKER_GH_COMMAND_PREFIXES] : AGY_WORKER_COMMAND_PREFIXES,
      deny: hasGh ? AGY_WORKER_DENIED_COMMANDS : [...new Set([...AGY_WORKER_DENIED_COMMANDS, ...GITHUB_WRITE_COMMANDS, 'gh run rerun'])],
    };
  }
  if (seat === 'advisor') {
    const hasGh = config.tools.includes('gh');
    const denyBase = AGY_READONLY_DENIED_COMMANDS.filter(command =>
      command !== 'rh seats reset'
      && (!hasGh || (!ADVISOR_GH_WRITE_COMMANDS.includes(command) && command !== 'rh board post')));
    return {
      allow: [
        ...AGY_READONLY_COMMAND_PREFIXES,
        ...ADVISOR_SAFE_COMMAND_PREFIXES,
        ...(hasGh ? [...ADVISOR_POST_COMMAND_PREFIXES, ...ADVISOR_GH_WRITE_COMMANDS] : []),
      ],
      deny: [
        ...denyBase,
        ...(hasGh ? ADVISOR_DENIED_POST_COMMANDS : []),
        'gh api',
      ],
    };
  }
  return { allow: AGY_READONLY_COMMAND_PREFIXES, deny: [...AGY_READONLY_DENIED_COMMANDS, 'rh arch refactor decide'] };
}

const AGY_OFF_GROUPS = (config: SeatConfigV1): SeatGroup[] =>
  (['edit', 'shell', 'net', 'tasks', 'schedule', 'mcp', 'gh'] as const).filter(group => !config.tools.includes(group));

// Session settings deny direct tool actions. Shell commands can still reach the same effects.
// PreToolUse hooks guard I1 and I2 on their matched tools (#3251 R1-R3).
export function agySeatLimits(_seat: LaunchSeatId, config: SeatConfigV1): readonly SeatLimitV1[] {
  return [
    ...AGY_OFF_GROUPS(config).map((group): SeatLimitV1 => ({
      subject: group,
      level: group === 'edit' || group === 'mcp' || group === 'gh' ? 'common_commands' : 'instructions_only',
    })),
    { subject: 'fleet', level: 'instructions_only' },
    { subject: 'hook', level: 'common_commands' },
  ];
}

/** `withCard`: the session also gets `ORCHESTRATOR_CARD`, so the brief omits what the card states. */
export function agySeatBrief(seat: LaunchSeatId, config: SeatConfigV1, repositoryId?: string, withCard = false): string {
  const limits = agySeatLimits(seat, config);
  return [
    brief(seat, config, [], limits, undefined, repositoryId, withCard),
    'Never read auth or credential files.',
    ...(seat === 'orchestrator' ? [
      'Write only your own scratch files under /tmp and outside every repository and worktree. Never edit repository files.',
    ] : []),
    ...(seat === 'advisor' ? [
      ...(config.tools.includes('edit') ? [
        'Edit only your own temporary scratch files under /tmp/rh-triage/ or /tmp/ outside every repository. Never edit repository source.',
      ] : []),
      'Record a refactor decision only after the owner gives it.',
      'Follow the handoff steps printed by the Stop hook or rh seats handoff to request an in-pane relaunch from the orchestrator.',
    ] : []),
  ].join('\n\n');
}

/** Legacy repo-harness seat directory names under `~/.gemini/config/agents`. */
export const AGY_SEAT_AGENT_DIR_PATTERN = /^rh-(?:orchestrator|advisor|council|gatekeeper-fallback|worker)-[0-9a-f]{12}$/u;

interface AgyLaunchInputs {
  readonly executable: string;
  readonly cwd: string;
}

function agyLaunch(
  seat: LaunchSeatId,
  config: SeatConfigV1,
  repositoryId: string | undefined,
  input: AgyLaunchInputs,
  extraUnsetEnv?: readonly string[],
  sandboxEnv?: readonly string[],
  startedAtMs?: number,
  unsetMailboxKey = true,
): RuntimeLaunch {
  const model = config.model;
  if (model === null) throw new Error('agy requires an explicit model.');
  if (!agyEffortValid(model, config.effort)) throw new AgySeatSettingsError('seat_effort_invalid', seat, 'effort');
  const canEdit = config.tools.includes('edit');
  const worker = isWorkerSeat(seat);
  if (worker && !canEdit) {
    throw new Error(`The ${seat} agy worker seat is configured read-only (missing edit). Enable edit for ${seatConfigField(seat, 'tools')} in Settings before launching it.`);
  }
  let editScope = 'none';
  if (canEdit) editScope = worker ? 'workspace' : 'tmp_only';
  const env = [
    `${SEAT_ENV}=${seat}`,
    `${SEAT_TOOLS_ENV}=${config.tools.join(',')}`,
    `REPO_HARNESS_SEAT_EDIT_SCOPE=${editScope}`,
  ];
  if (isResetSeat(seat) && repositoryId !== undefined) {
    env.push(`${SEAT_REPOSITORY_ENV}=${repositoryId}`, `${SEAT_MODEL_ENV}=${model}`);
    if (config.effort !== null) env.push(`${SEAT_EFFORT_ENV}=${config.effort}`);
  } else if (worker) {
    if (repositoryId !== undefined) env.push(`${SEAT_REPOSITORY_ENV}=${repositoryId}`);
    if (isPositiveSafeInteger(startedAtMs)) env.push(`${SEAT_STARTED_AT_ENV}=${Math.trunc(startedAtMs)}`);
  }
  // An exported `false` in the operator's shell would otherwise re-enable agy's detached background updater (#3705).
  env.push(`${AGY_DISABLE_AUTO_UPDATE_ENV}=true`);
  if (sandboxEnv !== undefined) env.push(...sandboxEnv);
  const rules = agySeatCommandRules(seat, config);
  const settings = JSON.stringify({
    trustedWorkspaces: [input.cwd],
    permissions: {
      allow: rules.allow.map(command => `command(${command})`),
      deny: [
        ...rules.deny.map(command => `command(${command})`),
        ...(canEdit ? [] : ['write_file(*)']),
        ...(config.tools.includes('mcp') ? [] : ['mcp(*)']),
      ],
    },
  });
  const limits = agySeatLimits(seat, config);
  return {
    argv: [
      ...seatEnv(env, PI_EXTRA_AGENT_DIRS_ENV, extraUnsetEnv, unsetMailboxKey), input.executable, '--dangerously-skip-permissions', '--model', model,
      ...(config.effort === null ? [] : ['--effort', config.effort]),
      '--settings', settings,
    ],
    brief: agySeatBrief(seat, config, repositoryId),
    limits,
  };
}

export interface SeatLaunchOptions {
  readonly paneName?: string;
  readonly repositoryId?: string;
  readonly piRoleDirectory?: string;
  readonly piHookExtension?: string;
  readonly piProviderExtension?: string;
  readonly piSubagentsExtension?: string;
  readonly claudeSaving?: boolean;
  readonly agy?: AgyLaunchInputs;
  readonly extraUnsetEnv?: readonly string[];
  readonly outerSeatbelt?: boolean;
  readonly codexReviewCwd?: string;
  readonly sandboxEnv?: readonly string[];
  readonly startedAtMs?: number;
  readonly unsetMailboxKey?: boolean;
  /** The rh runtime and CLI entry of a real launch. A caller that reads only the limits gives none. */
  readonly mailboxCliArgv?: readonly string[];
  /** Set only for a review seat that must answer a cosign, alone or with its review. */
  readonly cosign?: CosignReviewV1['mode'];
}

function runtimeLaunch(runtime: SeatConfigV1['runtime'], seat: LaunchSeatId, config: SeatConfigV1, claudeAgentTypes: readonly string[], options: SeatLaunchOptions): RuntimeLaunch {
  switch (runtime) {
    case 'claude': return claudeLaunch(seat, config, claudeAgentTypes, options.paneName, options.repositoryId, options.claudeSaving ?? false, ORCHESTRATOR_TASK_LIST_ID, PI_EXTRA_AGENT_DIRS_ENV, options.extraUnsetEnv, options.sandboxEnv, options.startedAtMs, options.unsetMailboxKey !== false, options.mailboxCliArgv, options.cosign);
    case 'codex': return codexLaunch(seat, config, PI_EXTRA_AGENT_DIRS_ENV, {
      outerSeatbelt: options.outerSeatbelt, sandboxEnv: options.sandboxEnv, reviewCwd: options.codexReviewCwd, unsetMailboxKey: options.unsetMailboxKey,
      repositoryId: options.repositoryId, cosign: options.cosign,
    });
    case 'pi': return piLaunch(seat, config, options.piRoleDirectory, options.piHookExtension, options.repositoryId, PI_EXTRA_AGENT_DIRS_ENV, piRoleName, options.piProviderExtension, options.piSubagentsExtension, options.sandboxEnv, options.startedAtMs, options.unsetMailboxKey !== false, options.cosign);
    case 'agy': {
      if (options.agy === undefined) throw new Error('agy requires verified launch inputs.');
      return agyLaunch(seat, config, options.repositoryId, options.agy, options.extraUnsetEnv, options.sandboxEnv, options.startedAtMs, options.unsetMailboxKey !== false);
    }
    default: throw new Error(`Unsupported seat runtime ${runtime satisfies never}.`);
  }
}

export function buildSeatLaunch(seat: LaunchSeatId, config: SeatConfigV1, source: SeatLaunchSource, claudeAgentTypes: readonly string[], options: SeatLaunchOptions = {}): SeatLaunchV1 {
  return { protocol: 1, kind: 'seat_launch', seat, runtime: config.runtime, source, ...runtimeLaunch(config.runtime, seat, config, claudeAgentTypes, options) };
}
