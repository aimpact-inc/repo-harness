import {
  ARCHCTX_CAPABILITIES_SCHEMA_VERSION,
  INDEX_SEED_SCHEMA_VERSION,
  NATIVE_CONTEXT_PROFILE,
  NATIVE_CONTEXT_SCHEMA_VERSION,
  type ArchContextError,
  type ArchitectureDocsProjectionManifestTargetV5,
  type IndexSeedResultV1,
  type NativeContextExportV1,
  architectureDebtReportIssues,
  docsAnchorsReportIssues,
  projectionResultInvariantIssues,
  type ArchitectureDebtDeltaReportV1,
  type ArchitectureDebtReportV1,
  type ArchitectureFlowSelectorCheckV2,
  type DependencyConstraintEvaluationV1,
  type DependencyConstraintReasonCode,
  type DependencyConstraintViolationV1,
  isCanonicalRepoRelativePosixPath,
  type ProjectionExpectedSnapshotV1,
  type DocsAnchorsReportV2,
  type ProjectionFreshnessReasonCode,
  type ProjectionResultV4,
  type RefImpactV1,
  type RefImpactBatchV1,
  type RuntimeVerifyV1,
  type ProjectionSliceV1,
} from 'archctx-contracts';
import { dependencies } from '../../../package.json';
import { isPublicRepoPath } from '../public-projections/public-text';
import type { ArchitectureProjectionPolicy } from './contracts';
import {
  ARCHCTX_PROJECTION_SUBCOMMAND_DISPOSITIONS,
  buildArchctxCommandDispositions,
  hasStandaloneSyncFlag,
} from './archctx-command-policy';
import {
  ARCHCTX_SCHEMAS,
  decodeArchctxSchema,
  record,
  validateNativeContextPayload,
} from './projection-schemas';

export const ARCHCTX_REQUIRED_VERSION = dependencies.archctx;

/**
 * A delivery view of archctx's per-target output decisions. `changes[]` has one entry per targetId;
 * agent-context targets share a contract file path, so a path is listed once.
 */
export function summarizeArchitectureRender(result: ProjectionResultV4) {
  if (!result.changes) throw new Error('archctx check omitted per-target changes');
  const differing = result.changes.filter(change => change.outputChanged);
  const differingPaths = [...new Set(differing.map(change => change.path))];
  const complete = (result.status === 'noop' || result.status === 'planned')
    && result.coverage === undefined && result.humanActions.length === 0;
  return {
    status: result.status,
    renderEquivalent: complete ? differingPaths.length === 0 : null,
    differingPaths,
    // archctx adds or removes a target only when the model layout or the renderer changes.
    differingTargets: differing.map(change => ({
      targetId: change.targetId,
      layoutChanged: change.reasonCodes.some(code => code === 'target-added' || code === 'target-removed'),
    })),
    humanActions: result.humanActions,
  };
}

export interface DifferingRenderTarget { readonly targetId: string; readonly layoutChanged: boolean }

/** One first-parent commit after the newest manifest commit: its changed paths, and whether it changes the archctx renderer version. */
export interface RenderInputCommit { readonly sha: string; readonly paths: readonly string[]; readonly rendererChanged: boolean }

export interface RenderInputAuthority {
  /** Rows of the committed projection manifest, the rows archctx compares each target against. */
  readonly committedRows: Readonly<Record<string, Pick<ArchitectureDocsProjectionManifestTargetV5, 'type' | 'scope'>>>;
  /** The capability node ids of the architecture model at HEAD. */
  readonly capabilityNodeIds: ReadonlySet<string>;
  /**
   * `archctx resolve` at HEAD: undefined when no declared source footprint includes the path, the owning
   * capability node id, or null when archctx names no single owning capability.
   */
  readonly ownerOf: (path: string) => string | null | undefined;
}

/**
 * The commit that starts the daily lag clock: the first commit after M (the newest manifest commit) that
 * changes an input of a differing target, else M itself, because then the outputs already differ from M.
 * Manifest v4 changes only with a render, so M and the first commit after it can be days older than the
 * render change. archctx classes a target by the type of its manifest row (`projectionTargetChanges`):
 * an entity summary or agent context documents the capability of its row scope and renders from that
 * capability's declared source footprint; every other target renders the whole model, so from every declared
 * footprint. Every target also renders from the model (`.archcontext/`) and the renderer version; an added or
 * removed target from those alone. A null owner counts for every capability target. `commits` are oldest first.
 */
export function firstRenderChangeCommit(
  manifestCommit: string,
  commits: readonly RenderInputCommit[],
  targets: readonly DifferingRenderTarget[],
  authority: RenderInputAuthority,
): string {
  if (targets.length === 0) return manifestCommit;
  let wholeModel = false;
  const capabilities = new Set<string>();
  for (const { targetId, layoutChanged } of targets) {
    if (layoutChanged) continue;
    if (!Object.hasOwn(authority.committedRows, targetId)) throw new Error(`differing target ${targetId} has no committed manifest row`);
    const { type, scope } = authority.committedRows[targetId]!;
    if (type !== 'entity-summary' && type !== 'agent-context') { wholeModel = true; continue; }
    if (scope.entityKind !== 'capability' || scope.id === undefined || !authority.capabilityNodeIds.has(scope.id)) {
      throw new Error(`differing target ${targetId} documents ${scope.id ?? 'no entity'}, which is no capability of the architecture model`);
    }
    capabilities.add(scope.id);
  }
  const changesInput = (path: string) => {
    if (path.startsWith('.archcontext/')) return true;
    const owner = authority.ownerOf(path);
    if (owner === undefined) return false;
    return wholeModel || (capabilities.size > 0 && (owner === null || capabilities.has(owner)));
  };
  return commits.find(commit => commit.rendererChanged || commit.paths.some(changesInput))?.sha ?? manifestCommit;
}

/** The rolling writer publishes after the product merge: 11 to 102 min for 8 projections in 2026-11 (#2590). */
export const ARCHITECTURE_LAG_BOUND_MS = 3 * 60 * 60 * 1000;
export type ArchitectureFreshness = 'fresh' | 'lag' | 'stale' | 'human-action' | 'incomplete';

/**
 * The daily lane verdict. A difference is `lag` while the oldest unpublished main commit is younger than the bound,
 * because the writer publishes it later. An incomplete check gets no grace.
 */
export function classifyArchitectureFreshness(
  summary: Pick<ReturnType<typeof summarizeArchitectureRender>, 'renderEquivalent' | 'humanActions'>,
  unpublishedSince: Date,
  now: Date,
): ArchitectureFreshness {
  if (summary.renderEquivalent === true) return 'fresh';
  if (summary.renderEquivalent === null) return summary.humanActions.length > 0 ? 'human-action' : 'incomplete';
  return now.getTime() - unpublishedSince.getTime() < ARCHITECTURE_LAG_BOUND_MS ? 'lag' : 'stale';
}

export const DEFAULT_PROJECTION_PUBLISH_TIME = '02:00' as const;
export const PROJECTION_PUBLISH_TIME_ENV_KEY = 'REPO_HARNESS_PROJECTION_PUBLISH_TIME' as const;
export const PROJECTION_PUBLISH_INTERVAL_ENV_KEY = 'REPO_HARNESS_PROJECTION_PUBLISH_INTERVAL' as const;
export const PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL = 1 as const;
export const PROJECTION_VERIFIED_STATE_PROTOCOL = 1 as const;
export const MAX_PROJECTION_PUBLISH_INTERVAL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;

export interface ProjectionVerifiedPublishStateV1 {
  readonly protocol: typeof PROJECTION_VERIFIED_STATE_PROTOCOL;
  readonly verified_base_sha: string | null;
  readonly verified_result: 'published' | 'up-to-date' | null;
  readonly verified_published_commit: string | null;
  readonly updated_at: string | null;
}

export type ProjectionPublishWindowConfig =
  | { readonly kind: 'daily_time'; readonly times: readonly string[] }
  | { readonly kind: 'interval'; readonly intervalMs: number; readonly spec: string };

export interface ProjectionPublishWindowStateV1 {
  readonly protocol: typeof PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL;
  readonly last_published_slot: string | null;
  readonly last_published_at: string | null;
  readonly last_published_sha: string | null;
}

export type ProjectionPublishWindowDecision =
  | { readonly due: true; readonly slot: string }
  | { readonly due: false; readonly reason: 'before_daily_window' | 'already_published_in_window' | 'within_publish_interval'; readonly next_at: string };

const PUBLISH_TIME_PATTERN = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u;
const PUBLISH_SLOT_PATTERN = /^\d{4}-\d{2}-\d{2}@(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u;
const PUBLISH_INTERVAL_PATTERN = /^([1-9][0-9]*)\s*([smhd])$/iu;
const PUBLISH_ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const PUBLISH_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PUBLISH_INTERVAL_UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function publishTimeToMinutes(hhmm: string): number {
  const match = PUBLISH_TIME_PATTERN.exec(hhmm);
  if (match === null) throw new Error(`projection publish window time must be HH:MM (24-hour): ${JSON.stringify(hhmm)}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localPublishDateStamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localTimeOnDate(base: Date, dayOffset: number, hhmm: string): Date {
  const minutes = publishTimeToMinutes(hhmm);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, Math.floor(minutes / 60), minutes % 60, 0, 0);
}

/** Parse one or more distinct 24-hour local HH:MM publish times, sorted ascending. */
export function parseProjectionPublishTimes(raw: string | readonly string[]): readonly string[] {
  const parts = typeof raw === 'string'
    ? raw.split(',').map(part => part.trim()).filter(Boolean)
    : raw.map(part => (typeof part === 'string' ? part.trim() : ''));
  if (parts.length === 0) throw new Error(`${PROJECTION_PUBLISH_TIME_ENV_KEY} must name at least one HH:MM local time`);
  const parsed = parts.map(value => ({ value, minutes: publishTimeToMinutes(value) }));
  parsed.sort((left, right) => left.minutes - right.minutes);
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i]!.minutes === parsed[i - 1]!.minutes) {
      throw new Error(`${PROJECTION_PUBLISH_TIME_ENV_KEY} requires distinct local times: ${parsed[i]!.value}`);
    }
  }
  return Object.freeze(parsed.map(entry => entry.value));
}

/** Parse a positive duration (for example `30m`, `6h`, `24h`, `1d`) into milliseconds. */
export function parseProjectionPublishIntervalMs(raw: string): { readonly intervalMs: number; readonly spec: string } {
  const trimmed = raw.trim();
  const match = PUBLISH_INTERVAL_PATTERN.exec(trimmed);
  if (match === null) {
    throw new Error(`${PROJECTION_PUBLISH_INTERVAL_ENV_KEY} must be a positive duration like 30m, 6h, 24h, or 1d: ${JSON.stringify(raw)}`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const unitMs = PUBLISH_INTERVAL_UNIT_MS[unit];
  const intervalMs = unitMs === undefined ? Number.NaN : amount * unitMs;
  if (
    !Number.isSafeInteger(amount)
    || !Number.isSafeInteger(intervalMs)
    || intervalMs < 1_000
    || intervalMs > MAX_PROJECTION_PUBLISH_INTERVAL_MS
  ) {
    throw new Error(`${PROJECTION_PUBLISH_INTERVAL_ENV_KEY} is out of range: ${JSON.stringify(raw)}`);
  }
  return { intervalMs, spec: `${amount}${unit}` };
}

/**
 * Resolve `rh arch projection publish follow`'s window from environment overrides, defaulting to
 * once per day at fixed local time `02:00`. Setting both time and interval fails closed.
 */
export function resolveProjectionPublishWindowConfig(
  env: Readonly<Record<string, string | undefined>> = {},
): ProjectionPublishWindowConfig {
  const rawTime = env[PROJECTION_PUBLISH_TIME_ENV_KEY]?.trim();
  const rawInterval = env[PROJECTION_PUBLISH_INTERVAL_ENV_KEY]?.trim();
  const hasTime = rawTime !== undefined && rawTime !== '';
  const hasInterval = rawInterval !== undefined && rawInterval !== '';
  if (hasTime && hasInterval) {
    throw new Error(`Set only one of ${PROJECTION_PUBLISH_TIME_ENV_KEY} and ${PROJECTION_PUBLISH_INTERVAL_ENV_KEY}`);
  }
  if (hasInterval) {
    const { intervalMs, spec } = parseProjectionPublishIntervalMs(rawInterval);
    return { kind: 'interval', intervalMs, spec };
  }
  return {
    kind: 'daily_time',
    times: hasTime ? parseProjectionPublishTimes(rawTime) : Object.freeze([DEFAULT_PROJECTION_PUBLISH_TIME]),
  };
}

export function defaultProjectionPublishWindowState(): ProjectionPublishWindowStateV1 {
  return Object.freeze({
    protocol: PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL,
    last_published_slot: null,
    last_published_at: null,
    last_published_sha: null,
  });
}

export function decodeProjectionPublishWindowState(value: unknown): ProjectionPublishWindowStateV1 {
  const input = record(value, 'projection publish window state');
  if (input.protocol !== PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL) {
    throw new Error(`unsupported projection publish window state protocol: ${String(input.protocol)}`);
  }
  const actual = Object.keys(input).sort().join(',');
  const expected = 'last_published_at,last_published_sha,last_published_slot,protocol';
  if (actual !== expected) {
    throw new Error(`projection publish window state fields are [${actual}], expected [${expected}]`);
  }
  const slot = input.last_published_slot;
  const at = input.last_published_at;
  const sha = input.last_published_sha;
  if (slot !== null && (typeof slot !== 'string' || !PUBLISH_SLOT_PATTERN.test(slot))) {
    throw new Error('projection publish window state last_published_slot must be YYYY-MM-DD@HH:MM or null');
  }
  if (at !== null && (typeof at !== 'string' || !PUBLISH_ISO_UTC_PATTERN.test(at) || !Number.isFinite(Date.parse(at)))) {
    throw new Error('projection publish window state last_published_at must be a UTC ISO-8601 timestamp or null');
  }
  if (sha !== null && (typeof sha !== 'string' || !PUBLISH_SHA_PATTERN.test(sha))) {
    throw new Error('projection publish window state last_published_sha must be a 40-hex commit SHA or null');
  }
  return Object.freeze({
    protocol: PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL,
    last_published_slot: slot,
    last_published_at: at,
    last_published_sha: sha,
  });
}

/** Evaluate whether `publish follow` is due for a scheduled window run at `now`. */
export function evaluateProjectionPublishWindow(
  config: ProjectionPublishWindowConfig,
  state: ProjectionPublishWindowStateV1,
  now: Date,
): ProjectionPublishWindowDecision {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('projection publish window requires a valid Date');
  }
  if (config.kind === 'interval') {
    if (state.last_published_at === null) {
      return { due: true, slot: now.toISOString() };
    }
    const lastMs = Date.parse(state.last_published_at);
    if (!Number.isFinite(lastMs)) throw new Error(`invalid last_published_at: ${JSON.stringify(state.last_published_at)}`);
    const nextMs = lastMs + config.intervalMs;
    if (!Number.isFinite(nextMs) || Math.abs(nextMs) > MAX_JS_DATE_MS) {
      throw new Error(`projection publish next timestamp is out of Date range: ${String(nextMs)}`);
    }
    if (now.getTime() >= nextMs) {
      return { due: true, slot: now.toISOString() };
    }
    return { due: false, reason: 'within_publish_interval', next_at: new Date(nextMs).toISOString() };
  }

  const times = parseProjectionPublishTimes(config.times);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  let latest: string | null = null;
  let nextToday: string | null = null;
  for (const candidate of times) {
    if (publishTimeToMinutes(candidate) <= nowMinutes) latest = candidate;
    else if (nextToday === null) nextToday = candidate;
  }
  const nextAt = nextToday !== null
    ? localTimeOnDate(now, 0, nextToday)
    : localTimeOnDate(now, 1, times[0]!);
  if (latest === null) {
    return { due: false, reason: 'before_daily_window', next_at: nextAt.toISOString() };
  }
  const slot = `${localPublishDateStamp(now)}@${latest}`;
  if (state.last_published_slot !== null && state.last_published_slot >= slot) {
    return { due: false, reason: 'already_published_in_window', next_at: nextAt.toISOString() };
  }
  return { due: true, slot };
}

/** Record a completed publish run (scheduled window or freshness-gate bypass). */
export function recordProjectionPublishWindowSuccess(
  config: ProjectionPublishWindowConfig,
  previous: ProjectionPublishWindowStateV1,
  now: Date,
  publishedSha: string | null,
): ProjectionPublishWindowStateV1 {
  const normalizedSha = publishedSha !== null && PUBLISH_SHA_PATTERN.test(publishedSha)
    ? publishedSha
    : previous.last_published_sha;
  let nextSlot = previous.last_published_slot;
  if (config.kind === 'daily_time') {
    const times = parseProjectionPublishTimes(config.times);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    let latest: string | null = null;
    for (const candidate of times) {
      if (publishTimeToMinutes(candidate) <= nowMinutes) latest = candidate;
    }
    if (latest !== null) {
      const slot = `${localPublishDateStamp(now)}@${latest}`;
      if (nextSlot === null || slot > nextSlot) nextSlot = slot;
    }
  }
  return Object.freeze({
    protocol: PROJECTION_PUBLISH_WINDOW_STATE_PROTOCOL,
    last_published_slot: nextSlot,
    last_published_at: now.toISOString(),
    last_published_sha: normalizedSha,
  });
}

/** Bypass the publish window whenever the architecture freshness gate would fail (`stale`, `human-action`, or `incomplete`). */
export function shouldBypassPublishWindowForFreshness(freshness: ArchitectureFreshness): boolean {
  return freshness !== 'fresh' && freshness !== 'lag';
}

export function defaultProjectionVerifiedPublishState(): ProjectionVerifiedPublishPublishStateAlias {
  return Object.freeze({
    protocol: PROJECTION_VERIFIED_STATE_PROTOCOL,
    verified_base_sha: null,
    verified_result: null,
    verified_published_commit: null,
    updated_at: null,
  });
}

type ProjectionVerifiedPublishPublishStateAlias = ProjectionVerifiedPublishStateV1;

export function decodeProjectionVerifiedPublishState(value: unknown): ProjectionVerifiedPublishStateV1 {
  const input = record(value, 'projection verified publish state');
  if (input.protocol !== PROJECTION_VERIFIED_STATE_PROTOCOL) {
    throw new Error(`unsupported projection verified publish state protocol: ${String(input.protocol)}`);
  }
  const actual = Object.keys(input).sort().join(',');
  const legacyProtocol1Fields = 'protocol,updated_at,verified_base_sha,verified_result';
  const expectedProtocol1Fields = 'protocol,updated_at,verified_base_sha,verified_published_commit,verified_result';
  if (actual !== legacyProtocol1Fields && actual !== expectedProtocol1Fields) {
    throw new Error(`projection verified publish state fields are [${actual}], expected [${expectedProtocol1Fields}]`);
  }
  const sha = input.verified_base_sha;
  const result = input.verified_result;
  const publishedCommit = 'verified_published_commit' in input ? input.verified_published_commit : null;
  const updatedAt = input.updated_at;
  if (sha !== null && (typeof sha !== 'string' || !PUBLISH_SHA_PATTERN.test(sha))) {
    throw new Error('projection verified publish state verified_base_sha must be a 40-hex commit SHA or null');
  }
  if (result !== null && result !== 'published' && result !== 'up-to-date') {
    throw new Error(`projection verified publish state verified_result is invalid: ${String(result)}`);
  }
  if (publishedCommit !== null && (typeof publishedCommit !== 'string' || !PUBLISH_SHA_PATTERN.test(publishedCommit))) {
    throw new Error('projection verified publish state verified_published_commit must be a 40-hex commit SHA or null');
  }
  if (updatedAt !== null && (typeof updatedAt !== 'string' || !PUBLISH_ISO_UTC_PATTERN.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt)))) {
    throw new Error('projection verified publish state updated_at must be a UTC ISO-8601 timestamp or null');
  }
  return Object.freeze({
    protocol: PROJECTION_VERIFIED_STATE_PROTOCOL,
    verified_base_sha: sha,
    verified_result: result,
    verified_published_commit: publishedCommit,
    updated_at: updatedAt,
  });
}

export type ProjectionPublishRunCompletion =
  | {
      readonly complete: true;
      readonly needsStatusVerification: false;
      readonly result: 'up-to-date' | 'published';
      readonly baseSha: string | null;
      readonly publishedCommit: string | null;
    }
  | {
      readonly complete: false;
      readonly needsStatusVerification: true;
      readonly result: 'already-processed' | 'published';
      readonly baseSha: string | null;
      readonly publishedCommit: string | null;
    }
  | {
      readonly complete: false;
      readonly needsStatusVerification: false;
    };

export type ProjectionPublishStatusCoverage =
  | {
      readonly complete: true;
      readonly result: 'already-processed' | 'published';
      readonly baseSha: string;
    }
  | {
      readonly complete: false;
      readonly needsStatusVerification: false;
    };

interface RawArchctxEnvelope {
  readonly ok: boolean;
  readonly hasEnvelopeError: boolean;
  readonly envelopeErrorCode: string | null;
  readonly data: Record<string, unknown>;
}

function parseRawArchctxEnvelope(stdout: string): RawArchctxEnvelope | null {
  const trimmed = typeof stdout === 'string' ? stdout.trim() : '';
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const envelope = parsed as Record<string, unknown>;
  if (envelope.schemaVersion !== undefined && envelope.schemaVersion !== 'archcontext.envelope/v1') {
    return null;
  }
  if (typeof envelope.data !== 'object' || envelope.data === null || Array.isArray(envelope.data)) {
    return null;
  }
  const envErr = envelope.error;
  const envErrObj = typeof envErr === 'object' && envErr !== null && !Array.isArray(envErr)
    ? envErr as Record<string, unknown>
    : null;
  return {
    ok: envelope.ok === true,
    hasEnvelopeError: envErr != null,
    envelopeErrorCode: typeof envErrObj?.code === 'string' ? envErrObj.code : null,
    data: envelope.data as Record<string, unknown>,
  };
}

function parseArchctxEnvelopeData(stdout: string): Record<string, unknown> | null {
  const raw = parseRawArchctxEnvelope(stdout);
  if (raw === null || !raw.ok || raw.hasEnvelopeError) return null;
  return raw.data;
}

export interface ProjectionPublishEnvelopeSummary {
  readonly valid: boolean;
  readonly ok: boolean;
  readonly result: string;
  readonly projectionStatus: string | null;
  readonly baseSha: string | null;
  readonly publishedCommit: string | null;
  readonly hasError: boolean;
  readonly errorCode: string | null;
}

/**
 * Single-source-of-truth summary of `archctx projection publish --json` stdout for both completion and failure reporting.
 */
export function summarizeProjectionPublishEnvelope(stdout: string): ProjectionPublishEnvelopeSummary {
  const raw = parseRawArchctxEnvelope(stdout);
  if (raw === null) {
    return {
      valid: false,
      ok: false,
      result: '',
      projectionStatus: null,
      baseSha: null,
      publishedCommit: null,
      hasError: false,
      errorCode: null,
    };
  }
  const { data } = raw;
  const dataErr = data.error;
  const dataErrObj = typeof dataErr === 'object' && dataErr !== null && !Array.isArray(dataErr)
    ? dataErr as Record<string, unknown>
    : null;
  return {
    valid: true,
    ok: raw.ok,
    result: typeof data.result === 'string' ? data.result : '',
    projectionStatus: typeof data.projectionStatus === 'string' ? data.projectionStatus : null,
    baseSha: typeof data.baseSha === 'string' ? data.baseSha : null,
    publishedCommit: typeof data.publishedCommit === 'string' && PUBLISH_SHA_PATTERN.test(data.publishedCommit)
      ? data.publishedCommit
      : null,
    hasError: raw.hasEnvelopeError || dataErr != null,
    errorCode: (typeof dataErrObj?.code === 'string' ? dataErrObj.code : null) ?? raw.envelopeErrorCode,
  };
}

function isDirectCompletePublishRun(run: Record<string, unknown>): run is Record<string, unknown> & { readonly result: 'published' | 'up-to-date' } {
  if (run.error != null) return false;
  if (run.result === 'published') return run.projectionStatus === 'applied';
  if (run.result === 'up-to-date') return run.projectionStatus !== 'applied-partial';
  return false;
}

/**
 * Validate `archctx projection publish --json` stdout (`archcontext.envelope/v1` wrapping `ProjectionPublishRunV1`).
 * Direct completion requires `ok === true`, null/omitted `error`, and `published` with `projectionStatus === 'applied'`
 * or `up-to-date` without `applied-partial`. An `already-processed` replay or pending-publisher `published`
 * (`projectionStatus == null`, `publishedCommit !== null`) signals `needsStatusVerification: true`.
 */
export function parseProjectionPublishRunCompletion(stdout: string): ProjectionPublishRunCompletion {
  const data = parseArchctxEnvelopeData(stdout);
  if (data === null) return { complete: false, needsStatusVerification: false };
  const rawBaseSha = data.baseSha;
  const baseSha = typeof rawBaseSha === 'string' && PUBLISH_SHA_PATTERN.test(rawBaseSha) ? rawBaseSha : null;
  const rawPublishedCommit = data.publishedCommit;
  const publishedCommit = typeof rawPublishedCommit === 'string' && PUBLISH_SHA_PATTERN.test(rawPublishedCommit)
    ? rawPublishedCommit
    : null;
  if (isDirectCompletePublishRun(data)) {
    return { complete: true, needsStatusVerification: false, result: data.result, baseSha, publishedCommit };
  }
  if (data.error == null && data.result === 'already-processed') {
    return { complete: false, needsStatusVerification: true, result: 'already-processed', baseSha, publishedCommit };
  }
  if (data.error == null && data.result === 'published' && data.projectionStatus == null && publishedCommit !== null) {
    return { complete: false, needsStatusVerification: true, result: 'published', baseSha, publishedCommit };
  }
  return { complete: false, needsStatusVerification: false };
}

/**
 * Extracts a validated 40-hex `baseSha` from an `archctx projection publish --json` stdout envelope,
 * even when the outcome is incomplete or rejected (`applied-partial`, `human-action-required`, etc.).
 */
export function extractProjectionPublishBaseSha(stdout: string): string | null {
  const data = parseArchctxEnvelopeData(stdout);
  if (data === null) return null;
  return typeof data.baseSha === 'string' && PUBLISH_SHA_PATTERN.test(data.baseSha) ? data.baseSha : null;
}

/**
 * Returns true when `publish-status --json` explicitly reports `applied-partial` on `lastRun` for `expectedBaseSha`.
 */
export function statusShowsAppliedPartialForBase(statusStdout: string, expectedBaseSha: string): boolean {
  const data = parseArchctxEnvelopeData(statusStdout);
  if (data === null) return false;
  const lastRun = data.lastRun;
  if (typeof lastRun !== 'object' || lastRun === null || Array.isArray(lastRun)) return false;
  const run = lastRun as Record<string, unknown>;
  return run.baseSha === expectedBaseSha && run.projectionStatus === 'applied-partial';
}

/**
 * Verify complete projection coverage for an `already-processed` replay or pending-publisher recovery
 * using `archctx projection publish-status --json`. Accepts either:
 * 1. A complete prior run (`lastSuccessfulSha === baseSha` and `lastRun` directly complete for that SHA), or
 * 2. Pending-publisher recovery (`expectedPublishedCommit` matches a prior `failed` `lastRun` with `projectionStatus === 'applied'`).
 */
export function parseProjectionPublishStatusCoverage(
  statusStdout: string,
  expectedBaseSha: string | null,
  expectedPublishedCommit: string | null = null,
): ProjectionPublishStatusCoverage {
  const data = parseArchctxEnvelopeData(statusStdout);
  if (data === null) return { complete: false, needsStatusVerification: false };
  const lastRun = data.lastRun;
  if (typeof lastRun !== 'object' || lastRun === null || Array.isArray(lastRun)) {
    return { complete: false, needsStatusVerification: false };
  }
  const run = lastRun as Record<string, unknown>;
  const lastSuccessfulSha = typeof data.lastSuccessfulSha === 'string' && PUBLISH_SHA_PATTERN.test(data.lastSuccessfulSha)
    ? data.lastSuccessfulSha
    : null;
  if (
    lastSuccessfulSha !== null
    && (expectedBaseSha === null || lastSuccessfulSha === expectedBaseSha)
    && run.baseSha === lastSuccessfulSha
    && isDirectCompletePublishRun(run)
  ) {
    return { complete: true, result: 'already-processed', baseSha: lastSuccessfulSha };
  }
  if (
    expectedBaseSha !== null
    && expectedPublishedCommit !== null
    && PUBLISH_SHA_PATTERN.test(expectedPublishedCommit)
    && run.result === 'failed'
    && run.baseSha === expectedBaseSha
    && run.publishedCommit === expectedPublishedCommit
    && run.projectionStatus === 'applied'
  ) {
    return { complete: true, result: 'published', baseSha: expectedBaseSha };
  }
  return { complete: false, needsStatusVerification: false };
}

/**
 * Extract `data.worktreePath` from a validated `archcontext.envelope/v1` `publish-status --json` payload.
 */
export function extractProjectionPublishWorktreePath(statusStdout: string): string | null {
  const data = parseArchctxEnvelopeData(statusStdout);
  if (data === null) return null;
  return typeof data.worktreePath === 'string' && data.worktreePath.length > 0
    ? data.worktreePath
    : null;
}

/** docs drift has no published JSON schema. Validate the fields this reader consumes. */
export function decodeArchitectureHandEdits(value: unknown): Array<{ path: string; reasonCode: string }> {
  const report = record(value, 'archctx docs drift');
  if (report.schemaVersion !== 'archcontext.docs-drift/v1') throw new Error('archctx docs drift schema mismatch');
  const drift = record(report.drift, 'archctx docs drift.drift');
  if (!Array.isArray(drift.diffs)) throw new Error('archctx docs drift omitted diffs');
  return drift.diffs.map(value => {
    const diff = record(value, 'archctx docs drift diff');
    if (typeof diff.path !== 'string' || !diff.path || typeof diff.reasonCode !== 'string') throw new Error('archctx docs drift diff is invalid');
    return { path: diff.path, reasonCode: diff.reasonCode };
  }).filter(diff => diff.reasonCode === 'projection-generated-region-manually-edited'
    || diff.reasonCode === 'projection-generated-file-manually-edited');
}

export class ArchctxClientError extends Error {
  readonly code: string;
  readonly action: string;
  readonly reasonCode?: string;
  readonly details?: ArchContextError['details'];
  readonly retryable?: boolean;
  readonly providerMessage: string;

  constructor(error: Pick<ArchContextError, 'message' | 'action'> & { code: string } & Partial<Omit<ArchContextError, 'code' | 'message' | 'action'>>) {
    super(`${error.code}: ${error.message}${error.reasonCode ? ` (reasonCode: ${error.reasonCode})` : ''}; action: ${error.action}`);
    this.name = 'ArchctxClientError';
    this.code = error.code;
    this.action = error.action;
    this.reasonCode = error.reasonCode;
    this.details = error.details;
    this.retryable = error.retryable;
    this.providerMessage = error.message;
  }
}

/** The archctx model entry. archctx 0.9.1 checkpoint refuses a repository without it. */
export const ARCHCONTEXT_MANIFEST = '.archcontext/manifest.yaml';

export type NativeContextSource = { readonly kind: 'worktree' } | { readonly kind: 'ref'; readonly commit: string };

/** Validate the provider contract and bind its snapshot to the requested source. */
export function decodeNativeContextExport(value: unknown, source: NativeContextSource): NativeContextExportV1 {
  try {
    validateNativeContextPayload(value);
    const context = value as NativeContextExportV1;
    if (context.schemaVersion !== NATIVE_CONTEXT_SCHEMA_VERSION || context.profile !== NATIVE_CONTEXT_PROFILE) throw new Error('schema version or profile mismatch');
    if (source.kind === 'ref') {
      if (context.snapshot.source !== 'ref' || context.snapshot.commitSha !== source.commit) throw new Error('ref snapshot mismatch');
    } else if (context.snapshot.source !== 'worktree') throw new Error('worktree snapshot mismatch');
    return context;
  } catch (error) {
    throw new ArchctxClientError({ code: 'RH_ARCHCTX_NATIVE_CONTEXT_INVALID', action: 'update-repo-harness', message: `native context invalid: ${error instanceof Error ? error.message : String(error)}` });
  }
}

export function readArchitectureProjectionPolicy(value: unknown): ArchitectureProjectionPolicy {
  const root = record(value, 'policy');
  const architecture = root.architecture === undefined ? {} : record(root.architecture, 'policy.architecture');
  const provider = architecture.projection_provider ?? 'disabled';
  const applyMode = architecture.projection_apply ?? 'disabled';
  const requiredVersion = ARCHCTX_REQUIRED_VERSION;
  const timeoutMs = architecture.projection_timeout_ms ?? 120_000;
  if (provider !== 'disabled' && provider !== 'archctx') throw new Error('policy.architecture.projection_provider must be disabled|archctx');
  if (applyMode !== 'disabled' && applyMode !== 'manual') throw new Error('policy.architecture.projection_apply must be disabled|manual');
  if (provider === 'disabled') {
    if (applyMode !== 'disabled') throw new Error('projection_apply must be disabled when projection_provider is disabled');
    return { provider, applyMode, requiredVersion: ARCHCTX_REQUIRED_VERSION, timeoutMs: 120_000 };
  }
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1_000 || (timeoutMs as number) > 600_000) throw new Error('policy.architecture.projection_timeout_ms must be 1000..600000');
  return { provider, applyMode, requiredVersion, timeoutMs: timeoutMs as number };
}

/** The exact package pin is the whole compatibility contract: one archctx version owns one wire protocol. */
export function assertArchctxVersion(value: unknown, requiredVersion: string = ARCHCTX_REQUIRED_VERSION): void {
  const input = record(value, 'archctx capabilities');
  const pkg = record(input.package, 'archctx capabilities.package');
  if (input.schemaVersion !== ARCHCTX_CAPABILITIES_SCHEMA_VERSION || pkg.name !== 'archctx' || pkg.version !== requiredVersion) {
    throw new Error(`archctx package mismatch: expected archctx@${requiredVersion}, got ${String(pkg.name)}@${String(pkg.version)}`);
  }
}

/** ArchContext owns the result contract; repo-harness applies its published schema and invariants. */
export function assertProjectionResult(value: unknown, expectedRequestId: string): ProjectionResultV4 {
  const result = decodeArchctxSchema<ProjectionResultV4>(ARCHCTX_SCHEMAS.projectionResult, value, 'projection result');
  const issues = projectionResultInvariantIssues(result);
  if (result.requestId !== expectedRequestId) issues.push('requestId mismatch');
  if (issues.length > 0) throw new Error(`projection result invalid: ${issues.join('; ')}`);
  return result;
}

/**
 * Generated-summary freshness from one `rh arch projection check` result.
 * `stalePaths` holds the paths of targets whose render differs from the committed manifest row.
 * `complete` is false when the check failed for a reason that is not per target.
 */
export interface GeneratedSummaryFreshness {
  readonly commit: string;
  readonly stalePaths: ReadonlySet<string>;
  readonly complete: boolean;
}

/** Both codes still compare every target, so the per-target answer is complete. */
const PER_TARGET_FRESHNESS_REASONS: ReadonlySet<ProjectionFreshnessReasonCode> = new Set(['projection-output-changed', 'projection-manifest-changed']);

/**
 * Reads generated-summary freshness from a saved `rh arch projection check`
 * result. Only a check result carries `freshness`; any other result is refused.
 */
export function decodeProjectionCheckFreshness(value: unknown): GeneratedSummaryFreshness {
  const result = decodeArchctxSchema<ProjectionResultV4>(ARCHCTX_SCHEMAS.projectionResult, value, 'projection check result');
  const issues = projectionResultInvariantIssues(result);
  if (issues.length > 0) throw new Error(`projection check result invalid: ${issues.join('; ')}`);
  if (!result.freshness) throw new Error('projection result has no freshness; save the output of rh arch projection check');
  return {
    commit: result.inputSnapshot.baseHeadSha,
    stalePaths: new Set(result.freshness.staleTargets.map((target) => target.path)),
    complete: result.freshness.reasonCodes.every((code) => PER_TARGET_FRESHNESS_REASONS.has(code)),
  };
}

/** ArchContext owns the `index seed` result contract; this applies its published schema. */
export function decodeIndexSeedResult(value: unknown): IndexSeedResultV1 {
  const result = decodeArchctxSchema<IndexSeedResultV1>(ARCHCTX_SCHEMAS.indexSeed, value, 'index seed result');
  if (result.schemaVersion !== INDEX_SEED_SCHEMA_VERSION) throw new Error('index seed result schema mismatch');
  return result;
}

/** ArchContext owns the `docs anchors` report contract; this applies its schema and invariants. */
export function decodeDocsAnchorsReport(value: unknown): DocsAnchorsReportV2 {
  const report = decodeArchctxSchema<DocsAnchorsReportV2>(ARCHCTX_SCHEMAS.docsAnchors, value, 'docs anchors report');
  const issues = docsAnchorsReportIssues(report);
  if (issues.length > 0) throw new Error(`docs anchors report invalid: ${issues.join('; ')}`);
  return report;
}

/**
 * ArchContext owns the architecture debt report contract; this applies its
 * schema and invariants. The digest binds the whole report, so any change fails.
 */
export function decodeArchitectureDebtReport(value: unknown): ArchitectureDebtReportV1 {
  const report = decodeArchctxSchema<ArchitectureDebtReportV1>(ARCHCTX_SCHEMAS.architectureDebt, value, 'architecture debt report');
  assertArchitectureDebtReport(report);
  return report;
}

/** Validate the native delta and bind its snapshots to the requested commits. */
export function decodeArchitectureDebtDelta(value: unknown, baseSha: string, headSha: string): ArchitectureDebtDeltaReportV1 {
  const report = decodeArchctxSchema<ArchitectureDebtDeltaReportV1>(ARCHCTX_SCHEMAS.architectureDebtDelta, value, 'architecture debt delta');
  if (report.base.ref !== baseSha || report.base.sha !== baseSha || report.head.sha !== headSha) throw new Error('architecture debt delta snapshot mismatch');
  assertArchitectureDebtReport(report.head.debt);
  return report;
}

function assertArchitectureDebtReport(report: ArchitectureDebtReportV1): void {
  const issues = architectureDebtReportIssues(report);
  if (issues.length > 0) throw new Error(`architecture debt report invalid: ${issues.join('; ')}`);
}

export function decodeRuntimeVerify(value: unknown, base: string, head: string): RuntimeVerifyV1 {
  const report = decodeArchctxSchema<RuntimeVerifyV1>(ARCHCTX_SCHEMAS.runtimeVerify, value, 'runtime verify report');
  if (report.base !== base || report.baseSha !== base || report.headSha !== head) throw new Error('runtime verify report snapshot mismatch');
  return report;
}

export function decodeProjectionSlice(value: unknown, base: string, head: string): ProjectionSliceV1 {
  const report = decodeArchctxSchema<ProjectionSliceV1>(ARCHCTX_SCHEMAS.projectionSlice, value, 'projection slice');
  if (report.base !== base || report.baseSha !== base || report.headSha !== head) throw new Error('projection slice snapshot mismatch');
  return report;
}

/** ArchContext owns the `flows check` report contract; this applies its published schema. */
export function decodeFlowSelectorCheck(value: unknown): ArchitectureFlowSelectorCheckV2 {
  return decodeArchctxSchema<ArchitectureFlowSelectorCheckV2>(ARCHCTX_SCHEMAS.flowSelectorCheck, value, 'flows check report');
}

/** ArchContext owns the `constraints check` report contract; this applies its published schema. */
export function decodeConstraintEvaluation(value: unknown): DependencyConstraintEvaluationV1 {
  return decodeArchctxSchema<DependencyConstraintEvaluationV1>(ARCHCTX_SCHEMAS.dependencyConstraintEvaluation, value, 'constraints check report');
}

/** Status and coverage describe the entire evaluation. Only layer-direction findings belong on the map. */
export interface WorktreeConstraintObservation {
  readonly kind: 'observation';
  readonly snapshot: Readonly<ProjectionExpectedSnapshotV1>;
  readonly rulesDigest: string;
  readonly providerVersion: string;
  readonly measuredAt: string;
  readonly status: Exclude<DependencyConstraintEvaluationV1['status'], 'not-applicable'>;
  readonly coverage: DependencyConstraintEvaluationV1['coverage'];
  readonly reasonCodes: readonly DependencyConstraintReasonCode[];
  readonly constraintIds: readonly string[];
  readonly layerDirectionIds: readonly string[];
  readonly violations: readonly Required<DependencyConstraintViolationV1>[];
}

export type WorktreeConstraintRead =
  | WorktreeConstraintObservation
  | { readonly kind: 'gap'; readonly reason: 'inputs_moved' | 'model_worktree_dirty' | 'model_layers_undeclared'
      | 'layer_direction_undeclared' | 'git_read_failed' | 'timeout' | 'launch_failed' | 'contract_invalid' }
  | { readonly kind: 'gap'; readonly reason: 'archctx_refused'; readonly code: string; readonly reasonCode: string | null };

/** Only structured, public fields can cross the read boundary. Warnings and unresolved import text stay local. */
export function worktreeConstraintObservation(
  value: unknown,
  binding: Pick<WorktreeConstraintObservation, 'snapshot' | 'rulesDigest' | 'providerVersion' | 'measuredAt'>,
  layerDirection: ReadonlySet<string>,
  model: NativeContextExportV1['model'],
): WorktreeConstraintObservation {
  const { status, coverage, reasonCodes, constraintIds, violations, unresolvedImports } = decodeConstraintEvaluation(value);
  const evaluated = new Set(constraintIds);
  const ids = [binding.snapshot.repositoryId, binding.snapshot.workspaceId, ...constraintIds];
  if (ids.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) || evaluated.size !== constraintIds.length
    || ![...layerDirection].every(id => evaluated.has(id)) || violations.some(v => !evaluated.has(v.constraintId))
    || status === 'not-applicable' || (status === 'violated') !== (violations.length > 0)
    || (status === 'pass' && (coverage !== 'complete' || reasonCodes.length > 0 || unresolvedImports.length > 0))) {
    throw new Error('inconsistent constraint evaluation');
  }
  const layers = new Map(model.nodes.map(node => [node.id, node.layer]));
  const publicPath = (path: string) => isCanonicalRepoRelativePosixPath(path) && isPublicRepoPath(path);
  const findings = violations.filter(v => layerDirection.has(v.constraintId)).map(v => {
    const { constraintId, fromPath, toPath, fromNode, toNode, fromLayer, toLayer, severity } = v;
    if (!publicPath(fromPath) || !publicPath(toPath) || fromLayer === undefined || toLayer === undefined
      || layers.get(fromNode) !== fromLayer || layers.get(toNode) !== toLayer) {
      throw new Error('invalid layer-direction endpoints');
    }
    return { constraintId, fromPath, toPath, fromNode, toNode, fromLayer, toLayer, severity };
  });
  return {
    kind: 'observation', ...binding, status, coverage, reasonCodes, constraintIds,
    layerDirectionIds: [...layerDirection], violations: findings,
  };
}

/** `refs` reads commits. `paths` reads the worktree model at `head`. */
export type RefImpactSource =
  | { readonly kind: 'refs'; readonly base: string; readonly head: string }
  | { readonly kind: 'paths'; readonly head: string };

/** ArchContext owns the `impact` report contract; this applies its published schema and binds the snapshots to the request. */
export function decodeRefImpact(value: unknown, source: RefImpactSource): RefImpactV1 {
  const report = decodeArchctxSchema<RefImpactV1>(ARCHCTX_SCHEMAS.refImpact, value, 'impact report');
  bindRefImpact(report, source);
  return report;
}

function bindRefImpact(report: RefImpactV1, source: RefImpactSource): void {
  const bound = source.kind === 'refs'
    ? report.base?.source === 'ref' && report.base.commitSha === source.base && report.head.source === 'ref' && report.head.commitSha === source.head
    : report.base === null && report.head.source === 'worktree' && report.head.headSha === source.head;
  if (!bound) throw new Error('impact report snapshot mismatch');
}

export function decodeRefImpactBatch(value: unknown, ids: readonly string[], head: string): ReadonlyMap<string, RefImpactBatchV1['items'][number]> {
  const report = decodeArchctxSchema<RefImpactBatchV1>(ARCHCTX_SCHEMAS.refImpactBatch, value, 'impact batch');
  const remaining = new Set(ids);
  const items = new Map<string, RefImpactBatchV1['items'][number]>();
  for (const item of report.items) {
    if (!remaining.delete(item.id)) throw new Error('impact batch returned an unexpected or duplicate ID');
    if ('impact' in item) bindRefImpact(item.impact, { kind: 'paths', head });
    items.set(item.id, item);
  }
  if (remaining.size > 0) throw new Error('impact batch omitted a requested ID');
  return items;
}

export const ARCHITECTURE_DEBT_COMMAND = 'rh arch debt --json';
// archctx names its own CLI in item actions, but a global install has no archctx
// on PATH. Name the repo-harness command that runs the same report. An archctx
// action without one points to the full debt report instead.
export const MANAGED_ARCHCTX_ACTIONS: ReadonlyMap<string, string> = new Map([['archctx docs anchors --json', 'rh arch projection anchors --json']]);

export function managedArchctxAction(raw: string): string {
  const action = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return MANAGED_ARCHCTX_ACTIONS.get(action) ?? (/^archctx(\s|$)/.test(action) ? ARCHITECTURE_DEBT_COMMAND : action);
}

export type ArchctxDisposition = 'pass' | 'owned' | 'refused';
export interface ArchctxCommandDisposition { readonly disposition: ArchctxDisposition; readonly use?: string }

/**
 * One entry for each command of the pinned archctx help envelope, plus `docs`.
 * `rh arch` starts archctx only for `pass` (and read-only `sync --check`); a
 * test fails when the help list and these keys differ.
 */
export const ARCHCTX_COMMAND_DISPOSITIONS: Readonly<Record<string, ArchctxCommandDisposition>> = buildArchctxCommandDispositions();

/** The refusal text for a command that `rh arch` does not start, or null when it starts. */
export function archctxRefusal(args: readonly string[]): string | null {
  const [command = '', sub = ''] = args;
  if (command === 'sync' && hasStandaloneSyncFlag(args.slice(1))) return null;
  const nested = command === 'projection';
  const table = nested ? ARCHCTX_PROJECTION_SUBCOMMAND_DISPOSITIONS : ARCHCTX_COMMAND_DISPOSITIONS;
  const key = nested ? sub : command;
  const name = nested ? `${command} ${sub}` : command;
  const entry = Object.hasOwn(table, key) ? table[key] : undefined;
  if (!entry) return `arch_command_unknown: ${name}`;
  if (entry.disposition === 'pass') return null;
  return `arch_command_${entry.disposition}: ${name}. Use: ${entry.use}`;
}
