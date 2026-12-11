// The notify relay: a long-lived repo-harness process in a labeled hc terminal. It follows
// `hc events --json --label repo-harness.notify=on` (RH_NOTIFY_LABELS) and sends one bot event per blocked or
// done turn to the Bot webhook and the selected human channels.

import { hostname } from 'node:os';
import { isAutopilotParkCategory } from '../../core/board/autopilot';
import {
  ATTENTION_FINDING_EVENT_KIND,
  DISCORD_MAX_CONTENT_CHARS,
  MERGE_OUTCOME_UNKNOWN_EVENT_KIND,
  OWNER_DIGEST_EVENT_KIND,
  TELEGRAM_MAX_TEXT_CHARS,
  shouldNotifyHumanChannel,
  splitHumanChannelText,
  type BlockedBoardContextV1,
} from '../../core/board/attention-inbox/owner-inbox';
import { NOTIFY_CHANNEL_SECRET_KEYS } from '../../core/decision/notify-secret-keys';
import { redactSecretValue } from '../../core/evidence/redaction';
import { sha256Hex } from '../../core/evidence/sha256';
import type { JsonValue } from '../../core/evidence/types';
import { ABSENT_ASSIGNMENT_VALUE, containsSecret, isSecretFieldName, redactSecretAssignments, replaceSecrets } from '../../core/security/secret-patterns';
import { NAME_PATTERN, botEvent } from '../../../assets/herdr/github-events/bot-event.mjs';
import { NOTIFY_INSTALL_COMMAND } from '../../core/decision/notify-relay-record';
import {
  EMPTY_RELAY_DELIVERIES,
  NOTIFY_CHANNELS,
  type NotifyChannel,
  type RelayAttemptV1,
  type RelayDeliveriesV1,
} from '../../core/decision/notify-relay-record';
import { collectDenylistSecretValues } from '../evidence/secret-env';
import { hcEvents, type HcEventStream, type HcStreamItem } from './herdr-core';
import { RH_LABEL, RH_NOTIFY_LABELS, type HcLabels } from './herdr-labels';
import { writePrivateFile } from './herdr-notify-install';
import { NOTIFY_DONE_KEYS, NotifyConfigError, notifyDeliveriesPath, readNotifyConfig, readRelayDeliveries, type NotifyConfig } from './notify-read';
import { clearOsc7577Resume, currentProcessOsc7577Argv, registerOsc7577Resume, withoutOsc7577Token, type Osc7577Stdout } from './osc7577';

const TIMEOUT_MS = 5_000;
const ID_PATTERN = /^[\w.:@/-]{1,128}$/;
const CHANNEL_NAMES: Readonly<Record<NotifyChannel, string>> = { webhook: 'WEBHOOK', slack: 'SLACK', discord: 'DISCORD', telegram: 'TELEGRAM' };

/** The one serializer of the config file; install writes it and the relay reads it per event. */
export function renderNotifyConfig(config: NotifyConfig): string {
  return [...NOTIFY_CHANNEL_SECRET_KEYS, ...NOTIFY_DONE_KEYS].map(key => `${key}='${config[key]}'`).join('\n') + '\n';
}

interface TerminalFacts {
  readonly name: string | null;
  readonly cwd: string | null;
  readonly labels: HcLabels;
  readonly app: string | null;
  readonly kind: string | null;
}

interface Target {
  readonly channel: NotifyChannel;
  readonly url: string;
  readonly bodies: readonly unknown[];
  readonly headers?: Readonly<Record<string, string>>;
}

export interface NotifyEventInputV1 {
  readonly repository: string | null;
  readonly kind: string;
  readonly data: Record<string, unknown>;
  readonly text: string;
  readonly skip_channels?: readonly NotifyChannel[];
  /** Optional per-channel count of leading chunks already confirmed on an earlier attempt. */
  readonly skip_chunks?: Readonly<Partial<Record<NotifyChannel, number>>>;
  /** Optional per-channel SHA-256 destination fingerprints matching `skip_channels` / `skip_chunks`. */
  readonly skip_channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  /** Optional per-channel SHA-256 rendered-chunk-sequence fingerprints matching `skip_chunks`. */
  readonly skip_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

export interface NotifyEventDeliveryResultV1 {
  readonly status: 'sent' | 'failed' | 'not_configured';
  readonly succeeded_channels: readonly NotifyChannel[];
  readonly failed_channels: readonly NotifyChannel[];
  /** Confirmed prefix chunk counts for channels that failed mid-stream on multi-chunk payloads. */
  readonly channel_chunks_sent?: Readonly<Partial<Record<NotifyChannel, number>>>;
  /** Non-secret SHA-256 destination fingerprints for channels with completed or partial progress. */
  readonly channel_targets?: Readonly<Partial<Record<NotifyChannel, string>>>;
  /** SHA-256 fingerprints of the rendered chunk sequence for channels in `channel_chunks_sent`. */
  readonly channel_chunks_sha256?: Readonly<Partial<Record<NotifyChannel, string>>>;
}

export interface BlockedTurnClassifyInputV1 {
  readonly terminal: string;
  readonly cwd: string | null;
  readonly repository: string | null;
  readonly task: string | undefined;
  readonly labels: HcLabels;
  readonly blocked_kind: string | null;
}

const label = (labels: HcLabels, key: string, pattern: RegExp): string | undefined => {
  const value = labels[key];
  return value !== undefined && pattern.test(value) ? value : undefined;
};

function targets(
  config: NotifyConfig,
  state: 'blocked' | 'done',
  envelope: unknown,
  text: string,
  includeHumanChannels = true,
): Target[] {
  const all: (Target | null)[] = [
    { channel: 'webhook', url: config.WEBHOOK_URL!, bodies: [envelope],
      headers: { authorization: `Bearer ${config.WEBHOOK_KEY}`, 'x-webhook-key': config.WEBHOOK_KEY } },
    includeHumanChannels && config.SLACK_WEBHOOK_URL ? { channel: 'slack', url: config.SLACK_WEBHOOK_URL,
      bodies: [{ text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') }] } : null,
    includeHumanChannels && config.DISCORD_WEBHOOK_URL ? { channel: 'discord', url: config.DISCORD_WEBHOOK_URL,
      bodies: splitHumanChannelText(text, DISCORD_MAX_CONTENT_CHARS).map(content => ({ content, allowed_mentions: { parse: [] } })) } : null,
    includeHumanChannels && config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID
      ? { channel: 'telegram', url: `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`,
        bodies: splitHumanChannelText(text, TELEGRAM_MAX_TEXT_CHARS).map(chunk => ({ chat_id: config.TELEGRAM_CHAT_ID, text: chunk })) } : null,
  ];
  return all.filter((target): target is Target => target !== null
    && (state === 'blocked' || config[`${CHANNEL_NAMES[target.channel]}_NOTIFY_DONE` as typeof NOTIFY_DONE_KEYS[number]] === '1'));
}

const SAFE_GITHUB_PERMALINK_PATTERN = /(?<![A-Za-z0-9+.:/@-])https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}\/(?:issues|pull)\/[1-9][0-9]{0,9}(?:#issuecomment-[1-9][0-9]{0,19})?(?![A-Za-z0-9+/_?&=%@#-])/u;
const SAFE_GITHUB_PERMALINK_WHOLE_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}\/(?:issues|pull)\/[1-9][0-9]{0,9}(?:#issuecomment-[1-9][0-9]{0,19})?$/u;
const SAFE_ENTROPY_PRESERVED_PATTERN = new RegExp(
  `${SAFE_GITHUB_PERMALINK_PATTERN.source}|(?<![A-Za-z0-9+/_-])sha256:[0-9a-f]{64}(?![A-Za-z0-9+/_-])`,
  'gu',
);
const BARE_USERINFO_URL_PATTERN = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@[^\s<>"']+/gi;
const SHA40_FIELDS: ReadonlySet<string> = new Set(['head_sha', 'subject_sha', 'commit', 'sha']);
const SHA40_PATTERN = /^[0-9a-f]{40}$/iu;
const STRUCTURED_ID_FIELDS: ReadonlySet<string> = new Set([
  'slot',
  'kind',
  'category',
  'rule',
  'priority',
  'route',
  'target_kind',
  'blocked_kind',
  'owner_park_category',
  'status',
]);
const SAFE_REPOSITORY_PATTERN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}|[A-Za-z0-9._-]{1,100})$/u;
const RELAY_IDENTITY_ID_FIELDS: ReadonlySet<string> = new Set(['task', 'request_id', 'terminal', 'host', 'agent']);
const RELAY_IDENTITY_NAME_FIELDS: ReadonlySet<string> = new Set(['name']);

function isRelayIdentityLeaf(path: readonly string[], value: string): boolean {
  if (path.length !== 1) return false;
  const key = path[0];
  if (key === undefined) return false;
  if (RELAY_IDENTITY_ID_FIELDS.has(key) && ID_PATTERN.test(value)) return true;
  if (RELAY_IDENTITY_NAME_FIELDS.has(key) && NAME_PATTERN.test(value)) return true;
  return false;
}

function isTypedNotifyEntropyExemptLeaf(key: string | undefined, value: string): boolean {
  if (key === undefined) return false;
  if (SHA40_FIELDS.has(key) && SHA40_PATTERN.test(value)) return true;
  if (key === 'repository' && SAFE_REPOSITORY_PATTERN.test(value)) return true;
  if (STRUCTURED_ID_FIELDS.has(key) && value.length > 0 && value.length < 32 && !/\s/u.test(value)) return true;
  if (key === 'url' && SAFE_GITHUB_PERMALINK_WHOLE_PATTERN.test(value)) return true;
  return false;
}

function notifyKnownSecrets(env: NodeJS.ProcessEnv, config: NotifyConfig): readonly string[] {
  const values = new Set<string>(collectDenylistSecretValues(env));
  for (const secret of [config.WEBHOOK_URL, config.WEBHOOK_KEY, config.SLACK_WEBHOOK_URL, config.DISCORD_WEBHOOK_URL, config.TELEGRAM_BOT_TOKEN]) {
    if (typeof secret === 'string' && secret.length > 0) values.add(secret);
  }
  return [...values];
}

function scrubResidualSecrets(text: string): string {
  return redactSecretAssignments(
    replaceSecrets(text).replace(BARE_USERINFO_URL_PATTERN, '[CREDENTIAL URL REDACTED]'),
    { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true },
  );
}

/**
 * Redact outbound notification text in three ordered stages so high-entropy hashing never breaks
 * structured URL/assignment detectors:
 * 1. Exact literal replacement of known env/config secrets (`entropyExempt: true`),
 * 2. Structured credential scrubbing (`replaceSecrets`, scheme-agnostic userinfo URLs, and
 *    case-insensitive/quoted credential assignments including `Authorization` and escaped `#`),
 * 3. High-entropy D6 redaction over remaining spans, preserving public GitHub permalinks (up to
 *    GitHub's 39-char owner / 100-char repo limits) and already-hashed `sha256:<64hex>` tokens.
 */
function redactNotifyText(text: string, knownSecrets: readonly string[]): string {
  const withoutKnown = redactSecretValue(text, knownSecrets, { entropyExempt: true });
  const scrubbed = scrubResidualSecrets(withoutKnown);
  let out = '';
  let cursor = 0;
  const pattern = new RegExp(SAFE_ENTROPY_PRESERVED_PATTERN.source, 'gu');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(scrubbed)) !== null) {
    if (match.index > cursor) {
      out += redactSecretValue(scrubbed.slice(cursor, match.index), []);
    }
    out += match[0];
    cursor = match.index + match[0].length;
  }
  if (cursor < scrubbed.length) {
    out += redactSecretValue(scrubbed.slice(cursor), []);
  }
  return out;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map(item => toJsonValue(item));
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = toJsonValue(entry);
    }
    return out;
  }
  return String(value);
}

/**
 * Redact every string leaf in outbound notification `data` before constructing `botEvent` or channel payloads.
 * Secret-named object keys redact their value directly; entropy exemption applies strictly to typed non-prose
 * structural fields (`sha`, `repository`, short enum IDs, exact GitHub permalinks on `url`); all free-text
 * fields (`question`, `recommendation`, `default_action`, `text`, `message`, etc.) take full redaction.
 */
function redactNotifyData(
  data: Record<string, unknown>,
  knownSecrets: readonly string[],
  redactText: (raw: string) => string = raw => redactNotifyText(raw, knownSecrets),
): Record<string, unknown> {
  const walk = (value: JsonValue, path: readonly string[]): JsonValue => {
    if (typeof value === 'string') {
      const key = path[path.length - 1];
      if (key !== undefined && isSecretFieldName(key)) {
        const trimmed = value.trim();
        if (trimmed === '' || ABSENT_ASSIGNMENT_VALUE.test(trimmed)) return value;
        return '[REDACTED]';
      }
      if (isRelayIdentityLeaf(path, value)) {
        const withoutKnown = redactSecretValue(value, knownSecrets, { entropyExempt: true });
        const assignmentAndUrlScrubbed = redactSecretAssignments(
          withoutKnown.replace(BARE_USERINFO_URL_PATTERN, '[CREDENTIAL URL REDACTED]'),
          { caseInsensitiveKeys: true, allowQuotedKeys: true, notificationProse: true },
        );
        return containsSecret(assignmentAndUrlScrubbed)
          ? scrubResidualSecrets(assignmentAndUrlScrubbed)
          : assignmentAndUrlScrubbed;
      }
      if (isTypedNotifyEntropyExemptLeaf(key, value)) {
        return scrubResidualSecrets(redactSecretValue(value, knownSecrets, { entropyExempt: true }));
      }
      return redactText(value);
    }
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...path, String(index)]));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, JsonValue> = {};
      for (const [entryKey, entryValue] of Object.entries(value)) out[entryKey] = walk(entryValue, [...path, entryKey]);
      return out;
    }
    return value;
  };
  return walk(toJsonValue(data), []) as Record<string, unknown>;
}

/** Deterministic non-secret SHA-256 identity of one configured notify channel destination. */
function targetDestinationSha256(config: NotifyConfig, channel: NotifyChannel): string {
  switch (channel) {
    case 'webhook':
      return sha256Hex(`webhook\0${config.WEBHOOK_URL}`);
    case 'slack':
      return sha256Hex(`slack\0${config.SLACK_WEBHOOK_URL}`);
    case 'discord':
      return sha256Hex(`discord\0${config.DISCORD_WEBHOOK_URL}`);
    case 'telegram':
      return sha256Hex(`telegram\0${config.TELEGRAM_BOT_TOKEN}\0${config.TELEGRAM_CHAT_ID}`);
  }
}

/** Deterministic SHA-256 fingerprint of the rendered chunk sequence for one notify channel target. */
function targetChunksSha256(target: Target, safeText: string): string {
  if (target.channel === 'webhook') return sha256Hex(safeText);
  return sha256Hex(JSON.stringify(target.bodies));
}

async function sendTargetBodies(
  send: typeof fetch,
  target: Target,
  startChunk = 0,
): Promise<{
  readonly ok: boolean;
  readonly status: number | null;
  readonly appFailed: boolean;
  readonly threw: boolean;
  readonly sentChunks: number;
}> {
  const begin = Number.isSafeInteger(startChunk) && startChunk > 0 && startChunk < target.bodies.length
    ? startChunk
    : 0;
  let status: number | null = null;
  let confirmed = begin;
  for (let index = begin; index < target.bodies.length; index += 1) {
    const body = target.bodies[index];
    let response: Response;
    try {
      response = await send(target.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...target.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
    } catch {
      return { ok: false, status, appFailed: false, threw: true, sentChunks: confirmed };
    }
    status = response.status;
    if (!response.ok) return { ok: false, status, appFailed: false, threw: false, sentChunks: confirmed };
    // Telegram can refuse a message inside an HTTP 200.
    if (target.channel === 'telegram') {
      let payload: unknown;
      try { payload = await response.json(); } catch { return { ok: false, status, appFailed: true, threw: false, sentChunks: confirmed }; }
      if (typeof payload !== 'object' || payload === null || (payload as { ok?: unknown }).ok !== true) {
        return { ok: false, status, appFailed: true, threw: false, sentChunks: confirmed };
      }
    }
    confirmed = index + 1;
  }
  return { ok: true, status, appFailed: false, threw: false, sentChunks: confirmed };
}

function postEventAllowsHumanChannels(event: { readonly kind: string; readonly data: Record<string, unknown> }): boolean {
  if (event.kind === 'agent.blocked') {
    return shouldNotifyHumanChannel({
      kind: 'agent.blocked',
      blocked_kind: typeof event.data.blocked_kind === 'string' ? event.data.blocked_kind : null,
      owner_park_category: isAutopilotParkCategory(event.data.owner_park_category) ? event.data.owner_park_category : null,
      touches_i1_or_i2: event.data.touches_i1_or_i2 === true,
    });
  }
  if (event.kind === OWNER_DIGEST_EVENT_KIND) {
    return shouldNotifyHumanChannel({
      kind: OWNER_DIGEST_EVENT_KIND,
      item_count: typeof event.data.item_count === 'number' ? event.data.item_count : 0,
    });
  }
  if (event.kind === MERGE_OUTCOME_UNKNOWN_EVENT_KIND) {
    return shouldNotifyHumanChannel({ kind: MERGE_OUTCOME_UNKNOWN_EVENT_KIND });
  }
  if (event.kind === ATTENTION_FINDING_EVENT_KIND) {
    const priority = event.data.priority;
    if (priority !== 'P0' && priority !== 'P1' && priority !== 'P2' && priority !== 'P3') return false;
    return shouldNotifyHumanChannel({
      kind: ATTENTION_FINDING_EVENT_KIND,
      priority,
      is_new: event.data.is_new === true,
      touches_i1_or_i2: event.data.touches_i1_or_i2 === true,
    });
  }
  if (event.kind === 'seat.reset_failed') return true;
  return false;
}

/**
 * Send one bot event outside the relay (#1972, #3819) with canonical secret redaction across `data` and
 * `text`, per-channel delivery outcomes, optional `skip_channels` and `skip_chunks` for partial-failure
 * retries, Telegram HTTP 200 `{ ok: true }` validation, and chunked Discord/Telegram delivery.
 */
export async function postNotifyEventDetailed(
  env: NodeJS.ProcessEnv,
  event: NotifyEventInputV1,
  send: typeof fetch = fetch,
): Promise<NotifyEventDeliveryResultV1> {
  let config: NotifyConfig | null;
  try { config = readNotifyConfig(env); } catch {
    return Object.freeze({ status: 'failed', succeeded_channels: Object.freeze([]), failed_channels: Object.freeze([]) });
  }
  if (config === null) {
    return Object.freeze({ status: 'not_configured', succeeded_channels: Object.freeze([]), failed_channels: Object.freeze([]) });
  }
  const knownSecrets = notifyKnownSecrets(env, config);
  const redactedTextCache = new Map<string, string>();
  const redactTextCached = (raw: string): string => {
    const cached = redactedTextCache.get(raw);
    if (cached !== undefined) return cached;
    const redacted = redactNotifyText(raw, knownSecrets);
    if (redactedTextCache.size < 64) redactedTextCache.set(raw, redacted);
    return redacted;
  };
  const safeData = redactNotifyData(event.data, knownSecrets, redactTextCached);
  const safeText = redactTextCached(event.text);
  let envelope: unknown;
  try {
    envelope = botEvent({ source: 'herdr', repository: event.repository, kind: event.kind, ts: new Date().toISOString(), data: safeData });
  } catch {
    return Object.freeze({ status: 'failed', succeeded_channels: Object.freeze([]), failed_channels: Object.freeze([]) });
  }
  const includeHumanChannels = postEventAllowsHumanChannels({ kind: event.kind, data: safeData });
  const skip = new Set<NotifyChannel>(event.skip_channels ?? []);
  const selected = targets(config, 'blocked', envelope, safeText, includeHumanChannels)
    .map(target => ({
      target,
      targetSha: targetDestinationSha256(config, target.channel),
      chunksSha: targetChunksSha256(target, safeText),
    }))
    .filter(({ target, targetSha }) => {
      if (!skip.has(target.channel)) return true;
      const recordedTarget = event.skip_channel_targets?.[target.channel];
      return recordedTarget !== undefined && recordedTarget !== targetSha;
    });
  const outcomes = await Promise.all(selected.map(async ({ target, targetSha, chunksSha }) => {
    const recordedTarget = event.skip_channel_targets?.[target.channel];
    const recordedChunksSha = event.skip_chunks_sha256?.[target.channel];
    const targetMismatch = recordedTarget !== undefined && recordedTarget !== targetSha;
    const chunksMismatch = recordedChunksSha !== undefined && recordedChunksSha !== chunksSha;
    const startChunk = targetMismatch || chunksMismatch ? 0 : (event.skip_chunks?.[target.channel] ?? 0);
    const outcome = await sendTargetBodies(send, target, startChunk);
    return { channel: target.channel, ok: outcome.ok, sentChunks: outcome.sentChunks, targetSha, chunksSha };
  }));
  const succeeded = outcomes.filter(entry => entry.ok).map(entry => entry.channel);
  const failed = outcomes.filter(entry => !entry.ok).map(entry => entry.channel);
  const partialChunks: Partial<Record<NotifyChannel, number>> = {};
  const channelTargets: Partial<Record<NotifyChannel, string>> = {};
  const channelChunksSha: Partial<Record<NotifyChannel, string>> = {};
  for (const entry of outcomes) {
    channelTargets[entry.channel] = entry.targetSha;
    if (!entry.ok) {
      channelChunksSha[entry.channel] = entry.chunksSha;
      if (entry.sentChunks > 0) partialChunks[entry.channel] = entry.sentChunks;
    }
  }
  return Object.freeze({
    status: failed.length === 0 ? 'sent' : 'failed',
    succeeded_channels: Object.freeze(succeeded),
    failed_channels: Object.freeze(failed),
    ...(Object.keys(partialChunks).length > 0 ? { channel_chunks_sent: Object.freeze(partialChunks) } : {}),
    ...(Object.keys(channelTargets).length > 0 ? { channel_targets: Object.freeze(channelTargets) } : {}),
    ...(Object.keys(channelChunksSha).length > 0 ? { channel_chunks_sha256: Object.freeze(channelChunksSha) } : {}),
  });
}

/**
 * One bot event outside the relay (#1972), on every selected channel. Bot `webhook` always receives it;
 * human channels (`Slack`, `Discord`, `Telegram`) follow `shouldNotifyHumanChannel` for gated kinds.
 * Each post has the 5 s timeout, and a failure is a result, never a throw.
 */
export async function postNotifyEvent(
  env: NodeJS.ProcessEnv,
  event: NotifyEventInputV1,
  send: typeof fetch = fetch,
): Promise<'sent' | 'failed' | 'not_configured'> {
  return (await postNotifyEventDetailed(env, event, send)).status;
}

export interface NotifyRelayDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly send?: typeof fetch;
  readonly now?: () => number;
  readonly host?: string;
  /** Optional board-derived park/I1-I2 classifier for `agent.blocked` turns; injected by CLI host (`herdr-actions.ts`). */
  readonly classifyBlocked?: (input: BlockedTurnClassifyInputV1) => Promise<BlockedBoardContextV1 | null> | BlockedBoardContextV1 | null;
  /** One line per attempt, for the relay terminal's screen. Never carries a config value. */
  readonly log?: (line: string) => void;
}

/**
 * The relay state machine over hc stream items. `handle` queues the item; `settled` resolves
 * when every queued item has been processed, so delivery-record writes never interleave.
 */
export function createNotifyRelay(deps: NotifyRelayDeps): { readonly handle: (item: HcStreamItem) => void; readonly settled: () => Promise<void> } {
  const send = deps.send ?? fetch;
  const now = deps.now ?? Date.now;
  const host = deps.host ?? hostname();
  const log = deps.log ?? ((line: string) => process.stderr.write(`[notify-relay] ${line}\n`));
  const terminals = new Map<string, TerminalFacts>();
  // Per terminal: the `<turn>:<state>:<channel>` keys that succeeded. A turn is sent at most once per
  // channel; a new hc turn is a new notice at once.
  const sent = new Map<string, Set<string>>();
  let queue = Promise.resolve();

  const remember = (address: string, raw: { readonly name?: unknown; readonly cwd?: unknown; readonly labels?: unknown; readonly status?: unknown }) => {
    const status = raw.status as { readonly app?: unknown; readonly kind?: unknown } | null | undefined;
    terminals.set(address, {
      name: typeof raw.name === 'string' ? raw.name : null,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      labels: typeof raw.labels === 'object' && raw.labels !== null ? raw.labels as HcLabels : {},
      app: typeof status?.app === 'string' ? status.app : null,
      kind: typeof status?.kind === 'string' ? status.kind : null,
    });
  };

  const deliver = async (address: string, turn: number, state: 'blocked' | 'done') => {
    let config;
    try { config = readNotifyConfig(deps.env); }
    catch (error) {
      log(error instanceof NotifyConfigError ? `The notify config is invalid: ${error.message} Run: ${NOTIFY_INSTALL_COMMAND}` : 'Cannot read the notify config.');
      return;
    }
    if (config === null) { log(`No notify config. Run: ${NOTIFY_INSTALL_COMMAND}`); return; }
    const facts = terminals.get(address) ?? { name: null, cwd: null, labels: {}, app: null, kind: null };
    const at = now();
    const task = label(facts.labels, RH_LABEL.task, ID_PATTERN);
    const request = label(facts.labels, RH_LABEL.request, ID_PATTERN);
    const repository = label(facts.labels, RH_LABEL.repository, NAME_PATTERN) ?? null;
    let boardContext: BlockedBoardContextV1 | null = null;
    if (state === 'blocked' && deps.classifyBlocked !== undefined) {
      try {
        boardContext = await deps.classifyBlocked({
          terminal: address,
          cwd: facts.cwd,
          repository,
          task,
          labels: facts.labels,
          blocked_kind: facts.kind,
        });
      } catch {
        boardContext = null;
      }
    }
    const knownSecrets = notifyKnownSecrets(deps.env, config);
    const rawData = {
      host, terminal: address, name: facts.name, agent: facts.app, blocked_kind: state === 'blocked' ? facts.kind : null,
      ...(task ? { task } : {}), ...(request ? { request_id: request } : {}),
      ...(boardContext?.owner_park_category != null ? { owner_park_category: boardContext.owner_park_category } : {}),
      ...(boardContext?.touches_i1_or_i2 === true ? { touches_i1_or_i2: true } : {}),
    };
    const data = redactNotifyData(rawData, knownSecrets);
    const envelope = botEvent({ source: 'herdr', repository, kind: `agent.${state}`, ts: new Date(at).toISOString(), data });
    const trace = [repository && `repo ${repository}`, task && `task ${task}`, request && `request ${request}`].filter(Boolean).join(' · ');
    const text = redactNotifyText(
      `hc ${state}: ${facts.app ?? 'agent'} @ ${facts.name ?? address}\nterminal ${address} · ${host}` + (trace ? `\n${trace}` : ''),
      knownSecrets,
    );
    const done = sent.get(address) ?? new Set<string>();
    sent.set(address, done);
    const results: Partial<Record<NotifyChannel, RelayAttemptV1>> = {};
    const includeHumanChannels = state === 'done'
      ? true
      : shouldNotifyHumanChannel({
          kind: 'agent.blocked',
          blocked_kind: facts.kind,
          owner_park_category: boardContext?.owner_park_category ?? null,
          touches_i1_or_i2: boardContext?.touches_i1_or_i2 === true,
        });
    // Channels are independent: one failure or exception never skips or hides another channel.
    await Promise.all(targets(config, state, envelope, text, includeHumanChannels).map(async target => {
      const key = `${turn}:${state}:${target.channel}`;
      if (done.has(key)) return;
      const outcome = await sendTargetBodies(send, target);
      const ok = outcome.ok;
      if (outcome.threw) log(`${CHANNEL_NAMES[target.channel]}: delivery failed.`);
      else log(`${CHANNEL_NAMES[target.channel]}: HTTP ${outcome.status ?? 'unknown'}${outcome.appFailed ? ' app-failed' : ''}`);
      if (ok) done.add(key);
      results[target.channel] = { at: new Date(at).toISOString(), result: ok ? 'succeeded' : 'failed' };
    }));
    const attempts = Object.values(results);
    if (!attempts.length) return;
    let saved;
    try { saved = readRelayDeliveries(deps.env); }
    catch { saved = EMPTY_RELAY_DELIVERIES; log('The delivery record was unreadable. It is replaced.'); }
    const next: RelayDeliveriesV1 = {
      ...saved,
      last: { at: new Date(at).toISOString(), result: attempts.every(item => item.result === 'succeeded') ? 'succeeded' : 'failed' },
      channels: Object.fromEntries(NOTIFY_CHANNELS.map(channel => [channel, results[channel] ?? saved.channels[channel]])) as RelayDeliveriesV1['channels'],
    };
    try { writePrivateFile(notifyDeliveriesPath(deps.env), `${JSON.stringify(next)}\n`); }
    catch { log('Cannot write the delivery record.'); }
  };

  // Events at or below the newest snapshot seq are already in that snapshot.
  let snapshotSeq = -1;
  const step = async (item: HcStreamItem) => {
    // `missed`: hc dropped events for this subscriber, so the held state is stale and is replaced whole.
    if (item.type === 'snapshot' || item.type === 'missed') {
      terminals.clear();
      snapshotSeq = item.seq;
      for (const terminal of item.terminals) remember(terminal.address, terminal);
      for (const address of sent.keys()) if (!terminals.has(address)) sent.delete(address);
      return;
    }
    // `data` is null only for a foreground change, which the relay does not use.
    if (item.seq <= snapshotSeq || item.data === null) return;
    const { terminal: address, event, data } = item;
    if (event === 'created') remember(address, data);
    else if (event === 'removed') { terminals.delete(address); sent.delete(address); }
    // A terminal that gains the notify label later (for example a Herdr.app pane labeled after start)
    // arrives as a `labels` event that carries its whole `record`.
    else if (event === 'labels' && typeof data.record === 'object' && data.record !== null) remember(address, { ...data.record, labels: data.labels });
    else if (event === 'labels' && terminals.has(address)) {
      terminals.set(address, { ...terminals.get(address)!, labels: (data.labels ?? {}) as HcLabels });
    } else if (event === 'status' && terminals.has(address)) {
      const status = data.status as { readonly app?: unknown; readonly kind?: unknown } | null;
      const facts = terminals.get(address)!;
      terminals.set(address, { ...facts, app: typeof status?.app === 'string' ? status.app : facts.app, kind: typeof status?.kind === 'string' ? status.kind : null });
    } else if (event === 'turn' && (data.state === 'blocked' || data.state === 'done')) {
      if (Number.isSafeInteger(data.turn)) await deliver(address, data.turn as number, data.state);
      else log(`A ${data.state} event of terminal ${address} has no turn number. It is not sent.`);
    }
  };

  return {
    handle: item => { queue = queue.then(() => step(item)); },
    settled: () => queue,
  };
}

export interface RunNotifyRelayOptions extends NotifyRelayDeps {
  readonly events?: typeof hcEvents;
  readonly stdout?: Osc7577Stdout;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly pid?: number;
  readonly nowSec?: number;
}

/**
 * Run until the stream ends. A hangup or termination closes the stream and returns. A stream
 * that ends on its own (the core stopped) rejects: the relay does not restart itself, and the
 * notify status then reports `relay_stopped`.
 */
export async function runNotifyRelay(deps: RunNotifyRelayOptions): Promise<void> {
  const childEnv = withoutOsc7577Token(deps.env);
  const relay = createNotifyRelay({ ...deps, env: childEnv });
  const registered = registerOsc7577Resume({
    argv: deps.argv ?? currentProcessOsc7577Argv(),
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env,
    stdout: deps.stdout,
    pid: deps.pid,
    nowSec: deps.nowSec,
  });
  let stopSignal: NodeJS.Signals | null = null;
  const stream: HcEventStream = (deps.events ?? hcEvents)(RH_NOTIFY_LABELS, relay.handle, { env: childEnv });
  const listeners = (['SIGHUP', 'SIGINT', 'SIGTERM'] as const).map(signal => {
    const handler = () => {
      stopSignal = signal;
      stream.close();
    };
    process.once(signal, handler);
    return [signal, handler] as const;
  });
  try { await stream.done; }
  finally {
    for (const [signal, handler] of listeners) process.off(signal, handler);
    await relay.settled();
    // SIGHUP (`hc server stop`) and SIGTERM preserve the hc resume record; only explicit SIGINT clears it.
    if (registered && stopSignal === 'SIGINT') {
      clearOsc7577Resume({
        env: deps.env,
        stdout: deps.stdout,
        pid: deps.pid,
        nowSec: deps.nowSec,
      });
    }
  }
  if (stopSignal === null) throw new Error('The hc event stream ended.');
}
