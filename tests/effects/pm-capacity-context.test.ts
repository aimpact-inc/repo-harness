import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCapacitySnapshot, decodeCapacityConfig, encodeCapacitySnapshotBody, CAPACITY_STALE_MS } from '../../src/core/board/seats-dispatch/capacity';
import { QUOTA_PROTOCOL, decodeQuotaReport } from '../../src/core/board/seats-dispatch/quota';
import { DEFAULT_SEATS_CONFIG } from '../../src/core/board/seats-settings';
import { readCapacitySnapshot } from '../../src/effects/board/seats-dispatch/capacity';
import { quotaProviderKey, writeQuotaCache } from '../../src/effects/board/seats-dispatch/quota-cache';
import { projectPmCapacityContext, formatPmCapacityContext } from '../../src/core/operator/pm-capacity-context';
import { readPmCachedQuota } from '../../src/effects/operator/pm-capacity-context';

const now = Date.parse('2027-01-01T00:00:00.000Z');
const at = new Date(now).toISOString();
const hour = new Date(now + 3_600_000).toISOString();
const month = new Date(now + 86_400_000 * 20).toISOString();
const w = (duration: number, state: string, used: number | null, reset: string | null) => ({ window: 'PRIVATE-SENTINEL', window_minutes: duration, state, used_percent: used, resets_at: reset, elapsed_percent: null, pace: null, reason: 'PRIVATE-SENTINEL' });
const accountRows = decodeQuotaReport({ protocol: QUOTA_PROTOCOL, read_at: at, accounts: [
  { account: 'chatgpt', source: 'codex_app_server', state: 'normal', reason: 'PRIVATE-SENTINEL', observed_at: at, windows: [w(300, 'absent', null, null), w(10080, 'normal', 25, hour)], codex: { plan_type: 'PRIVATE-SENTINEL', credits: { has_credits: true, unlimited: false, balance: '500' }, rate_limit_reached_type: null, field_errors: [] } },
  { account: 'google_ai_ultra', source: 'operator_mark', state: 'exhausted', reason: null, observed_at: new Date(now - 86_400_000).toISOString(), windows: [w(44640, 'exhausted', 100, month)] },
] }).accounts;

test('actual capacity source only projects aggregate, not foreign workers; fresh/stale and distinct cache windows', async () => {
  const config=decodeCapacityConfig({ machine_alias:'local',allowed_machine_aliases:['remote','not-observed'],allowed_spaces:['foreign-project'],machine_tags:{local:['dev'],remote:['ci','test'], 'not-observed':['worker']} });
  const snapshot = buildCapacitySnapshot({
    observed_at: at, quota: { protocol: QUOTA_PROTOCOL, read_at: at, accounts: [] }, probes: [], seats: DEFAULT_SEATS_CONFIG,
    config,
    worker_slot_limit:8, // A previously published v1 numeric estimate has no cap provenance.
    herdr: { local_inventory_complete: true, machines: [{ name: 'remote', online: true }, { name: 'unapproved', online: true }],
      workers: [{ machine: 'remote', space_id: 'foreign-project', space_name: 'foreign-project', issue: '999999', status: 'working', status_ms: now }] },
  });
  const calls: string[][] = [];
  const read = await readCapacitySnapshot({ repository: 'fixture/private', issue: 4242, now: () => now, gh_runner: args => {
    calls.push([...args]); return { status: 0, stdout: JSON.stringify({ number: 4242, state: 'open', body: encodeCapacitySnapshotBody(snapshot) }), stderr: '' };
  } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).not.toContain('PATCH');
  expect(snapshot.machines[0]?.free_slots).toBe(8);
  const p = projectPmCapacityContext(read, accountRows, now, config);
  expect(p.resources.status).toBe('fresh');
  expect(p.resources.machines.find(x=>x.alias==='local')?.free_slots).toBeNull();
  expect(p.declared_machine_tags).toEqual([{alias:'local',tags:['dev']},{alias:'not-observed',tags:['worker']},{alias:'remote',tags:['ci','test']}]);
  expect(p.resources.machines.some(x=>x.alias==='not-observed')).toBe(false);
  expect(projectPmCapacityContext(read,accountRows,now).declared_machine_tags).toBeNull();
  expect(p.resources.machines.find(x => x.alias === 'remote')).toEqual({ alias: 'remote', online: true, runtimes: null, free_slots: null });
  const out = formatPmCapacityContext(p);
  for (const secret of ['foreign-project', '999999', 'fixture/private', 'PRIVATE-SENTINEL', 'unapproved']) expect(out).not.toContain(secret);
  expect(p.local_quota[0]?.state).toBe('normal');
  expect(p.local_quota[0]?.windows[0]?.state).toBe('absent');
  expect(p.local_quota[1]?.windows[0]?.window_minutes).toBe(44640);
  expect(p.local_quota[1]?.state).toBe('exhausted');
  const stale = projectPmCapacityContext(read, accountRows, now + CAPACITY_STALE_MS + 1);
  expect(stale.resources).toEqual({ status: 'unknown', observed_at: null, machines: [] });
  expect(stale.local_quota[0]?.state).toBe('unknown');
  expect(stale.local_quota[0]?.windows[1]?.used_percent).toBeNull();
  expect(projectPmCapacityContext(read, accountRows, now - 1).resources.status).toBe('unknown');
  expect(projectPmCapacityContext(read, accountRows, Date.parse(month) + 1).local_quota[1]?.state).toBe('unknown');
  expect(projectPmCapacityContext(read, [accountRows[0]!, accountRows[0]!], now).local_quota).toEqual([]);
});

test('real isolated quota cache accepts only same profile and pre-reset TTL', () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-pm-quota-'));
  try {
    const env = { HOME: home, CODEX_HOME: join(home, 'codex-one') };
    const row = accountRows[0]!;
    const report = decodeQuotaReport({ protocol: QUOTA_PROTOCOL, read_at: at, accounts: [row], cache: { chatgpt: { fetched_at: at, provider_key: quotaProviderKey('chatgpt', env) } } });
    writeQuotaCache(report, env, now);
    expect(readPmCachedQuota(env, now)).toEqual([row]);
    expect(readPmCachedQuota({ ...env, CODEX_HOME: join(home, 'other') }, now)).toEqual([]);
    expect(readPmCachedQuota(env, now + 15 * 60_000)).toEqual([]);
    expect(readPmCachedQuota(env, now - 1)).toEqual([]);
    expect(readPmCachedQuota(env, now, () => ({ ...report, accounts: [row, row] }))).toEqual([]);
    expect(readPmCachedQuota(env, now, () => null)).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
