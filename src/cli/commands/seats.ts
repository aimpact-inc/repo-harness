import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'path';
import { sha256Hex } from '../../core/evidence/sha256';
import { SeatPaneNameError } from '../../core/board/seats-dispatch/seat-pane-name';
import { SEAT_OVERRIDES_PROTOCOL, seatOverrideIds, type SeatLaunchOverrideV1 } from '../../core/board/seats-dispatch/seat-overrides';
import {
  COUNCIL_TOOLS,
  DEFAULT_SEATS_CONFIG,
  LAUNCH_SEAT_IDS,
  REVIEW_TOOLS,
  SEAT_RUNTIMES,
  WORKER_TOOLS,
  agyEffortValid,
  agySeatTools,
  allowedSeatFleetRoles,
  getSeatConfig,
  isBuiltinSeatId,
  isCouncilSeat,
  isCustomWorkerSeatId,
  isReviewSeat,
  isSeatId,
  seatConfigField,
  withSeatConfig,
  type LaunchSeatId,
  type SeatConfigV1,
  type SeatId,
  type SeatRuntime,
  type SeatTool,
} from '../../core/board/seats-settings';
import { seatRouteLabel, shownModel, type SeatRouteV1 } from '../../core/board/seats-dispatch/seat-routing';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import { setRepoHarnessPanePrefix } from '../../effects/repo-registry';
import { HerdrSpaceMissingError, resolveRepositorySpace, seatLoginShell } from '../../effects/terminal/herdr-app';
import { HerdrCoreError } from '../../effects/terminal/herdr-core';
import { mailboxExecutionSlotReader } from '../../effects/board/execution-slots';
import { mailboxClientRequest } from '../../effects/board/mailbox-client';
import { seatMailboxKey } from '../../effects/seat-mailbox-key';
import { SeatResetAckError, SeatResetError, ackSeatReset, readSeatSession, readTranscriptBytes, runSeatReset, seatResetRequestState, writeSeatHandoff, writeSeatResetRequest, type SeatRelaunch, type SeatResetNotify, type SeatResetTarget, type SeatSessionRecord } from '../../effects/board/seats-dispatch/seat-reset';
import { handoffIdentity, isResetSeat, orchestratorHandoffWritten, seatHandoffPath, seatResetIdentity, seatResetSteps, type SeatResetIdentity } from '../../core/board/seats-dispatch/seat-reset';
import { recordLifecycleEvents } from '../../effects/board/board-snapshot/lifecycle-index';
import { COUNCIL_MEMBERS, parseCouncilMembers } from '../../core/board/seats-dispatch/planner-consult';
import { runCouncilConsult } from '../../effects/board/seats-dispatch/planner-consult';
import { formatSeatPool, unavailableDefaultSeatReason } from '../../core/board/seats-dispatch/seat-pool';
import { applySeatsSettings, readSeatsConfiguration, readSeatsConfigurationForEditing, refreshSeatPool, SeatsConfigurationError, type SeatsConfigurationErrorCode } from '../../effects/board/seats-dispatch/seats-configuration';
import { SeatsCommandError, consultIssueNumber, labelInput, labelOwnTerminal, selfLabelingArgv, withSeatLabelOptions, type SeatLabelInput } from './seats-labels';
import { runGhText } from '../../effects/board/collect-gh';
import { withSeatLine } from '../../core/board/seats-dispatch/seat-line';
import { configuredSeats, probeClaudeResetStartup, quotaCheckedSeat, resolveCouncilMemberSeat } from './seats-runtime';
import { registerSeatsInputCommand } from './seats-input';
import { effectiveSeatLaunch, openSeatTab, seatTabLaunch, writeLaunchError, type SeatLaunchPreflight, type SeatLaunchResult } from './seats-launch';

export type { SeatLabelInput } from './seats-labels';

export class SeatProviderUnavailableError extends SeatsCommandError {
  override readonly code = 'seat_provider_unavailable';

  constructor(message: string) {
    super('seat_provider_unavailable', message);
  }
}

const providerUnavailable = (message: string): Error => new SeatProviderUnavailableError(message);

/** Wrap the agent with the production seat label command and, for a new pane, the login shell. */
export function labeledSeatArgv(seat: LaunchSeatId, input: SeatLabelInput, agent: readonly string[], env: NodeJS.ProcessEnv, terminal: 'new' | 'existing'): string[] {
  const argv = selfLabelingArgv(seat, input, agent, env);
  return terminal === 'new' ? seatLoginShell(argv) : argv;
}

export async function seatLaunch(
  seat: string,
  labels: SeatLabelInput = {},
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  planned?: SeatRouteV1,
  preflight?: SeatLaunchPreflight,
): Promise<SeatLaunchResult> {
  return (await effectiveSeatLaunch(seat, labels, env, cwd, { planned, preflight, checkAvailability: true, providerUnavailable })).launch;
}

export function seatResetTarget(identity: SeatResetIdentity, env: NodeJS.ProcessEnv): SeatResetTarget {
  const resolvedSeats = configuredSeats(env);
  const { seats, overrides, unavailable_defaults } = resolvedSeats;
  const unavailableReason = unavailableDefaultSeatReason(identity.seat, unavailable_defaults, overrides);
  if (unavailableReason !== null) throw providerUnavailable(unavailableReason);
  const configured = seats[identity.seat];
  return {
    runtime: configured.runtime,
    model: async () => {
      const { seat, modeKnown } = await quotaCheckedSeat(identity.seat, seats, configured, env, undefined, overrides, undefined, resolvedSeats);
      return { model: seat.model, effort: seat.effort, modeKnown };
    },
  };
}

/** Prepare the relaunch only when reset will start a new process. */
export async function seatResetLaunch(identity: SeatResetIdentity, env: NodeJS.ProcessEnv, checkout: string, crossRuntime: boolean): Promise<SeatRelaunch> {
  // The terminal already has a waiting shell. Run only the agent command to keep one shell across resets.
  const labels = { repositoryId: identity.repository };
  const { launch, agentArgv, sandboxWrap, effective, modeKnown } = await effectiveSeatLaunch(identity.seat, labels, env, checkout,
    { terminal: 'existing', checkAvailability: true, providerUnavailable });
  let argv = launch.argv;
  if (crossRuntime) {
    if (launch.runtime !== 'claude') throw new Error('The prepared runtime provides no pre-exit SessionStart readiness evidence');
    const bound = await probeClaudeResetStartup(agentArgv, env, checkout);
    argv = labeledSeatArgv(identity.seat, labels, sandboxWrap(bound), env, 'existing');
  }
  return { argv, runtime: launch.runtime, model: effective.model, effort: effective.effort, modeKnown };
}

/**
 * `seats handoff`: an on-demand handoff. It records a reset request for the current session at any transcript size and
 * returns the steps of the seat. The orchestrator carries out the advisor's reset; only the Supervisor restarts the
 * orchestrator, at its own size thresholds.
 */
export function seatHandoff(env: NodeJS.ProcessEnv = process.env, now = new Date(), markdown?: Buffer): string {
  const identity = seatResetIdentity(env);
  if (identity === null) {
    throw new SeatsCommandError('seat_identity_missing', 'REPO_HARNESS_SEAT and REPO_HARNESS_SEAT_REPOSITORY name no orchestrator or advisor seat: start the seat with rh seats argv <seat> --repository-id <id>.');
  }
  const session = readSeatSession(identity);
  if (session === null) throw new SeatsCommandError('seat_session_unknown', `The SessionStart record of the ${identity.seat} seat is missing or not valid, so the session transcript is unknown.`);
  const { host, sessionId, transcriptPath: transcript } = session;
  if (host === 'codex') {
    throw new SeatsCommandError('seat_context_unknown', 'Codex seats have no in-pane reset; continue without a reset.');
  }
  if (markdown !== undefined) {
    if (seatResetRequestState(identity, transcript, session).state !== 'open') {
      throw new SeatsCommandError('seat_handoff_request_unavailable', 'This session has no open reset request. Run rh seats handoff to record a request.');
    }
    try {
      const resetRequest = writeSeatHandoff(identity, markdown);
      return identity.seat === 'orchestrator' ? orchestratorHandoffWritten(identity, sha256Hex(markdown)) : resetRequest;
    } catch (error) {
      throw new SeatsCommandError('seat_handoff_write_failed', (error as Error).message);
    }
  }
  let bytes: number | null = null;
  try {
    if (host !== 'antigravity') bytes = readTranscriptBytes(transcript);
    else if (sessionId !== null) bytes = readAntigravityTranscriptBytes(sessionId, transcript, env);
  } catch (error) {
    throw new SeatsCommandError('seat_context_unknown', `The transcript ${transcript} cannot be read: ${(error as Error).message}`);
  }
  if (bytes === null) throw new SeatsCommandError('seat_context_unknown', `The transcript ${transcript} is not a valid session transcript.`);
  writeSeatResetRequest(identity, now, { transcriptPath: transcript, transcriptBytes: bytes, action: 'reset', host });
  return seatResetSteps(identity, host);
}

function formatOwnerOverrideLine(override: SeatLaunchOverrideV1): string {
  const effort = override.effort === null ? '' : ` ${override.effort}`;
  return `owner override: ${override.runtime} ${override.model}${effort} (authorized ${override.authorized_at})`;
}

function renderSeatOverridesText(env: NodeJS.ProcessEnv): string {
  const { base_seats, overrides } = readSeatsConfigurationForEditing(env);
  const ids = seatOverrideIds(overrides);
  if (ids.length === 0) return 'No active owner seat overrides.';
  return ids.map(id => {
    const override = overrides[id]!;
    const base = getSeatConfig(base_seats, id);
    const effort = override.effort === null ? '' : ` ${override.effort}`;
    const field = seatConfigField(id, 'model');
    const model = shownModel(field, override.model);
    const baseText = base === null ? 'unconfigured' : `${base.runtime} ${shownModel(field, base.model)}`;
    return `${id}: ${override.runtime} ${model}${effort} (owner override; authorized ${override.authorized_at}; catalog ${baseText})`;
  }).join('\n');
}

export interface SeatAddOptions {
  readonly runtime: string;
  readonly model: string;
  readonly effort?: string;
  readonly tools?: string;
  readonly fleet?: string;
  readonly advisorModel?: string;
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
}

export interface SeatSetOptions {
  readonly runtime?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly tools?: string;
  readonly fleet?: string;
  readonly advisorModel?: string;
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
}

export interface SeatRemoveOptions {
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
}

export interface SeatMutationOutput {
  readonly action: 'add' | 'set' | 'remove';
  readonly seat: SeatId;
  readonly dry_run: boolean;
  readonly before: string;
  readonly after: string;
  readonly changed_keys: readonly string[];
  readonly config_revision: string;
}

export function formatSeatLine(id: SeatId, seat: SeatConfigV1 | null): string {
  if (seat === null) return `${id}: none`;
  const parts = [
    seat.runtime,
    shownModel(seatConfigField(id, 'model'), seat.model),
    ...(seat.effort === null ? [] : [`effort=${seat.effort}`]),
    ...(seat.advisor_model === null ? [] : [`advisor=${seat.advisor_model}`]),
    `tools=${seat.tools.join(',')}`,
    ...(seat.fleet.length === 0 ? [] : [`fleet=${seat.fleet.join(',')}`]),
  ];
  return `${id}: ${parts.join(' ')}`;
}

function parseSeatRuntime(value: string): SeatRuntime {
  if (!(SEAT_RUNTIMES as readonly string[]).includes(value)) {
    throw new SeatsConfigurationError('seat_runtime_not_allowed', `Runtime is not valid. Allowed values: ${SEAT_RUNTIMES.join(', ')}.`);
  }
  return value as SeatRuntime;
}

function parseNullableOption(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' || trimmed === 'none' || trimmed === 'default' ? null : trimmed;
}

function parseCsvOption(value: string, allowEmpty: boolean, code: SeatsConfigurationErrorCode, label: string): readonly string[] {
  const trimmed = value.trim();
  if (allowEmpty && (trimmed === '' || trimmed === 'none')) return [];
  const items = trimmed.split(',').map(item => item.trim());
  if (items.length === 0 || items.some(item => item === '')) {
    throw new SeatsConfigurationError(code, `The ${label} list contains an empty entry.`);
  }
  if (new Set(items).size !== items.length) {
    throw new SeatsConfigurationError(code, `The ${label} list contains duplicate entries.`);
  }
  return [...items].sort();
}

function defaultToolsForSeat(id: SeatId, runtime: SeatRuntime): readonly SeatTool[] {
  if (runtime === 'agy') return agySeatTools(id);
  if (isReviewSeat(id)) return REVIEW_TOOLS;
  if (isCouncilSeat(id)) return COUNCIL_TOOLS;
  if (id === 'orchestrator') return DEFAULT_SEATS_CONFIG.orchestrator.tools;
  if (id === 'advisor') return DEFAULT_SEATS_CONFIG.advisor.tools;
  return WORKER_TOOLS;
}

function defaultFleetForSeat(id: SeatId, runtime: SeatRuntime): readonly string[] {
  return runtime === 'agy' ? [] : allowedSeatFleetRoles(id);
}

export async function addCustomSeat(
  rawId: string,
  options: SeatAddOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SeatMutationOutput> {
  if (isBuiltinSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_id_invalid', `Built-in seat ${rawId} cannot be added as a custom seat. Use rh seats set ${rawId} to change it.`);
  }
  if (!isCustomWorkerSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_id_invalid', 'Custom seat id must match ^worker-[a-z0-9][a-z0-9-]{0,30}$ and cannot be a built-in seat.');
  }
  const { revision, base_seats } = readSeatsConfiguration(env);
  if (getSeatConfig(base_seats, rawId) !== null) {
    throw new SeatsConfigurationError('seat_already_exists', `Custom seat ${rawId} already exists. Use rh seats set ${rawId} to change it.`);
  }
  const runtime = parseSeatRuntime(options.runtime);
  const tools = (options.tools === undefined
    ? defaultToolsForSeat(rawId, runtime)
    : parseCsvOption(options.tools, false, 'seat_tool_not_allowed', 'tools')) as readonly SeatTool[];
  const fleet = options.fleet === undefined
    ? defaultFleetForSeat(rawId, runtime)
    : parseCsvOption(options.fleet, true, 'seat_fleet_not_allowed', 'fleet');
  const candidate: SeatConfigV1 = {
    runtime,
    model: options.model.trim(),
    advisor_model: options.advisorModel === undefined ? null : parseNullableOption(options.advisorModel),
    effort: options.effort === undefined ? null : parseNullableOption(options.effort),
    tools,
    fleet,
  };
  const dryRun = options.dryRun === true;
  const result = await applySeatsSettings(
    { expected_revision: options.expectedRevision ?? revision, seats: withSeatConfig(base_seats, rawId, candidate) },
    env,
    { dry_run: dryRun, require_catalog_models: [rawId] },
  );
  return {
    action: 'add',
    seat: rawId,
    dry_run: dryRun,
    before: formatSeatLine(rawId, null),
    after: formatSeatLine(rawId, candidate),
    changed_keys: result.changed_keys,
    config_revision: result.config_revision,
  };
}

export async function setSeat(
  rawId: string,
  options: SeatSetOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SeatMutationOutput> {
  if (!isSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_id_invalid', `Unknown seat ${rawId}. Use a built-in seat or a custom worker-<name> seat.`);
  }
  const hasChange = options.runtime !== undefined || options.model !== undefined || options.effort !== undefined
    || options.tools !== undefined || options.fleet !== undefined || options.advisorModel !== undefined;
  if (!hasChange) {
    throw new SeatsConfigurationError('config_invalid', 'Specify at least one field to update (--runtime, --model, --effort, --tools, --fleet, or --advisor-model).');
  }
  const editing = readSeatsConfigurationForEditing(env);
  const { revision, base_seats } = editing.has_stored_seats ? editing : readSeatsConfiguration(env);
  const before = getSeatConfig(base_seats, rawId);
  if (!isBuiltinSeatId(rawId) && before === null) {
    throw new SeatsConfigurationError('seat_not_found', `Custom seat ${rawId} does not exist. Use rh seats add ${rawId} to create it.`);
  }
  let candidate: SeatConfigV1;
  if (before === null) {
    if (options.runtime === undefined || options.model === undefined) {
      throw new SeatsConfigurationError('seat_not_configured', `The ${rawId} seat is currently off. Pass --runtime and --model to configure it.`);
    }
    const runtime = parseSeatRuntime(options.runtime);
    candidate = {
      runtime,
      model: options.model.trim(),
      advisor_model: options.advisorModel === undefined ? null : parseNullableOption(options.advisorModel),
      effort: options.effort === undefined ? null : parseNullableOption(options.effort),
      tools: (options.tools === undefined
        ? defaultToolsForSeat(rawId, runtime)
        : parseCsvOption(options.tools, false, 'seat_tool_not_allowed', 'tools')) as readonly SeatTool[],
      fleet: options.fleet === undefined
        ? defaultFleetForSeat(rawId, runtime)
        : parseCsvOption(options.fleet, true, 'seat_fleet_not_allowed', 'fleet'),
    };
  } else {
    const runtime = options.runtime === undefined ? before.runtime : parseSeatRuntime(options.runtime);
    const runtimeChanged = runtime !== before.runtime;
    const model = options.model === undefined ? before.model : options.model.trim();
    const effort = options.effort !== undefined
      ? parseNullableOption(options.effort)
      : runtime === 'agy' && (runtimeChanged || (options.model !== undefined && model !== null && !agyEffortValid(model, before.effort)))
        ? null
        : before.effort;
    const tools = (options.tools !== undefined
      ? parseCsvOption(options.tools, false, 'seat_tool_not_allowed', 'tools')
      : runtimeChanged && runtime === 'agy'
        ? agySeatTools(rawId)
        : before.tools) as readonly SeatTool[];
    const fleet = options.fleet !== undefined
      ? parseCsvOption(options.fleet, true, 'seat_fleet_not_allowed', 'fleet')
      : runtimeChanged && runtime === 'agy'
        ? []
        : before.fleet;
    const advisorModel = options.advisorModel !== undefined
      ? parseNullableOption(options.advisorModel)
      : runtimeChanged && runtime !== 'claude'
        ? null
        : before.advisor_model;
    candidate = { runtime, model, advisor_model: advisorModel, effort, tools, fleet };
  }
  const dryRun = options.dryRun === true;
  const requireCatalog = before === null || options.runtime !== undefined || options.model !== undefined;
  const result = await applySeatsSettings(
    { expected_revision: options.expectedRevision ?? revision, seats: withSeatConfig(base_seats, rawId, candidate) },
    env,
    { dry_run: dryRun, edit_seat: rawId, ...(requireCatalog ? { require_catalog_models: [rawId] } : {}) },
  );
  return {
    action: 'set',
    seat: rawId,
    dry_run: dryRun,
    before: formatSeatLine(rawId, before),
    after: formatSeatLine(rawId, candidate),
    changed_keys: result.changed_keys,
    config_revision: result.config_revision,
  };
}

export async function removeCustomSeat(
  rawId: string,
  options: SeatRemoveOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<SeatMutationOutput> {
  if (isBuiltinSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_builtin_protected', `Built-in seat ${rawId} cannot be removed. Only custom worker seats under seats.custom can be removed.`);
  }
  if (!isCustomWorkerSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_id_invalid', 'Custom seat id must match ^worker-[a-z0-9][a-z0-9-]{0,30}$ and cannot be a built-in seat.');
  }
  const editing = readSeatsConfigurationForEditing(env);
  const { revision, base_seats } = editing.has_stored_seats ? editing : readSeatsConfiguration(env);
  const before = getSeatConfig(base_seats, rawId);
  if (before === null) {
    throw new SeatsConfigurationError('seat_not_found', `Custom seat ${rawId} is not configured.`);
  }
  const dryRun = options.dryRun === true;
  const result = await applySeatsSettings(
    { expected_revision: options.expectedRevision ?? revision, seats: withSeatConfig(base_seats, rawId, null) },
    env,
    { dry_run: dryRun },
  );
  return {
    action: 'remove',
    seat: rawId,
    dry_run: dryRun,
    before: formatSeatLine(rawId, before),
    after: formatSeatLine(rawId, null),
    changed_keys: result.changed_keys,
    config_revision: result.config_revision,
  };
}

function writeSeatMutationOutput(output: SeatMutationOutput, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...output }, null, 2)}\n`);
    return;
  }
  const lines = [
    ...(output.dry_run ? ['dry-run (no changes written)'] : []),
    `before: ${output.before}`,
    `after:  ${output.after}`,
    `changed_keys: ${output.changed_keys.length === 0 ? 'none' : output.changed_keys.join(', ')}`,
    `revision: ${output.config_revision}${output.dry_run ? ' (unchanged)' : ''}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function resetHandoffTarget(target: string, sha256: string | undefined, { reset, requestedAt }: ResetCommandOptions, command: Command): string {
  if (reset) {
    if (requestedAt !== undefined) command.error('--requested-at requires --no-reset.');
    if (sha256 === undefined) command.error("error: missing required argument 'sha256'");
    return target;
  }
  if (!isResetSeat(target) || sha256 !== undefined) command.error('Usage: rh seats reset <advisor|orchestrator> --no-reset');
  const caller = seatResetIdentity(process.env);
  if (caller === null) command.error('Run --no-reset from the peer seat started with rh seats argv <seat> --repository-id <id>.');
  return seatHandoffPath({ seat: target, repository: caller.repository });
}

type ResetCommandOptions = { reset: boolean; requestedAt?: string };

/** Index one finished reset. `ending` is the session record from before the reset. */
export function recordSeatReset(identity: SeatResetIdentity, ending: SeatSessionRecord | null, terminal: string, env: NodeJS.ProcessEnv): void {
  recordLifecycleEvents(() => Number(identity.repository), [{ kind: 'seat.lifecycle', phase: 'reset', seat: identity.seat, terminal: terminal || null,
    issues: [], pr: null, model: ending?.model ?? null, duration_ms: ending === null ? null : Date.now() - Date.parse(ending.startedAt),
    transcript_path: ending?.transcriptPath ?? null }], env);
}

async function runResetCommand(seatOrHandoff: string, sha256: string | undefined, options: ResetCommandOptions, command: Command, loadNotify?: () => Promise<SeatResetNotify>): Promise<void> {
  const { reset, requestedAt } = options;
  const handoff = resetHandoffTarget(seatOrHandoff, sha256, options, command);
  try {
    const executionSlots = mailboxExecutionSlotReader(process.env, payload => mailboxClientRequest(process.env, seatMailboxKey() ?? '', payload));
    // A peer without slot access must not claim, request a rewrite or release the orchestrator's request.
    const target = handoffIdentity(handoff);
    if (target?.seat === 'orchestrator' && executionSlots(target.repository).status === 'unavailable') {
      throw new SeatResetError('requester_held', 'nothing_sent', 'The mailbox did not report execution slots for this repository. A peer cannot reset the orchestrator or release its request.');
    }
    // Only a reset ends the session and replaces its SessionStart record.
    const identity = reset ? target : null;
    const ending = identity === null ? null : readSeatSession(identity);
    const result = await runSeatReset(handoff, sha256 ?? null, {
      ...(reset && loadNotify !== undefined ? { notify: await loadNotify() } : {}),
      expectedRequestedAt: requestedAt,
      executionSlots,
      resolveLaunch: identity => seatResetTarget(identity, process.env),
      relaunch: (identity, checkout, crossRuntime) => seatResetLaunch(identity, process.env, checkout, crossRuntime),
    });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result, ...(!reset ? { released: true } : {}) })}\n`);
    if (identity !== null) recordSeatReset(identity, ending, result.requester, process.env);
  } catch (error) {
    if (!(error instanceof SeatResetError)) throw error;
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, outcome: error.outcome, message: error.message, logErrors: error.logErrors })}\n`);
    process.exitCode = 1;
  }
}

/** `loadNotify` comes from the composition root, only when peer-runtime is selected. */
export function buildSeatsCommand(loadNotify?: () => Promise<SeatResetNotify>): Command {
  const seats = declareCommandEnvironment(new Command('seats'), 'local').description('Seat model pools and launch commands for Herdr panes');
  seats.command('pool')
    .description('Check which recommended seat models are available in this environment')
    .option('--json', 'Print the seat pools and exclusions as JSON')
    .action(({ json }: { json?: boolean }) => {
      try {
        const { report, stored } = refreshSeatPool();
        process.stdout.write(`${json === true ? JSON.stringify(report, null, 2) : formatSeatPool(report)}\n`);
        if (!stored) process.stderr.write('seat_pool_cache_write_failed: Could not save ~/.repo-harness/seats/pool.json for Settings.\n');
      } catch (error) {
        const failure = error instanceof SeatsConfigurationError
          ? { code: error.code, message: error.message }
          : { code: 'seat_pool_failed', message: 'Could not check seat model availability.' };
        process.stderr.write(`${JSON.stringify({ ok: false, error: failure.code, message: failure.message })}\n`);
        process.exitCode = 1;
      }
    });
  withSeatLabelOptions(seats
    .command('argv')
    .description('Print the argv that starts a seat from ~/.repo-harness/config.json; prepares Pi fleet role files when needed'))
    .option('--json', 'Print the argv, the seat brief, the source, the limits, the labels, the pane name and the tab name as JSON')
    .action(async (seat: string, options: SeatLabelInput & { json?: boolean }) => {
      let launch: Awaited<ReturnType<typeof seatLaunch>>;
      try {
        launch = (await effectiveSeatLaunch(seat, labelInput(options), process.env, process.cwd(), { providerUnavailable })).launch;
      } catch (error) {
        writeLaunchError(error);
        return;
      }
      if (options.json === true) {
        process.stdout.write(`${JSON.stringify(launch, null, 2)}\n`);
        return;
      }
      // stdout is the argv alone, so `--argv "$(rh seats argv <seat>)"` takes it as is.
      process.stdout.write(`${JSON.stringify(launch.argv)}\n`);
      process.stderr.write(`source: ${launch.source}\n`);
      for (const limit of launch.limits) {
        const note = limit.level === 'instructions_only' ? ' (written into the launch instructions only)' : '';
        process.stderr.write(`limit ${limit.subject}: ${limit.level}${note}\n`);
      }
      if (launch.labels.length > 0) process.stderr.write(`labels: ${launch.labels.join(' ')}\n`);
      if (launch.name !== null) process.stderr.write(`name: ${launch.name}\ntab: ${launch.tab}\n`);
      if (launch.ownerException !== null) process.stderr.write(`owner exception: ${launch.ownerException}\n`);
      if (launch.ownerOverride !== undefined) process.stderr.write(`${formatOwnerOverrideLine(launch.ownerOverride)}\n`);
    });
  seats.command('add')
    .description('Add a custom worker seat under seats.custom in ~/.repo-harness/config.json')
    .argument('<id>', 'Custom worker seat id matching ^worker-[a-z0-9][a-z0-9-]{0,30}$ (never a built-in id)')
    .requiredOption('--runtime <runtime>', `Seat runtime (${SEAT_RUNTIMES.join('|')})`)
    .requiredOption('--model <model>', 'Catalog model id for the seat runtime')
    .option('--effort <effort>', 'Reasoning effort (low|medium|high|xhigh|max|default)')
    .option('--tools <list>', 'Comma-separated tool groups (read,edit,shell,net,tasks,schedule,mcp,gh)')
    .option('--fleet <list>', 'Comma-separated sub-agent roles, or none')
    .option('--advisor-model <model>', 'Optional Claude advisor tool model, or none')
    .option('--expected-revision <revision>', 'Expected ~/.repo-harness/config.json revision for optimistic concurrency')
    .option('--dry-run', 'Validate and print before/after seat lines without writing')
    .option('--json', 'Print the result as JSON')
    .action(async (id: string, options: SeatAddOptions) => {
      try {
        const output = await addCustomSeat(id, options, process.env);
        writeSeatMutationOutput(output, options.json === true);
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats.command('set')
    .description('Update a built-in or custom seat in ~/.repo-harness/config.json')
    .argument('<id>', 'Built-in seat id or existing custom worker-<name> seat id')
    .option('--runtime <runtime>', `Seat runtime (${SEAT_RUNTIMES.join('|')})`)
    .option('--model <model>', 'Catalog model id for the seat runtime')
    .option('--effort <effort>', 'Reasoning effort (low|medium|high|xhigh|max|default)')
    .option('--tools <list>', 'Comma-separated tool groups (read,edit,shell,net,tasks,schedule,mcp,gh)')
    .option('--fleet <list>', 'Comma-separated sub-agent roles, or none')
    .option('--advisor-model <model>', 'Optional Claude advisor tool model, or none')
    .option('--expected-revision <revision>', 'Expected ~/.repo-harness/config.json revision for optimistic concurrency')
    .option('--dry-run', 'Validate and print before/after seat lines without writing')
    .option('--json', 'Print the result as JSON')
    .action(async (id: string, options: SeatSetOptions) => {
      try {
        const output = await setSeat(id, options, process.env);
        writeSeatMutationOutput(output, options.json === true);
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats.command('remove')
    .description('Remove a custom worker seat from seats.custom (refused while routing or a live terminal uses it)')
    .argument('<id>', 'Custom worker seat id under seats.custom')
    .option('--expected-revision <revision>', 'Expected ~/.repo-harness/config.json revision for optimistic concurrency')
    .option('--dry-run', 'Validate and print before/after seat lines without writing')
    .option('--json', 'Print the result as JSON')
    .action(async (id: string, options: SeatRemoveOptions) => {
      try {
        const output = await removeCustomSeat(id, options, process.env);
        writeSeatMutationOutput(output, options.json === true);
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats.command('use <seat> <pool-entry>')
    .description('Select a seat pool route as runtime/model, or owner for its Settings override')
    .option('--issue <n>', 'Record the change on this issue')
    .option('--parent <n>', 'Record the change on this parent issue')
    .option('--reason <reason>', 'Record route-preference, provider-unavailable or operator-request', 'route-preference')
    .action(async (seat: string, selector: string, options: { issue?: string; parent?: string; reason: string }) => {
      try {
        if (!isSeatId(seat)) throw new SeatsCommandError('seat_unknown', 'Choose a configured seat.');
        const id = seat;
        if ((options.issue === undefined) === (options.parent === undefined)) {
          throw new SeatsCommandError('label_value_invalid', 'Pass exactly one of --issue or --parent to record the route change.');
        }
        const target = options.issue === undefined ? consultIssueNumber(options.parent!, '--parent') : consultIssueNumber(options.issue, '--issue');
        const reason = ['route-preference', 'provider-unavailable', 'operator-request'].find(value => value === options.reason);
        if (reason === undefined) throw new SeatsCommandError('label_value_invalid', 'Choose route-preference, provider-unavailable or operator-request.');
        const env = process.env;
        const { revision } = readSeatsConfigurationForEditing(env);
        const agent = env.REPO_HARNESS_SEAT !== undefined && isSeatId(env.REPO_HARNESS_SEAT) ? env.REPO_HARNESS_SEAT : 'local operator';
        let commentUrl: string | undefined;
        const result = await applySeatsSettings({ expected_revision: revision, selection: { seat: id, selector,
          audit: (previous, next) => {
            const body = ['repo-harness seat use', `Seat kind: ${id}`, `Old route: ${seatRouteLabel(id, previous)}`,
              `New route: ${seatRouteLabel(id, next)}`, `Reason: ${reason}`, `Agent: ${agent}`].join('\n');
            try {
              commentUrl = runGhText({ repo_root: process.cwd() }, ['issue', 'comment', String(target), '--body-file', '-'], withSeatLine(body, env));
            } catch {
              throw new SeatsCommandError('config_invalid', 'Could not record the seat change on GitHub. The configuration was not changed.');
            }
          },
        } }, env);
        process.stdout.write(`${JSON.stringify({ ok: true, seat: id, ...result, comment_url: commentUrl })}\n`);
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats.command('overrides')
    .description('Show active owner-authorized seat route overrides (read-only)')
    .option('--json', 'Print the active overrides as JSON')
    .action(({ json }: { json?: boolean }) => {
      try {
        if (json === true) {
          const { revision, overrides } = readSeatsConfigurationForEditing(process.env);
          process.stdout.write(`${JSON.stringify({ protocol: SEAT_OVERRIDES_PROTOCOL, kind: 'seat_overrides', config_revision: revision, overrides }, null, 2)}\n`);
          return;
        }
        process.stdout.write(`${renderSeatOverridesText(process.env)}\n`);
      } catch (error) {
        writeLaunchError(error);
      }
    });
  withSeatLabelOptions(seats
    .command('launch')
    .description('Open a seat in a Herdr.app tab with the argv of seats argv; fails closed when Herdr.app opens no tab'))
    .requiredOption('--cwd <path>', 'Working directory of the seat, usually its worktree')
    .requiredOption('--task <text>', 'First message of the seat')
    .option('--focus', 'Show the new tab at once')
    .option('--json', 'Print the launch, the space and the Herdr.app placement as JSON')
    .action(async (seat: string, options: SeatLabelInput & { cwd: string; task: string; focus?: boolean; json?: boolean }) => {
      let result: Awaited<ReturnType<typeof seatTabLaunch>>;
      try {
        result = await seatTabLaunch(seat, labelInput(options), { cwd: resolve(options.cwd), task: options.task, focus: options.focus === true }, providerUnavailable, process.env);
      } catch (error) {
        writeLaunchError(error);
        return;
      }
      // Without --repository-id the launch names no repository, so it has no index.
      if (options.repositoryId !== undefined) {
        recordLifecycleEvents(() => Number(options.repositoryId), [{ kind: 'seat.lifecycle', phase: 'launch', seat, terminal: result.launch.name,
          issues: options.issue === undefined ? [] : [Number(options.issue)], pr: options.pr === undefined ? null : Number(options.pr),
          model: result.model, duration_ms: null, transcript_path: null }], process.env);
      }
      const { model: _model, modelField, ...shown } = result;
      const model = modelField === null ? {} : { model: modelField };
      const ownerOverride = result.launch.ownerOverride === undefined ? {} : { ownerOverride: result.launch.ownerOverride };
      process.stdout.write(options.json === true ? `${JSON.stringify({ ok: true, ...shown, ...model }, null, 2)}\n`
        : `${JSON.stringify({ ok: true, seat, name: result.launch.name, tab: result.launch.tab, space: result.space, placement: result.placement, ...model, ...ownerOverride })}\n`);
    });
  seats.command('space')
    .description('Print the local Herdr.app space of the repository that holds --cwd: the space that every seat launch uses (#4067)')
    .option('--cwd <path>', 'A folder in the repository; default: the current directory')
    .action((options: { cwd?: string }) => {
      try {
        const { id, name, folder } = resolveRepositorySpace(resolve(options.cwd ?? process.cwd()));
        process.stdout.write(`${JSON.stringify({ ok: true, id, name, folder })}\n`);
      } catch (error) {
        if (!(error instanceof HerdrSpaceMissingError || error instanceof HerdrCoreError)) throw error;
        const code = error instanceof HerdrSpaceMissingError ? error.code : 'seat_tab_failed';
        process.stderr.write(`${JSON.stringify({ ok: false, error: code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  seats.command('council')
    .description(`Open 1 to 3 read-only council panes (${COUNCIL_MEMBERS.join(', ')}) for one issue and write proposals outside Git worktrees`)
    .requiredOption('--issue <number>', 'Issue number to consult on')
    .requiredOption('--members <csv>', `Comma-separated council members from: ${COUNCIL_MEMBERS.join(', ')}`)
    .option('--astra-runtime <runtime>', 'Pin Astra to pi or codex for this consultation only. Unconfigured Astra prefers Pi/Magpie, then native Codex')
    .option('--parent <number>', 'Parent issue number')
    .option('--qualifier <word>', 'Round-1 pane and file suffix. Use critique to cross-examine the same members and question at the same HEAD')
    .option('--out-dir <path>', 'Dedicated proposal directory. For critique, reuse the Round-1 out_dir (required for a custom directory or suffix)')
    .option('--out <path>', 'Single-member proposal file path')
    .option('--question <text>', 'Question for the council to focus on')
    .option('--repository-id <id>', 'GitHub numeric repository ID, defaults to the current checkout’s repository')
    .option('--dry-run', 'Preview outputs and validated critique inputs as JSON without creating directories or opening tabs')
    .option('--json', 'Print the consultation as JSON')
    .action(async (options: { issue: string; members: string; astraRuntime?: string; parent?: string; qualifier?: string; outDir?: string; out?: string; question?: string; repositoryId?: string; dryRun?: boolean; json?: boolean }) => {
      const env = process.env;
      try {
        const members = parseCouncilMembers(options.members);
        const { astraRuntime } = options;
        if (astraRuntime !== undefined && (astraRuntime !== 'pi' && astraRuntime !== 'codex' || !members.includes('astra'))) {
          throw new SeatsCommandError('seat_runtime_unsupported', '--astra-runtime requires pi or codex and astra in --members.');
        }
        const dryRun = options.dryRun === true;
        const { seats: decodedSeats, overrides, enabled_runtimes, probes, agy_probe } = configuredSeats(env);
        const hasCouncilOverride = overrides.council !== undefined;
        if (hasCouncilOverride && astraRuntime !== undefined) {
          throw new SeatsCommandError('seat_runtime_unsupported', '--astra-runtime cannot replace an active council owner override.');
        }
        const pendingCouncilByTab = new Map<string, Set<string>>();
        const result = await runCouncilConsult({
          cwd: process.cwd(),
          issue: consultIssueNumber(options.issue, '--issue'),
          members,
          parent: options.parent === undefined ? undefined : consultIssueNumber(options.parent, '--parent'),
          qualifier: options.qualifier,
          repositoryId: options.repositoryId,
          outDir: options.outDir,
          out: options.out,
          question: options.question,
          dry_run: dryRun,
        }, {
          launch: async (member, labels, cwd, isDryRun) => {
            const councilExtraWritableDirs = options.outDir !== undefined
              ? [resolve(options.outDir)]
              : options.out !== undefined
                ? [dirname(resolve(options.out))]
                : undefined;
            const { launch, effective } = await effectiveSeatLaunch('council', labels, env, cwd, {
              ...(hasCouncilOverride ? {} : {
                configuredOverride: resolveCouncilMemberSeat(member, decodedSeats, env, { probes, enabledRuntimes: enabled_runtimes, astraRuntime }),
              }),
              ...(probes === undefined ? {} : { preflight: { probes, agyProbe: agy_probe } }),
              ...(councilExtraWritableDirs === undefined ? {} : { extraWritableDirs: councilExtraWritableDirs }),
              prepareFleet: !isDryRun,
              providerUnavailable,
            });
            const model = hasCouncilOverride ? shownModel('seats.council.model', effective.model) : effective.model;
            return { launch, model, shell: effective.tools.includes('shell') };
          },
          openTab: ({ task, ...rest }, opts) => {
            openSeatTab(task === undefined ? rest : { ...rest, task }, env, null, opts?.privateTask === true, pendingCouncilByTab);
          },
        });
        const activeOverride = result.members.find(row => row.ownerOverride !== undefined)?.ownerOverride;
        if (options.json === true || result.dry_run) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          if (options.json !== true && activeOverride !== undefined) {
            process.stderr.write(`${formatOwnerOverrideLine(activeOverride)}\n`);
          }
        } else {
          const lines = result.members.map(row => `${result.seat}(${row.member}) ${row.runtime}/${row.model ?? 'default'} ${row.pane_name} → ${row.out_path}`);
          if (activeOverride !== undefined) lines.push(formatOwnerOverrideLine(activeOverride));
          process.stdout.write(`${lines.join('\n')}\n`);
        }
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats
    .command('label')
    .description('Set the seat labels on the calling hc terminal; the seat argv runs it before the agent starts')
    .argument('<seat>', `${LAUNCH_SEAT_IDS.join('|')}|worker-<name>`)
    .option('--repository-id <id>', 'GitHub numeric repository id')
    .option('--issue <n>', 'Issue number')
    .option('--pr <n>', 'PR number')
    .option('--parent <n>', 'Parent issue number')
    .option('--qualifier <word>', 'Slice word of a worker pane and its mailbox thread')
    .option('--owner-exception <url>', 'Owner decision URL that lifted the quota reservation for this launch')
    .option('--agent-pid <pid>', 'Process of the launched agent (used by the launch wrapper of a review seat)')
    .option('--mailbox-binding', 'Register this launch assignment and print its mailbox binding key (used by the launch wrapper)')
    .action(async (seat: string, options: SeatLabelInput & { mailboxBinding?: boolean }) => {
      try {
        const key = await labelOwnTerminal(seat, { repositoryId: options.repositoryId, issue: options.issue, pr: options.pr, parent: options.parent, qualifier: options.qualifier, ownerException: options.ownerException, agentPid: options.agentPid }, process.env, options.mailboxBinding === true);
        if (key !== null) process.stdout.write(`${key}\n`);
      } catch (error) {
        if (!(error instanceof SeatsCommandError || error instanceof SeatPaneNameError || error instanceof HerdrCoreError)) throw error;
        const code = error instanceof HerdrCoreError ? 'label_failed' : error.code;
        process.stderr.write(`${JSON.stringify({ ok: false, error: code, message: `The seat did not start: ${error.message}` })}\n`);
        process.exitCode = 1;
      }
    });
  seats
    .command('prefix')
    .description('Set the pane prefix that labeled seat panes use for a repository')
    .requiredOption('--repo <path>', 'Adopted repository')
    .requiredOption('--pane-prefix <prefix>', 'Lowercase letter, then 1 to 5 lowercase letters or digits')
    .action((options: { repo: string; panePrefix: string }) => {
      try {
        const result = setRepoHarnessPanePrefix(options.repo, options.panePrefix);
        if (!result.registered) throw new Error(result.reason ?? 'repo is not adopted');
        process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } catch (error) {
        process.stderr.write(`${JSON.stringify({ ok: false, error: 'pane_prefix_failed', message: (error as Error).message })}\n`);
        process.exitCode = 1;
      }
    });
  seats
    .command('handoff')
    .description('Record a reset request and print its steps, or write the handoff for an open request')
    .option('--write', 'Read Markdown from stdin, write this seat’s handoff and print its path and SHA-256')
    .action((options: { write?: boolean }) => {
      try {
        const markdown = options.write ? readFileSync(0) : undefined;
        process.stdout.write(`${seatHandoff(process.env, new Date(), markdown)}\n`);
      } catch (error) {
        if (!(error instanceof SeatsCommandError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  seats
    .command('reset')
    .description('Carry out a RESET-REQUEST in the background or record NO-RESET for the peer seat')
    .usage('<handoff> <sha256> | <seat> --no-reset [--requested-at <time>]')
    .argument('<target>', 'The handoff path, or the requesting seat with --no-reset')
    .argument('[sha256]', 'The handoff sha256 of the RESET-REQUEST')
    .option('--no-reset', 'Release the open request of the advisor or orchestrator in this repository')
    .option('--requested-at <time>', 'Only release the request with this requested_at value')
    .action((target: string, sha256: string | undefined, options: ResetCommandOptions, command: Command) =>
      runResetCommand(target, sha256, options, command, loadNotify));
  registerSeatsInputCommand(seats);
  seats
    .command('ack-reset')
    .description('Acknowledge a completed seat reset from the new session segment')
    .argument('<request-id>', 'Reset request id (requested_at from request.json)')
    .option('--json', 'Print the ack record as JSON')
    .action((requestId: string, options: { json?: boolean }) => {
      try {
        const { ack, path } = ackSeatReset(requestId, process.env);
        process.stdout.write(options.json === true
          ? `${JSON.stringify({ ok: true, ...ack, ack_path: path }, null, 2)}\n`
          : `ACK-RESET ${ack.seat} ${ack.request_id} ${path}\n`);
      } catch (error) {
        if (!(error instanceof SeatResetAckError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
  return seats;
}
