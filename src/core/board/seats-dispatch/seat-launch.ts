// The launch of one seat in a Herdr pane (#1473): the argv for its runtime and
// the seat brief. Each limit names what the host does with it, so the output
// never claims a limit that the host cannot apply.
import { AgySeatSettingsError, agyEffortValid, isLaunchSeatId, isWorkerSeat, seatConfigField, workerHarness, type LaunchSeatId, type RoutingClass, type SeatConfigV1, type SeatTool, type WorkerHarness } from '../seats-settings';
import { SEAT_ENV, SEAT_REPOSITORY_ENV, SEAT_ROUTE_ENV, SEAT_STARTED_AT_ENV } from './seat-reset';
import { brief } from './seat-launch-brief';
import { AGY_DISABLE_AUTO_UPDATE_ENV, SEAT_HARNESS_ENV, SEAT_TOOLS_ENV, claudeLaunch, codexLaunch, isPositiveSafeInteger, piLaunch, seatEnv } from './seat-launch-runtimes';

/** `seats`: the stored section. `defaults`: no section, so `DEFAULT_SEATS_CONFIG`. */
export type SeatLaunchSource = 'seats' | 'defaults';

/**
 * - `enforced`: the argv blocks every path to the effect.
 * - `common_commands`: the argv blocks the direct tools, but a shell command or an MCP tool can still reach the same effect.
 * - `instructions_only`: written into the launch instructions only; the host does not refuse it.
 */
export type SeatLimitLevel = 'enforced' | 'common_commands' | 'instructions_only';

/** A tool group that a seat can turn off. `read` is always on. */
type SeatGroup = Exclude<SeatTool, 'read'>;

export interface SeatLimitV1 {
  readonly subject: SeatGroup | 'hook';
  readonly level: SeatLimitLevel;
}

export interface SeatLaunchV1 {
  readonly protocol: 1;
  readonly kind: 'seat_launch';
  readonly seat: LaunchSeatId;
  readonly runtime: SeatConfigV1['runtime'];
  readonly harness?: WorkerHarness;
  readonly source: SeatLaunchSource;
  readonly argv: readonly string[];
  readonly brief: string;
  readonly limits: readonly SeatLimitV1[];
}

type RuntimeLaunch = Pick<SeatLaunchV1, 'argv' | 'brief' | 'limits'>;

const AGY_OFF_GROUPS = (config: SeatConfigV1): SeatGroup[] =>
  (['edit', 'shell', 'net', 'tasks', 'schedule', 'mcp', 'gh'] as const).filter(group => !config.tools.includes(group));

// Session settings deny direct tool actions. Shell commands can still reach the same effects.
export function agySeatLimits(_seat: LaunchSeatId, config: SeatConfigV1): readonly SeatLimitV1[] {
  return [
    ...AGY_OFF_GROUPS(config).map((group): SeatLimitV1 => ({
      subject: group,
      level: group === 'edit' || group === 'mcp' ? 'common_commands' : 'instructions_only',
    })),
  ];
}

export function agySeatBrief(seat: LaunchSeatId, config: SeatConfigV1, repositoryId?: string): string {
  if(!isLaunchSeatId(seat))throw new Error("Retired or unknown seat cannot launch.");
  const limits = agySeatLimits(seat, config);
  return [
    brief(seat, config, limits, repositoryId),
    'Never read auth or credential files.',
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
  startedAtMs?: number,
  unsetMailboxKey = true,
  routeClass?: RoutingClass,
): RuntimeLaunch {
  const model = config.model;
  if (model === null) throw new Error('agy requires an explicit model.');
  if (!agyEffortValid(model, config.effort)) throw new AgySeatSettingsError('seat_effort_invalid', seat, 'effort');
  const canEdit = config.tools.includes('edit');
  const worker = isWorkerSeat(seat);
  if (worker && !canEdit) {
    throw new Error(`The ${seat} agy worker seat is configured read-only (missing edit). Enable edit for ${seatConfigField(seat, 'tools')} in Settings before launching it.`);
  }
  const env = [
    `${SEAT_ENV}=${seat}`,
    `${SEAT_TOOLS_ENV}=${config.tools.join(',')}`,
  ];
  if (worker) {
    env.push(`${SEAT_HARNESS_ENV}=${workerHarness(config)}`);
    if (repositoryId !== undefined) env.push(`${SEAT_REPOSITORY_ENV}=${repositoryId}`);
    if (isPositiveSafeInteger(startedAtMs)) env.push(`${SEAT_STARTED_AT_ENV}=${Math.trunc(startedAtMs)}`);
    if (routeClass !== undefined) env.push(`${SEAT_ROUTE_ENV}=${routeClass}`);
  }
  // An exported `false` in the operator's shell would otherwise re-enable agy's detached background updater (#3705).
  env.push(`${AGY_DISABLE_AUTO_UPDATE_ENV}=true`);
  const settings = JSON.stringify({
    trustedWorkspaces: [input.cwd],
    permissions: {
      deny: [
        ...(canEdit ? [] : ['write_file(*)']),
        ...(config.tools.includes('mcp') ? [] : ['mcp(*)']),
      ],
    },
  });
  const limits = agySeatLimits(seat, config);
  return {
    argv: [
      ...seatEnv(env, extraUnsetEnv, unsetMailboxKey), input.executable, '--model', model,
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
  readonly piHookExtension?: string;
  readonly piProviderExtension?: string;
  readonly claudeSaving?: boolean;
  readonly agy?: AgyLaunchInputs;
  readonly extraUnsetEnv?: readonly string[];
  readonly codexReviewCwd?: string;
  readonly startedAtMs?: number;
  /** Set by dispatch. A launch by hand has no route class. */
  readonly routeClass?: RoutingClass;
  readonly unsetMailboxKey?: boolean;
  /** The rh runtime and CLI entry of a real launch. A caller that reads only the limits gives none. */
  readonly mailboxCliArgv?: readonly string[];
}

function runtimeLaunch(runtime: SeatConfigV1['runtime'], seat: LaunchSeatId, config: SeatConfigV1, options: SeatLaunchOptions): RuntimeLaunch {
  switch (runtime) {
    case 'claude': return claudeLaunch(seat, config, options.paneName, options.repositoryId, options.claudeSaving ?? false, options.extraUnsetEnv, options.startedAtMs, options.unsetMailboxKey !== false, options.mailboxCliArgv);
    case 'codex': return codexLaunch(seat, config, {
      reviewCwd: options.codexReviewCwd, unsetMailboxKey: options.unsetMailboxKey,
      repositoryId: options.repositoryId,
    });
    case 'pi': return piLaunch(seat, config, options.piHookExtension, options.repositoryId, options.piProviderExtension, options.startedAtMs, options.unsetMailboxKey !== false);
    case 'agy': {
      if (options.agy === undefined) throw new Error('agy requires verified launch inputs.');
      return agyLaunch(seat, config, options.repositoryId, options.agy, options.extraUnsetEnv, options.startedAtMs, options.unsetMailboxKey !== false, options.routeClass);
    }
    default: throw new Error(`Unsupported seat runtime ${runtime satisfies never}.`);
  }
}

export function buildSeatLaunch(seat: LaunchSeatId, config: SeatConfigV1, source: SeatLaunchSource, options: SeatLaunchOptions = {}): SeatLaunchV1 {
  if(!isLaunchSeatId(seat))throw new Error("Retired or unknown seat cannot launch.");
  return {
    protocol: 1, kind: 'seat_launch', seat, runtime: config.runtime, source,
    ...(isWorkerSeat(seat) ? { harness: workerHarness(config) } : {}),
    ...runtimeLaunch(config.runtime, seat, config, options),
  };
}
