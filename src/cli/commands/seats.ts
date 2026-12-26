import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'path';
import { SeatPaneNameError } from '../../core/board/seats-dispatch/seat-pane-name';
import { SEAT_OVERRIDES_PROTOCOL, seatOverrideIds, type SeatLaunchOverrideV1 } from '../../core/board/seats-dispatch/seat-overrides';
import {
  COUNCIL_TOOLS,
  DEFAULT_SEATS_CONFIG,
  LAUNCH_ROLE_SEAT_IDS,
  REVIEW_TOOLS,
  ROUTING_CLASSES,
  SEAT_RUNTIMES,
  WORKER_TOOLS,
  agyEffortValid,
  agySeatTools,
  allowedSeatFleetRoles,
  getSeatConfig,
  isCouncilSeat,
  isReviewSeat,
  isRoleSeatId,
  isSeatId,
  isWorkerHarness,
  isWorkerSeat,
  seatConfigField,
  withSeatConfig,
  withWorkerHarness,
  workerSeatIds,
  type LaunchSeatId,
  type SeatConfigV1,
  type SeatId,
  type SeatRuntime,
  type SeatTool,
} from '../../core/board/seats-settings';
import { workerSeatId } from '../../core/board/worker-seat-id';
import { seatRouteLabel, shownModel, type SeatRouteV1 } from '../../core/board/seats-dispatch/seat-routing';
import { readAntigravityTranscriptBytes } from '../../effects/board/antigravity-transcript';
import { setRepoHarnessPanePrefix } from '../../effects/repo-registry';
import { HerdrSpaceMissingError, resolveRepositorySpace, seatLoginShell } from '../../effects/terminal/herdr-app';
import { HerdrCoreError } from '../../effects/terminal/herdr-core';
import { SeatResetAckError, ackSeatReset, readSeatSession, readTranscriptBytes, seatResetRequestState, writeSeatHandoff, writeSeatResetRequest, type SeatRelaunch, type SeatResetTarget, type SeatSessionRecord } from '../../effects/board/seats-dispatch/seat-reset';
import { seatHandoffPath, seatHandoffSteps, seatResetIdentity, type SeatResetIdentity } from '../../core/board/seats-dispatch/seat-reset';
import { recordLifecycleEvents } from '../../effects/board/board-snapshot/lifecycle-index';
import { COUNCIL_MEMBERS, parseCouncilMembers } from '../../core/board/seats-dispatch/planner-consult';
import { runCouncilConsult } from '../../effects/board/seats-dispatch/planner-consult';
import { formatSeatPool, unavailableDefaultSeatReason, usableWorkerModels } from '../../core/board/seats-dispatch/seat-pool';
import { SeatTiersInvalidError, decodeSeatTiers, seatTiers, withSeatTiers, type SeatTierRoute, type SeatTiersV1 } from '../../core/board/seats-dispatch/seat-tiers';
import { applySeatsSettings, readSeatPoolCache, readSeatsConfiguration, readSeatsConfigurationForEditing, refreshSeatPool, SeatsConfigurationError, type SeatsConfigurationErrorCode } from '../../effects/board/seats-dispatch/seats-configuration';
import { storeTierModels } from '../../effects/board/seats-dispatch/seats-pool-store';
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
 * returns the steps of the seat. Only the Supervisor restarts the orchestrator, at its own size thresholds.
 */
export function seatHandoff(env: NodeJS.ProcessEnv = process.env, now = new Date(), markdown?: Buffer): string {
  const identity = seatResetIdentity(env);
  if (identity === null) {
    throw new SeatsCommandError('seat_identity_missing', 'REPO_HARNESS_SEAT and REPO_HARNESS_SEAT_REPOSITORY name no orchestrator seat: start the seat with rh seats argv <seat> --repository-id <id>.');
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
      return `HANDOFF-WRITTEN ${seatHandoffPath(identity)} ${writeSeatHandoff(identity, markdown)}`;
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
  return seatHandoffSteps(identity, host);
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

export interface SeatSetOptions {
  readonly runtime?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly tools?: string;
  readonly fleet?: string;
  readonly advisorModel?: string;
  readonly harness?: string;
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
}

export interface SeatTiersOptions {
  readonly file?: string;
  readonly expectedRevision?: string;
  readonly dryRun?: boolean;
}

export interface SeatTiersOutput {
  readonly dry_run: boolean;
  readonly before: SeatTiersV1;
  readonly after: SeatTiersV1;
  readonly added: readonly SeatId[];
  readonly removed: readonly SeatId[];
  readonly changed_keys: readonly string[];
  readonly config_revision: string;
}

export interface SeatMutationOutput {
  readonly action: 'set';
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
    ...(isWorkerSeat(id) ? [`harness=${seat.harness ?? 'none'}`] : []),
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
  return WORKER_TOOLS;
}

function defaultFleetForSeat(id: SeatId, runtime: SeatRuntime): readonly string[] {
  return runtime === 'agy' ? [] : allowedSeatFleetRoles(id);
}

/** Read the worker lists, or replace them with the lists of a file through the range-checked settings writer. */
export async function applySeatTiers(options: SeatTiersOptions, env: NodeJS.ProcessEnv = process.env): Promise<SeatTiersOutput> {
  const editing = readSeatsConfigurationForEditing(env);
  const { revision, base_seats } = editing.has_stored_seats ? editing : readSeatsConfiguration(env);
  const before = seatTiers(base_seats);
  if (options.file === undefined) return { dry_run: true, before, after: before, added: [], removed: [], changed_keys: [], config_revision: revision };
  let next;
  try {
    next = withSeatTiers(base_seats, decodeSeatTiers(JSON.parse(readFileSync(options.file, 'utf8'))));
  } catch (error) {
    if (error instanceof SeatTiersInvalidError) throw new SeatsConfigurationError('seat_tiers_invalid', error.message);
    throw new SeatsConfigurationError('seat_tiers_invalid', error instanceof SyntaxError ? 'The tiers file is not valid JSON.' : 'Could not read the tiers file.');
  }
  const [previousIds, nextIds] = [workerSeatIds(base_seats), workerSeatIds(next)];
  const added = nextIds.filter(id => !previousIds.includes(id));
  const dryRun = options.dryRun === true;
  const result = await applySeatsSettings({ expected_revision: options.expectedRevision ?? revision, seats: next }, env, { dry_run: dryRun, check_seats: nextIds });
  return { dry_run: dryRun, before, after: seatTiers(next), added, removed: previousIds.filter(id => !nextIds.includes(id)), changed_keys: result.changed_keys, config_revision: result.config_revision };
}

function formatSeatTiers(tiers: SeatTiersV1): string {
  const line = (list: string, entries: readonly (SeatTierRoute & { readonly priority?: number })[]): string => {
    const seats = entries.map(entry => `${workerSeatId(entry)}${entry.priority === undefined ? '' : ` (${entry.priority})`} harness=${entry.harness ?? 'none'}`);
    return `${list}: ${seats.join(', ') || 'none'}`;
  };
  return [...ROUTING_CLASSES, 'unrouted' as const].map(list => line(list, tiers[list])).join('\n');
}

export async function setSeat(
  rawId: string,
  options: SeatSetOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SeatMutationOutput> {
  if (!isSeatId(rawId)) {
    throw new SeatsConfigurationError('seat_not_found', 'Unknown seat. Use a role seat, or a worker seat that rh seats tiers prints.');
  }
  const hasChange = options.runtime !== undefined || options.model !== undefined || options.effort !== undefined
    || options.tools !== undefined || options.fleet !== undefined || options.advisorModel !== undefined || options.harness !== undefined;
  if (!hasChange) {
    throw new SeatsConfigurationError('config_invalid', 'Specify at least one field to update (--runtime, --model, --effort, --tools, --fleet, --advisor-model, or --harness).');
  }
  const harness = options.harness === 'none' ? null : options.harness;
  if (harness !== undefined && (!isWorkerSeat(rawId) || (harness !== null && !isWorkerHarness(harness)))) {
    throw new SeatsConfigurationError('config_invalid', 'Only a worker seat takes --harness lean, guided or none.');
  }
  if (isWorkerSeat(rawId) && (options.runtime !== undefined || options.model !== undefined || options.effort !== undefined)) {
    throw new SeatsConfigurationError('seat_route_fixed', 'The id of a worker seat states its runtime, model and effort. Write another worker seat with rh seats tiers --file <json>.');
  }
  const editing = readSeatsConfigurationForEditing(env);
  const { revision, base_seats } = editing.has_stored_seats ? editing : readSeatsConfiguration(env);
  const before = getSeatConfig(base_seats, rawId);
  if (isWorkerSeat(rawId) && before === null) {
    throw new SeatsConfigurationError('seat_not_found', `Worker seat ${rawId} does not exist. Use rh seats tiers --file <json> to create it.`);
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
    candidate = { ...before, runtime, model, advisor_model: advisorModel, effort, tools, fleet };
    if (harness !== undefined) candidate = withWorkerHarness(candidate, harness);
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

/** Index one finished reset. `ending` is the session record from before the reset. */
export function recordSeatReset(identity: SeatResetIdentity, ending: SeatSessionRecord | null, terminal: string, env: NodeJS.ProcessEnv): void {
  recordLifecycleEvents(() => Number(identity.repository), [{ kind: 'seat.lifecycle', phase: 'reset', seat: identity.seat, terminal: terminal || null,
    issues: [], pr: null, model: ending?.model ?? null, duration_ms: ending === null ? null : Date.now() - Date.parse(ending.startedAt),
    transcript_path: ending?.transcriptPath ?? null }], env);
}

export function buildSeatsCommand(): Command {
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
  seats.command('tiers')
    .description('Print the worker lists deep, normal, fast and frontend, or replace them and all worker seats from a file')
    .option('--file <json>', 'JSON with four lists of { runtime, model, effort, priority } and optional unrouted seats. Each entry can set harness to lean or guided.')
    .option('--expected-revision <revision>', 'Expected ~/.repo-harness/config.json revision for optimistic concurrency')
    .option('--dry-run', 'Validate and print the lists before and after without writing')
    .option('--json', 'Print the result as JSON')
    .action(async (options: SeatTiersOptions & { json?: boolean }) => {
      try {
        const env = process.env;
        const output = await applySeatTiers(options, env);
        if (options.file !== undefined && !output.dry_run) {
          const cache = readSeatPoolCache(env);
          try { storeTierModels(usableWorkerModels(cache?.status === 'ready' ? cache.report : refreshSeatPool(env).report), env); }
          catch { process.stderr.write('seat_tier_models_write_failed: rh setup check cannot tell when the usable models change.\n'); }
        }
        const { before, after, added, removed, changed_keys, config_revision } = output;
        process.stdout.write(options.file === undefined
          ? options.json === true ? `${JSON.stringify({ config_revision, tiers: before }, null, 2)}\n` : `${formatSeatTiers(before)}\nrevision: ${config_revision}\n`
          : options.json === true ? `${JSON.stringify({ ok: true, ...output }, null, 2)}\n`
            : [...(output.dry_run ? ['dry-run (no changes written)'] : []), 'before:', formatSeatTiers(before), 'after:', formatSeatTiers(after),
              `added: ${added.join(', ') || 'none'}`, `removed: ${removed.join(', ') || 'none'}`, `changed_keys: ${changed_keys.join(', ') || 'none'}`,
              `revision: ${config_revision}${output.dry_run ? ' (unchanged)' : ''}`, ''].join('\n'));
      } catch (error) {
        writeLaunchError(error);
      }
    });
  seats.command('set')
    .description('Update a role seat, or the tools, sub-agents, advisor model and harness of a worker seat, in ~/.repo-harness/config.json')
    .argument('<id>', 'Role seat id or the id of a worker seat')
    .option('--runtime <runtime>', `Seat runtime (${SEAT_RUNTIMES.join('|')})`)
    .option('--model <model>', 'Catalog model id for the seat runtime')
    .option('--effort <effort>', 'Reasoning effort (low|medium|high|xhigh|max|default)')
    .option('--tools <list>', 'Comma-separated tool groups (read,edit,shell,net,tasks,schedule,mcp,gh)')
    .option('--fleet <list>', 'Comma-separated sub-agent roles, or none')
    .option('--advisor-model <model>', 'Optional Claude advisor tool model, or none')
    .option('--harness <mode>', 'Worker guidance (lean|guided|none). Use none to remove the choice and run guided.')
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
  seats.command('use <seat> <pool-entry>')
    .description('Select a route from the pool of a role seat as runtime/model, or owner for its Settings override')
    .option('--issue <n>', 'Record the change on this issue')
    .option('--parent <n>', 'Record the change on this parent issue')
    .option('--reason <reason>', 'Record route-preference, provider-unavailable or operator-request', 'route-preference')
    .action(async (seat: string, selector: string, options: { issue?: string; parent?: string; reason: string }) => {
      try {
        if (!isRoleSeatId(seat)) throw new SeatsCommandError('seat_unknown', 'Choose a role seat. The id of a worker seat states its route.');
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
    .argument('<seat>', `${LAUNCH_ROLE_SEAT_IDS.join('|')}|worker-<model>-<effort>`)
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
