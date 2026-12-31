import { describe, expect, test } from 'bun:test';
import {
  collectBotAccess,
  startBotAccessCollector,
} from '../../src/effects/operator/bot-access';
import type { NotifyCacheV1 } from '../../src/effects/operator/notify-collector';
import type { NotifyChannelDeliveryStatus } from '../../src/effects/operator/notify-status';
import { decodeBotAccessSnapshot, type BotAccessSnapshotV1 } from '../../src/core/operator/bot-access';
import { HC_MIN_VERSION } from '../../src/core/terminal/herdr-pin';
import { fakeHc } from '../helpers/fake-hc';

const NOW = new Date('2026-10-27T00:00:00.000Z');
const SLACK_URL = 'https://hooks.slack.example/services/T0/B0/webhook-secret-0006';
const LEAKS = [SLACK_URL, 'webhook-secret', 'https://', 'stderr-secret'];

const notifyStatus: NotifyChannelDeliveryStatus = {
  status: {
    protocol: 2, kind: 'operator_notify_status', relay: 'live',
    config: { WEBHOOK_URL: 'configured', WEBHOOK_KEY: 'configured', SLACK_WEBHOOK_URL: 'configured' },
    last_delivery: { at: '2026-10-26T00:00:00.000Z', result: 'succeeded' }, observed_at: NOW.toISOString(),
  },
  channels: { webhook: 'configured', slack: 'configured', discord: 'missing', telegram: 'missing' },
  deliveries: {
    webhook: { at: '2026-10-26T00:00:00.000Z', result: 'succeeded' }, slack: { at: '2026-10-25T00:00:00.000Z', result: 'failed' },
    discord: { at: null, result: 'missing' }, telegram: { at: null, result: 'missing' },
  },
};
const notifyOk = (): NotifyCacheV1 => ({ state: 'ok', value: notifyStatus });

/** The collector reads hc through a fake on PATH, so no test reaches a real core. */
function fixture() {
  const hc = fakeHc('rh-bot-access', 'demo-repo');
  const env: NodeJS.ProcessEnv = { ...process.env, ...hc.env };
  return { root: hc.root, env, hc, cleanup: hc.cleanup };
}

function hcOk(snapshot: BotAccessSnapshotV1): Extract<BotAccessSnapshotV1['hc'], { state: 'ok' }> {
  if (snapshot.hc.state !== 'ok') throw new Error(`hc section ${snapshot.hc.reason}`);
  return snapshot.hc;
}

function expectNoLeak(snapshot: unknown, root: string) {
  const text = JSON.stringify(snapshot);
  for (const secret of LEAKS) expect(text).not.toContain(secret);
  expect(text).not.toContain(root);
  expect(text).not.toMatch(/"\/(?:Users|home|private|var|tmp)\//u);
}

describe('Bot access collector', () => {
  test('projects hc and notify without secrets, absolute paths or terminal text', async () => {
    const f = fixture();
    try {
      f.hc.setSnapshot(4, [
        { address: 't1b', name: 'task-7a3e9c1d5b2f4e6a8c90', status: { state: 'blocked', kind: 'permission', msg: 'cHJpdmF0ZQ==', title: 'private title' } },
        { address: 't12', name: 'task-1f0c2a9e4b7d3c5a8e61', status: { state: 'working', app: 'claude' } },
        { address: 't7', name: '/private/name', status: null },
      ]);
      const notifyCalls: unknown[] = [];
      const snapshot = await collectBotAccess({ env: f.env, now: () => NOW,
        read_notify: () => { notifyCalls.push('read'); return notifyOk(); } });

      expect(snapshot.hc).toEqual({
        state: 'ok',
        version: { state: 'ok', value: { state: 'aligned', expected: { min_version: HC_MIN_VERSION }, actual: { version: HC_MIN_VERSION } } },
        herdr_app: { state: 'not_pinned' },
        terminals: { state: 'ok', value: [
          { address: 't12', name: 'task-1f0c2a9e4b7d3c5a8e61', status: 'working' },
          { address: 't1b', name: 'task-7a3e9c1d5b2f4e6a8c90', status: 'blocked' },
          { address: 't7', name: null, status: 'unknown' },
        ] },
      });
      expect(snapshot.notify).toEqual({ state: 'ok', ...notifyStatus });
      // One cache read per cycle; the notify probes belong to the notify collector.
      expect(notifyCalls).toEqual(['read']);
      expectNoLeak(snapshot, f.root);
      expect(JSON.stringify(snapshot)).not.toMatch(/private|fixture-repo|screen|argv|cHJpdmF0ZQ/);
      expect(decodeBotAccessSnapshot(snapshot)).toEqual(snapshot);

      // The task-session label filters the snapshot, so no unlabeled terminal is read.
      expect(f.hc.argv()).toEqual(['server status --json', 'events --json --label repo-harness.role=task-session']);
    } finally { f.cleanup(); }
  });

  test('a core below the package pin shows both versions and reads no terminal; a missing hc and a stopped core are named', async () => {
    const f = fixture();
    const collect = () => collectBotAccess({ env: f.env, now: () => NOW, read_notify: notifyOk });
    try {
      f.hc.setVersion('0.1.15');
      const mismatch = await collect();
      expect(mismatch.hc).toEqual({
        state: 'ok', version: { state: 'ok', value: { state: 'mismatch', expected: { min_version: HC_MIN_VERSION }, actual: { version: '0.1.15' } } },
        herdr_app: { state: 'not_pinned' }, terminals: { state: 'unavailable', reason: 'hc_version_mismatch' },
      });
      expect(f.hc.argv().some(line => line.startsWith('events'))).toBe(false);
      expect(f.hc.argv()).toEqual(['server status --json']);
      expect(decodeBotAccessSnapshot(mismatch)).toEqual(mismatch);

      f.hc.setVersion(null);
      expect((await collect()).hc).toEqual({ state: 'unavailable', reason: 'hc_unreachable' });
      f.hc.setVersion(HC_MIN_VERSION);
      const missing = await collectBotAccess({ env: { ...f.env, PATH: '/bin:/usr/bin' }, now: () => NOW, read_notify: notifyOk });
      // Only a fake hc is ever on PATH here; the system directories hold none.
      expect(missing.hc).toEqual({ state: 'unavailable', reason: 'hc_missing' });
      f.hc.failEvents(true);
      expect(hcOk(await collect()).terminals).toEqual({ state: 'unavailable', reason: 'hc_terminals_failed' });
    } finally { f.cleanup(); }
  });

  test('the first cycle waits for the notify collector\'s first cycle, so it never caches notify as pending', async () => {
    const f = fixture();
    try {
      let notify: NotifyCacheV1 = { state: 'pending' };
      let notifyReads = 0;
      let release!: () => void;
      const notifyFirstCycle = new Promise<void>(resolve => { release = resolve; });
      const handle = startBotAccessCollector({ env: f.env, now: () => NOW, interval_ms: 60_000, first_cycle_after: notifyFirstCycle,
        read_notify: () => { notifyReads++; return notify; } });
      await Bun.sleep(20);
      expect(notifyReads).toBe(0);
      expect(f.hc.argv()).toEqual([]);
      expect(handle.read()).toEqual({ state: 'pending' });
      notify = notifyOk();
      release();
      await handle.settled();
      expect(notifyReads).toBe(1);
      const cache = handle.read();
      expect(cache.state === 'ok' && cache.snapshot.notify.state).toBe('ok');
      await handle.close();

      // A notify first cycle that fails gives its reason, not pending, to the first snapshot.
      let failedRelease!: () => void;
      const failedFirstCycle = new Promise<void>(resolve => { failedRelease = resolve; });
      let failedNotify: NotifyCacheV1 = { state: 'pending' };
      const failing = startBotAccessCollector({ env: f.env, now: () => NOW, interval_ms: 60_000, first_cycle_after: failedFirstCycle,
        read_notify: () => failedNotify });
      failedNotify = { state: 'unavailable', reason: 'hc_unavailable' };
      failedRelease();
      await failing.settled();
      const failed = failing.read();
      expect(failed.state === 'ok' && failed.snapshot.notify).toEqual({ state: 'unavailable', reason: 'hc_unavailable' });
      await failing.close();
    } finally { f.cleanup(); }
  });

  test('the collector serves its cache and starts no work on read', async () => {
    const f = fixture();
    try {
      let notifyReads = 0;
      const handle = startBotAccessCollector({ env: f.env, now: () => NOW, interval_ms: 60_000,
        read_notify: () => { notifyReads++; return notifyOk(); } });
      expect(handle.read()).toEqual({ state: 'pending' });
      await handle.settled();
      const first = handle.read();
      expect(first.state === 'ok' && first.snapshot.kind).toBe('operator_bot_access');
      expect(handle.read()).toEqual(first);
      expect(handle.read()).toEqual(first);
      // One cycle reads notify once and queries hc once; handle.read() never starts a cycle.
      expect(notifyReads).toBe(1);
      expect(f.hc.argv()).toEqual(['server status --json', 'events --json --label repo-harness.role=task-session']);
      await handle.close();
    } finally { f.cleanup(); }
  });

  test('the decoder accepts every unavailable section and rejects an extra field, an absolute path or a bad state', async () => {
    const f = fixture();
    try {
      const unavailable = await collectBotAccess({ env: f.env, now: () => NOW,
        read_notify: () => ({ state: 'unavailable', reason: 'notify_config_unavailable' }) });
      expect(decodeBotAccessSnapshot(unavailable)).toEqual(unavailable);
      const pending = await collectBotAccess({ env: f.env, now: () => NOW,
        read_notify: () => ({ state: 'pending' }) });
      expect(pending.notify).toEqual({ state: 'unavailable', reason: 'notify_status_pending' });
      expect(decodeBotAccessSnapshot(pending)).toEqual(pending);
      const ok = await collectBotAccess({ env: f.env, now: () => NOW, read_notify: notifyOk });
      expect(ok.notify.state).toBe('ok');
      expect(decodeBotAccessSnapshot(ok)).toEqual(ok);
      const mutations: ((value: BotAccessSnapshotV1) => unknown)[] = [
        value => ({ ...value, extra: true }),
        value => ({ ...value, observed_at: 'yesterday' }),
        // hc rows carry only an address, a name and a status word.
        value => ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, terminals: { state: 'ok', value: [{ address: 't12', name: null, status: 'idle', cwd: '/private/x' }] } } : null }),
        value => ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, terminals: { state: 'ok', value: [{ address: 'pane-1', name: null, status: 'idle' }] } } : null }),
        value => ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, version: { state: 'ok', value: { state: 'aligned', expected: { min_version: '0.1.17' }, actual: { version: '/usr/bin/hc' } } } } : null }),
        value => ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, herdr_app: { state: 'aligned' } } : null }),
        // Each terminals reason names one version state: aligned → failed, mismatch → mismatch. The version has no unavailable reason.
        ...(['hc_version_mismatch', 'hc_pin_unavailable'] as const).map(reason => (value: BotAccessSnapshotV1) =>
          ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, terminals: { state: 'unavailable', reason } } : null })),
        ...(['hc_terminals_failed', 'hc_pin_unavailable'] as const).map(reason => (value: BotAccessSnapshotV1) =>
          ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, version: { state: 'ok', value: { state: 'mismatch', expected: { min_version: '0.1.17' }, actual: { version: '0.1.15' } } },
            terminals: { state: 'unavailable', reason } } : null })),
        ...(['hc_terminals_failed', 'hc_version_mismatch', 'hc_pin_unavailable'] as const).map(reason => (value: BotAccessSnapshotV1) =>
          ({ ...value, hc: value.hc.state === 'ok' ? { ...value.hc, version: { state: 'unavailable', reason: 'hc_pin_unavailable' }, terminals: { state: 'unavailable', reason } } : null })),
        value => ({ ...value, protocol: 1 }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, deliveries: { ...value.notify.deliveries, slack: { at: null, result: 'sent' } } } : null }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, channels: { ...value.notify.channels, email: 'configured' } } : null }),
        // The notify status is checked in place: an extra key at any level or a path-shaped time never reaches the response.
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, status: { ...value.notify.status, webhook_url: 'https://hooks.example/secret' } } : null }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, status: { ...value.notify.status, config: { ...value.notify.status.config, EXTRA_URL: 'configured' } } } : null }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, status: { ...value.notify.status, last_delivery: { ...value.notify.status.last_delivery, stderr: 'boom' } } } : null }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, status: { ...value.notify.status, observed_at: '/Users/someone/.config' } } : null }),
        value => ({ ...value, notify: value.notify.state === 'ok' ? { ...value.notify, status: { ...value.notify.status, last_delivery: { at: '/var/log/notify', result: 'failed' } } } : null }),
      ];
      for (const mutate of mutations) expect(() => decodeBotAccessSnapshot(mutate(ok))).toThrow('bot access invalid');
    } finally { f.cleanup(); }
  });
});
