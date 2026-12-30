// Operator runtime access projections (PRD G29). Every function here takes raw
// local data and keeps only bounded, typed fields: no token, passphrase,
// webhook URL, absolute path, stderr or environment value can pass through. A
// field that does not match its grammar becomes null or drops the row; it is
// never echoed.

import { decodeReaders } from '../evidence/decode-readers';
import { HC_VERSION_TEXT, type HcVersionCheck } from '../terminal/herdr-pin';
import { NOTIFY_CHANNELS } from '../decision/notify-relay-record';
import { NOTIFY_STATUS_KEYS, NOTIFY_UNAVAILABLE_REASONS, type NotifyChannelDeliveriesV1, type NotifyDeliveryState, type NotifyPresence, type NotifyStatusV1, type NotifyUnavailableReason } from './notify-status';

export type BotAccessUnavailable<Reason extends string> = { readonly state: 'unavailable'; readonly reason: Reason };

export type HcTerminalStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';

/** One repo-harness task-session terminal: its hc address, name and status word. No cwd, title, argv or terminal text. */
export interface HcTerminalProjection { readonly address: string; readonly name: string | null; readonly status: HcTerminalStatus }

export type HcSectionReason = 'hc_missing' | 'hc_unreachable';

export interface BotAccessSnapshotV1 {
  readonly protocol: 2;
  readonly kind: 'operator_bot_access';
  readonly observed_at: string;
  /** The core that the server's environment selects. A core below the pin answers, but its terminals are not read. */
  readonly hc: {
    readonly state: 'ok';
    readonly version: { readonly state: 'ok'; readonly value: HcVersionCheck };
    /** Herdr.app has no pin yet. */
    readonly herdr_app: { readonly state: 'not_pinned' };
    readonly terminals: { readonly state: 'ok'; readonly value: readonly HcTerminalProjection[] }
      | BotAccessUnavailable<'hc_version_mismatch' | 'hc_terminals_failed'>;
  } | BotAccessUnavailable<HcSectionReason>;
  readonly notify: {
    readonly state: 'ok';
    readonly status: NotifyStatusV1;
    readonly channels: Readonly<Record<'webhook' | 'slack' | 'discord' | 'telegram', NotifyPresence>>;
    readonly deliveries: NotifyChannelDeliveriesV1;
  } | BotAccessUnavailable<'notify_status_pending' | NotifyUnavailableReason>;
}

const NAME_TEXT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** hc's terminal address on one core (see `herdr-core.ts`). */
const HC_ADDRESS_TEXT = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/;
const HC_STATUSES: readonly HcTerminalStatus[] = ['idle', 'working', 'blocked', 'done', 'error', 'unknown'];

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
const text = (value: unknown, grammar: RegExp): string | null => typeof value === 'string' && grammar.test(value) ? value : null;
const one = <T extends string>(value: unknown, allowed: readonly T[]): T | null => allowed.includes(value as T) ? value as T : null;

/** A task-session terminal from hc. A status word outside hc's five, or no status report, is unknown. */
export function projectHcTerminal(terminal: { readonly address: string; readonly name: string | null; readonly status: { readonly state: string } | null }): HcTerminalProjection {
  return { address: terminal.address, name: text(terminal.name, NAME_TEXT),
    status: one(terminal.status?.state, ['idle', 'working', 'blocked', 'done', 'error'] as const) ?? 'unknown' };
}

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const DELIVERY_STATES: readonly NotifyDeliveryState[] = ['succeeded', 'failed', 'unavailable', 'missing'];

/**
 * The one strict decoder of `BotAccessSnapshotV1`, for the server before it
 * sends the cache and for the browser before it renders. Every object must have
 * exactly its fields, and every string its grammar; anything else throws.
 */
export function decodeBotAccessSnapshot(value: unknown): BotAccessSnapshotV1 {
  const fail = (what: string): never => { throw new Error(`bot access invalid: ${what}`); };
  const obj = (v: unknown, keys: readonly string[], what: string): Json => {
    const record = object(v);
    if (!record || Object.keys(record).sort().join(',') !== [...keys].sort().join(',')) return fail(what);
    return record;
  };
  // `obj` returns `Json` and fails with a bare `what`; `oneOf` has no string
  // check, so both stay local.
  const { array, match, nullable } = decodeReaders(fail);
  const oneOf = <T extends string>(v: unknown, values: readonly T[], what: string): T => (values.includes(v as T) ? v as T : fail(what));
  /** A section is `{state:'ok', ...fields}`, one of `others`, or `{state:'unavailable', reason}` with an allowed reason. */
  const section = (v: unknown, what: string, fields: readonly string[], reasons: readonly string[], others: readonly string[] = []): Json => {
    const state = object(v)?.state;
    if (state === 'unavailable') { oneOf(obj(v, ['state', 'reason'], what).reason, reasons, `${what} reason`); return {}; }
    if (typeof state === 'string' && others.includes(state)) { obj(v, ['state'], what); return {}; }
    return state === 'ok' ? obj(v, ['state', ...fields], what) : fail(`${what} state`);
  };

  const v = obj(value, ['protocol', 'kind', 'observed_at', 'hc', 'notify'], 'snapshot');
  if (v.protocol !== 2 || v.kind !== 'operator_bot_access') fail('protocol');
  match(v.observed_at, ISO_TIME, 'observed_at');

  const hc = section(v.hc, 'hc', ['version', 'herdr_app', 'terminals'], ['hc_missing', 'hc_unreachable']);
  if (hc.version !== undefined) {
    // The floor ships in the package, so the version section has no unavailable reason.
    const check = obj(section(hc.version, 'hc version', ['value'], []).value, ['state', 'expected', 'actual'], 'hc version value');
    const state = oneOf(check.state, ['aligned', 'mismatch'] as const, 'hc version state');
    match(obj(check.expected, ['min_version'], 'hc expected').min_version, HC_VERSION_TEXT, 'hc min_version');
    match(obj(check.actual, ['version'], 'hc actual').version, HC_VERSION_TEXT, 'hc actual version');
    if (obj(hc.herdr_app, ['state'], 'herdr_app').state !== 'not_pinned') fail('herdr_app state');
    const terminals = section(hc.terminals, 'hc terminals', ['value'], ['hc_version_mismatch', 'hc_terminals_failed']);
    // Terminals are read only from a core at or above the pin; each unavailable reason names one version state.
    const expected = { aligned: 'hc_terminals_failed', mismatch: 'hc_version_mismatch' }[state];
    if (terminals.value !== undefined ? state !== 'aligned' : object(hc.terminals)?.reason !== expected) fail('hc terminals state');
    if (terminals.value !== undefined) {
      for (const raw of array(terminals.value, 'hc terminals value')) {
        const terminal = obj(raw, ['address', 'name', 'status'], 'hc terminal');
        match(terminal.address, HC_ADDRESS_TEXT, 'hc terminal address');
        nullable(terminal.name, x => match(x, NAME_TEXT, 'hc terminal name'));
        oneOf(terminal.status, HC_STATUSES, 'hc terminal status');
      }
    }
  }

  const notify = section(v.notify, 'notify', ['status', 'channels', 'deliveries'], ['notify_status_pending', ...NOTIFY_UNAVAILABLE_REASONS]);
  if (notify.status !== undefined) {
    // Checked in place, like every other section: the decoder returns `value`, so a key it does not name must fail here.
    const status = obj(notify.status, ['protocol', 'kind', 'relay', 'config', 'last_delivery', 'observed_at'], 'notify status');
    if (status.protocol !== 2) fail('notify status protocol');
    oneOf(status.kind, ['operator_notify_status'] as const, 'notify status kind');
    oneOf(status.relay, ['live'] as const, 'notify relay');
    for (const presence of Object.values(obj(status.config, NOTIFY_STATUS_KEYS, 'notify config'))) oneOf(presence, ['configured', 'missing'] as const, 'notify config presence');
    const last = obj(status.last_delivery, ['at', 'result'], 'notify last_delivery');
    nullable(last.at, x => match(x, ISO_TIME, 'notify last_delivery at'));
    oneOf(last.result, DELIVERY_STATES, 'notify last_delivery result');
    match(status.observed_at, ISO_TIME, 'notify observed_at');
    const channels = obj(notify.channels, NOTIFY_CHANNELS, 'notify channels');
    for (const presence of Object.values(channels)) oneOf(presence, ['configured', 'missing'] as const, 'notify channel');
    const deliveries = obj(notify.deliveries, NOTIFY_CHANNELS, 'notify deliveries');
    for (const raw of Object.values(deliveries)) {
      const delivery = obj(raw, ['at', 'result'], 'notify delivery');
      nullable(delivery.at, x => match(x, ISO_TIME, 'notify delivery at'));
      oneOf(delivery.result, DELIVERY_STATES, 'notify delivery result');
    }
  }
  return value as BotAccessSnapshotV1;
}
