import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildCapacitySnapshot,
  CAPACITY_PROTOCOL,
  CAPACITY_PUBLISH_INTERVAL_MS,
  CAPACITY_STALE_MS,
  CapacityError,
  decodeCapacityConfig,
  decodeCapacitySnapshot,
  decodeCapacitySnapshotBody,
  encodeCapacitySnapshotBody,
  type CapacityHerdrObservationInput,
  type CapacitySnapshotV1,
} from '../src/core/board/seats-dispatch/capacity';
import { CLAUDE_QUOTA_CAPTURE_PATH, QUOTA_PROTOCOL, type QuotaReport } from '../src/core/board/seats-dispatch/quota';
import { SEAT_MAILBOX_KEY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import type { SeatPoolProbe } from '../src/core/board/seats-dispatch/seat-pool';
import { DEFAULT_SEATS_CONFIG, type SeatsConfigV1 } from '../src/core/board/seats-settings';
import { workerSeats } from './helpers/seat-config-fixture';
import * as mailboxClient from '../src/effects/board/mailbox-client';
import { mailboxServicePaths } from '../src/effects/board/mailbox-paths';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';
import {
  assertPrivateCapacityRepository,
  collectLocalCapacitySnapshot,
  createScheduledCapacitySnapshotRunner,
  publishCapacitySnapshot,
  readCapacitySnapshot,
  type CapacityGhRunner,
} from '../src/effects/board/seats-dispatch/capacity';
import { createSupervisorClock } from '../src/effects/board/supervisor-clock';
import { boardHostPorts } from '../src/effects/terminal/herdr-board-ports';
import { buildCapacityCommand } from '../src/cli/commands/capacity';
import { buildProgram } from '../src/cli/index';
import { assertCommandRunsInEnvironment, RemoteOnlyCommandError } from '../src/cli/installer/command-environment';
import { tmpWorkspace } from './helpers/repo-fixture';

const workspaces: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  while (workspaces.length > 0) {
    rmSync(workspaces.pop()!, { recursive: true, force: true });
  }
});

function scratchHome(config?: Record<string, unknown>): { readonly root: string; readonly home: string; readonly env: NodeJS.ProcessEnv } {
  const root = tmpWorkspace('board-capacity');
  workspaces.push(root);
  const home = join(root, 'home');
  mkdirSync(join(home, '.repo-harness'), { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(home, '.repo-harness', 'config.json'), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  }
  return { root, home, env: { HOME: home, USERPROFILE: home, PATH: '/bin:/usr/bin' } };
}

function sampleQuotaReport(observedAt: string, weeklyUsed = 24, pace = -12.5): QuotaReport {
  const reset = new Date(Date.parse(observedAt) + 48 * 3_600_000).toISOString();
  const fiveHourReset = new Date(Date.parse(observedAt) + 2 * 3_600_000).toISOString();
  return {
    protocol: QUOTA_PROTOCOL,
    read_at: observedAt,
    accounts: [
      {
        account: 'claude',
        source: 'claude_capture_file',
        observed_at: observedAt,
        state: 'normal',
        reason: null,
        windows: [
          { window: 'five_hour', window_minutes: 300, used_percent: 15, resets_at: fiveHourReset, elapsed_percent: 60, pace: -45, state: 'normal', reason: null },
          { window: 'seven_day', window_minutes: 10_080, used_percent: weeklyUsed, resets_at: reset, elapsed_percent: 36.5, pace, state: 'normal', reason: null },
        ],
      },
      {
        account: 'chatgpt',
        source: 'codex_app_server',
        observed_at: observedAt,
        state: 'surplus',
        reason: null,
        windows: [
          { window: 'primary', window_minutes: 300, used_percent: 5, resets_at: fiveHourReset, elapsed_percent: 60, pace: -55, state: 'normal', reason: null },
          { window: 'secondary', window_minutes: 10_080, used_percent: 10, resets_at: reset, elapsed_percent: 70, pace: -60, state: 'surplus', reason: null },
        ],
        codex: { plan_type: 'pro', credits: { has_credits: true, unlimited: false, balance: '500.00' }, rate_limit_reached_type: null, field_errors: [] },
      },
    ],
  };
}

function sampleProbes(): readonly SeatPoolProbe[] {
  return [
    { id: 'claude', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'opus', disabled: false }] },
    { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] },
    { id: 'agy', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gemini-4-neon-high', disabled: false }] },
    { id: 'pi', installation: 'available', sign_in: 'not_checked', models: 'not_checked', listed: [], piProviders: { 'google-ai-ultra': 'available', magpie: 'available', zai: 'available' } },
  ];
}

function fakePrivateGitHub(initialBody: string | null = '', visibility: { private: boolean; visibility?: string; full_name?: string } = { private: true, visibility: 'private' }) {
  const calls: { readonly method: string; readonly endpoint: string; readonly stdin?: string }[] = [];
  let issueBody = initialBody;
  let repoVisibility = { ...visibility };

  const runner: CapacityGhRunner = (args, stdin) => {
    const methodIndex = args.indexOf('--method');
    const method = methodIndex >= 0 ? (args[methodIndex + 1] ?? 'GET') : 'GET';
    const endpoint = args.find(arg => arg.startsWith('repos/')) ?? '';
    calls.push({ method, endpoint, ...(stdin === undefined ? {} : { stdin }) });

    if (method === 'GET' && /^repos\/[^/]+\/[^/]+$/u.test(endpoint)) {
      const repoName = endpoint.slice('repos/'.length);
      return {
        status: 0,
        stdout: JSON.stringify({
          full_name: repoVisibility.full_name ?? repoName,
          private: repoVisibility.private,
          ...(repoVisibility.visibility === undefined ? {} : { visibility: repoVisibility.visibility }),
        }),
        stderr: '',
      };
    }
    if (method === 'GET' && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/u.test(endpoint)) {
      return { status: 0, stdout: JSON.stringify({ number: 1, state: 'open', body: issueBody }), stderr: '' };
    }
    if (method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/u.test(endpoint)) {
      const parsed = JSON.parse(stdin ?? '{}') as { body?: string };
      issueBody = parsed.body ?? '';
      return { status: 0, stdout: JSON.stringify({ number: 1, state: 'open', body: issueBody }), stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
  };

  return {
    runner,
    calls,
    getBody: () => issueBody,
    setVisibility: (next: { private: boolean; visibility?: string; full_name?: string }) => {
      repoVisibility = { ...next };
    },
  };
}

describe('capacity snapshot (#3976)', () => {
  test('strict field allowlist blocks emails, account names, tokens, paths, IPs, hostnames, tunnel addresses, and terminal text', () => {
    const observedAt = '2026-12-05T10:00:00.000Z';
    const canaries = [
      'alice@example.com',
      'Alice Smith',
      'sk-ant-api03-secret123',
      'ghp_secretToken1234567890',
      '/Users/alice/.claude/settings.json',
      '192.168.1.42',
      '2001:db8::1',
      'mac-studio.local',
      'studio.tailnet.ts.net',
      'SECRET TERMINAL TEXT',
      'magpie/anthropic/claude-opus-4-6',
      'unlisted-host',
    ];

    const dirtyQuota: QuotaReport = {
      protocol: QUOTA_PROTOCOL,
      read_at: observedAt,
      accounts: [
        {
          ...sampleQuotaReport(observedAt).accounts[0]!,
          reason: 'failed reading /Users/alice/.claude/settings.json for alice@example.com (sk-ant-api03-secret123)',
          // Untyped extra fields must never pass through projection.
          ...({ email: 'alice@example.com', account_name: 'Alice Smith', token: 'ghp_secretToken1234567890' } as Record<string, unknown>),
        },
        sampleQuotaReport(observedAt).accounts[1]!,
      ],
    };

    const dirtySeats: SeatsConfigV1 = {
      ...DEFAULT_SEATS_CONFIG,
      workers: workerSeats(
        { runtime: 'claude', model: 'sk-ant-api03-secret123', effort: null },
        { runtime: 'agy', model: 'gemini-4-neon-high', effort: null },
      ),
    };

    const dirtyProbes: readonly SeatPoolProbe[] = [
      {
        id: 'claude',
        installation: 'available',
        sign_in: 'logged_in',
        models: 'ok',
        listed: [
          { id: 'opus', disabled: false },
          { id: 'sk-ant-api03-secret123', disabled: false },
          { id: 'magpie/anthropic/claude-opus-4-6', disabled: false },
        ],
      },
      { id: 'codex', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gpt-6.2-sol', disabled: false }] },
      { id: 'agy', installation: 'available', sign_in: 'logged_in', models: 'ok', listed: [{ id: 'gemini-4-neon-high', disabled: false }] },
      { id: 'pi', installation: 'available', sign_in: 'not_checked', models: 'not_checked', listed: [], piProviders: { 'google-ai-ultra': 'available' } },
    ];

    const dirtyHerdr: CapacityHerdrObservationInput = {
      local_inventory_complete: true,
      machines: [
        { name: 'mini', online: true },
        { name: 'studio.tailnet.ts.net', online: true },
        { name: '192.168.1.42', online: true },
        { name: 'alice@example.com', online: true },
        { name: 'unlisted-host', online: true },
      ],
      workers: [
        {
          machine: null,
          space_id: 'ghp_secretToken1234567890',
          space_name: '/Users/alice/.claude/settings.json',
          issue: '3976',
          status: 'SECRET TERMINAL TEXT',
          status_ms: Date.parse(observedAt) - 60_000,
          ...({ cwd: '/Users/alice/.claude/settings.json', terminal_text: 'SECRET TERMINAL TEXT', ip: '2001:db8::1', hostname: 'mac-studio.local' } as Record<string, unknown>),
        },
        {
          machine: null,
          space_id: 'sp-1',
          space_name: 'repo-harness',
          issue: '3975',
          status: 'working',
          status_ms: Date.parse(observedAt) - 30_000,
        },
      ],
    };

    const config = decodeCapacityConfig({
      repository: 'aimpact-inc/rh-control',
      issue: 1,
      machine_alias: 'studio',
      allowed_machine_aliases: ['mini'],
      allowed_spaces: ['repo-harness'],
    });

    const snapshot = buildCapacitySnapshot({
      observed_at: observedAt,
      quota: dirtyQuota,
      probes: dirtyProbes,
      seats: dirtySeats,
      config,
      herdr: dirtyHerdr,
    });
    const serialized = encodeCapacitySnapshotBody(snapshot);
    expect(decodeCapacitySnapshotBody(serialized)).toEqual(snapshot);

    for (const canary of canaries) {
      expect(serialized).not.toContain(canary);
    }
    expect(snapshot.machines.map(machine => machine.alias)).toEqual(['studio', 'mini']);
    expect(snapshot.active_workers).toEqual([
      { machine: 'studio', space: null, model: null, issue: 3976, state: 'other', last_activity_at: '2026-12-05T09:59:00.000Z' },
      { machine: 'studio', space: 'repo-harness', model: null, issue: 3975, state: 'working', last_activity_at: '2026-12-05T09:59:30.000Z' },
    ]);

    // Negative decoder checks: any disallowed key or unsafe value fails closed.
    const base = structuredClone(snapshot) as unknown as Record<string, unknown>;
    for (const [field, value] of [
      ['email', 'alice@example.com'],
      ['account_name', 'Alice Smith'],
      ['token', 'sk-ant-api03-secret123'],
      ['path', '/Users/alice/.claude'],
      ['ip', '192.168.1.42'],
      ['hostname', 'mac-studio.local'],
      ['tunnel', 'studio.tailnet.ts.net'],
      ['terminal_text', 'SECRET TERMINAL TEXT'],
    ] as const) {
      expect(() => decodeCapacitySnapshot({ ...base, [field]: value })).toThrow(CapacityError);
    }
    expect(() => decodeCapacitySnapshot({
      ...base,
      machines: [{ alias: 'studio.tailnet.ts.net', online: true, runtimes: [], free_slots: 0 }],
    })).toThrow(CapacityError);
    expect(() => decodeCapacitySnapshot({
      ...base,
      runtimes: [{ id: 'pi', installed: true, signed_in: null, models: ['magpie/anthropic/claude-opus-4-6'] }],
    })).toThrow(CapacityError);
    expect(() => decodeCapacityConfig({ machine_alias: '192.168.1.42' })).toThrow(CapacityError);
    expect(() => decodeCapacityConfig({ machine_alias: 'sk-ant-123' })).toThrow(CapacityError);
    expect(() => decodeCapacityConfig({ repository: 'not-a-repo' })).toThrow(CapacityError);
  });

  test('owner machine purpose tags are configured aliases only and do not alter observations',()=>{
    const config=decodeCapacityConfig({machine_alias:'local',allowed_machine_aliases:['mini','offline'],machine_tags:{mini:['test','ci','test'],offline:['worker'],local:['dev']}});
    expect(config.machine_tags).toEqual({local:['dev'],mini:['ci','test'],offline:['worker']});
    expect(decodeCapacityConfig(undefined).machine_tags).toEqual({});
    for(const machine_tags of [{foreign:['test']},{mini:['sk-ant-123']},{mini:['/private/path']},{mini:['CI runner']},{mini:'ci'},[]])
      expect(()=>decodeCapacityConfig({allowed_machine_aliases:['mini'],machine_tags})).toThrow(CapacityError);
    const at='2026-12-05T10:00:00.000Z';
    const input={observed_at:at,quota:sampleQuotaReport(at),probes:sampleProbes(),seats:DEFAULT_SEATS_CONFIG,herdr:{local_inventory_complete:true,machines:[{name:'mini',online:true}],workers:[]}};
    const observed=buildCapacitySnapshot({...input,config});
    const without=buildCapacitySnapshot({...input,config:decodeCapacityConfig({machine_alias:'local',allowed_machine_aliases:['mini','offline']})});
    expect(observed).toEqual(without);
    expect(observed.machines.map(m=>m.alias)).toEqual(['local','mini']);
    expect(observed.machines.every(m=>m.free_slots===null)).toBe(true);
  });

  test('publishes no worker space value when allowed_spaces is unset', async () => {
    const { env } = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 1 } });
    const gh = fakePrivateGitHub();
    const hexSpace = '0123456789abcdef0123456789abcdef';
    const observedAt = '2026-12-05T10:00:00.000Z';
    await publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => Date.parse(observedAt),
      read_quota: async () => sampleQuotaReport(observedAt),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => ({
        local_inventory_complete: true,
        machines: [],
        workers: [{ machine: null, space_name: hexSpace, space_id: 'sp-1', issue: '3976', status: 'working', status_ms: null }],
      }),
    });
    const body = gh.getBody()!;
    expect(body).not.toContain(hexSpace);
    expect(decodeCapacitySnapshotBody(body).active_workers[0]?.space).toBeNull();
  });

  test.each([
    ['the execution slot of an idle worker', { status: 'observed', held: 't1' }, 1],
    ['a free slot', { status: 'observed', held: 't9' }, 2],
    ['an unavailable mailbox', { status: 'unavailable', held: null }, null],
  ] as const)('reads free slots with %s', async (_scenario, { status, held }, freeSlots) => {
    const observedAt = '2026-12-05T10:00:00.000Z';
    const worker = (address: string, workerStatus: string) => ({
      machine: null, space_name: null, space_id: null, issue: '3976', status: workerStatus, status_ms: null, address, repository_id: '42',
    });
    const snapshot = await collectLocalCapacitySnapshot(decodeCapacityConfig(undefined), {
      env: scratchHome({}).env,
      now: () => Date.parse(observedAt),
      read_quota: async () => sampleQuotaReport(observedAt),
      collect_runtime_probes: sampleProbes,
      worker_slot_limit: 3,
      read_herdr: () => ({ local_inventory_complete: true, machines: [], workers: [worker('t1', 'idle'), worker('t2', 'working')] }),
      read_execution_slots: repository_id => status === 'unavailable'
        ? { status, reason: 'mailbox_daemon_unavailable' }
        : { status, slots: [{ repository_id, thread_id: 'issue:3976', role: 'worker', assignment_id: 'a', session_id: 's', wake_id: 'w', hc_address: held }] },
    });
    expect(snapshot.machines[0]?.free_slots).toBe(freeSlots);
  });

  test('a complete local inventory without an explicit managed-machine cap cannot report free slots', async () => {
    const observedAt = '2026-12-05T10:00:00.000Z';
    const env = scratchHome({}).env;
    const worker = {machine:null,space_name:null,space_id:null,issue:'3976',status:'working',status_ms:null,address:'t1',repository_id:'42'};
    const collect = (worker_slot_limit?:number) => collectLocalCapacitySnapshot(decodeCapacityConfig(undefined),{
      env, now:()=>Date.parse(observedAt),read_quota:async()=>sampleQuotaReport(observedAt),collect_runtime_probes:sampleProbes,
      read_herdr:()=>({local_inventory_complete:true,machines:[],workers:[worker]}),
      read_execution_slots:()=>({status:'observed',slots:[]}),
      ...(worker_slot_limit===undefined?{}:{worker_slot_limit}),
    });
    const observed = await collect();
    expect(observed.machines[0]?.free_slots).toBeNull();
    expect(observed.active_workers).toHaveLength(1);
    expect((await collect(3)).machines[0]?.free_slots).toBe(2);
    expect((await collect(0)).machines[0]?.free_slots).toBe(0);
    expect((await collect(-1)).machines[0]?.free_slots).toBeNull();
    expect((await collect(2.5)).machines[0]?.free_slots).toBeNull();
  });

  test('manual and scheduled publish count idle workers with leases under the current seat binding', async () => {
    const { root, home, env } = scratchHome({ capacity: { repository: 'owner/control', issue: 1 } });
    const { directory, databasePath } = mailboxServicePaths(env);
    mkdirSync(directory);
    writeFileSync(databasePath, '');
    const gh = fakePrivateGitHub();
    const now = new Date('2026-12-05T10:00:00.000Z');
    const repository = '98563214';
    const address = 't91234';
    const key = 'fixture-seat-key';
    const inventory = (repositoryId?: string) => JSON.stringify({
      jsonrpc: '2.0', id: 1, result: { terminals: [{
        address, state: 'live', turn: 3, status: { state: 'idle' },
        labels: { 'repo-harness.seat': 'worker-astra-medium', 'repo-harness.repository': repositoryId },
      }] },
    });
    writeFileSync(join(root, 'hc'), `#!/bin/sh
[ "$1" = connect ] && [ -z "$${SEAT_MAILBOX_KEY_ENV}" ] || exit 9
printf '%s\\n' "$FAKE_INVENTORY"
`, { mode: 0o755 });
    env.PATH = root;
    env.FAKE_INVENTORY = inventory(repository);
    env[SEAT_MAILBOX_KEY_ENV] = key;
    takeSeatMailboxKey(env);
    const ports = {
      env, gh_runner: gh.runner, now: () => now.getTime(), worker_slot_limit: 2,
      read_quota: async () => sampleQuotaReport(now.toISOString()), collect_runtime_probes: sampleProbes,
    };
    const lease = {
      repository_id: repository, hc_address: address, role: 'worker', thread_id: 'issue:42',
      assignment_id: 'assignment', session_id: 'session', wake_id: 'wake',
    };
    const request = spyOn(mailboxClient, 'mailboxClientRequest').mockReturnValue({ ok: true, result: { slots: [lease] } });
    try {
      const out: string[] = [];
      await buildCapacityCommand({ ...ports, stdout: text => out.push(text) }).parseAsync(['publish', '--json'], { from: 'user' });
      expect(JSON.parse(out.join('')).snapshot.machines[0].free_slots).toBe(1);
      expect(request).toHaveBeenCalledWith(
        { REPO_HARNESS_HOME: join(home, '.repo-harness') }, key, { op: 'list_execution_slots', repository_id: repository },
      );
      const body = gh.getBody()!;
      expect(decodeCapacitySnapshotBody(body).machines[0]?.free_slots).toBe(1);
      for (const field of [address, repository, key]) expect(body + out.join('')).not.toContain(field);

      const run = createScheduledCapacitySnapshotRunner(ports);
      const scheduled = (tick: number) => run(new Date(now.getTime() + tick * CAPACITY_PUBLISH_INTERVAL_MS));
      expect(await scheduled(0)).toMatchObject({ snapshot: { machines: [{ free_slots: 1 }] } });
      request.mockReturnValue({ ok: true, result: { slots: [] } });
      expect(await scheduled(1)).toMatchObject({ snapshot: { machines: [{ free_slots: 2 }] } });

      const collect = async () => (await publishCapacitySnapshot(ports)).snapshot.machines[0]?.free_slots;
      env.FAKE_INVENTORY = inventory();
      request.mockClear();
      expect(await collect()).toBeNull();
      expect(request).not.toHaveBeenCalled();
      env.FAKE_INVENTORY = inventory('9999');
      request.mockReturnValue({ ok: false, error: 'mail_scope_denied' });
      expect(await collect()).toBeNull();
      expect(request.mock.calls[0]?.[2]).toEqual({ op: 'list_execution_slots', repository_id: '9999' });
      env.FAKE_INVENTORY = inventory(repository);
      request.mockReturnValue({ ok: false, error: 'mailbox_daemon_unavailable' });
      expect(await collect()).toBeNull();
      takeSeatMailboxKey({});
      request.mockClear();
      expect(await scheduled(2)).toMatchObject({ snapshot: { machines: [{ free_slots: null }] } });
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
      takeSeatMailboxKey({});
    }
  });

  test('force publish leaves a non-snapshot issue body intact', async () => {
    const { env } = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 1 } });
    const body = 'Ordinary issue description';
    const gh = fakePrivateGitHub(body);
    const observedAt = '2026-12-05T10:00:00.000Z';
    await expect(publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      force: true,
      now: () => Date.parse(observedAt),
      read_quota: async () => sampleQuotaReport(observedAt),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    })).rejects.toMatchObject({ code: 'capacity_snapshot_invalid' });
    expect(gh.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(gh.getBody()).toBe(body);
  });


  test('publish fails closed when target is unset or repository is not private, re-checking visibility before each write', async () => {
    const unset = scratchHome({});
    const gh = fakePrivateGitHub('');
    await expect(publishCapacitySnapshot({
      env: unset.env,
      gh_runner: gh.runner,
      now: () => Date.parse('2026-12-05T10:00:00.000Z'),
    })).rejects.toMatchObject({ code: 'capacity_target_unset' });
    expect(gh.calls).toEqual([]);

    const configured = scratchHome({ capacity: { repository: 'aimpact-inc/rh-public', issue: 1, machine_alias: 'studio' } });
    const publicGh = fakePrivateGitHub('', { private: false, visibility: 'public' });
    await expect(publishCapacitySnapshot({
      env: configured.env,
      gh_runner: publicGh.runner,
      now: () => Date.parse('2026-12-05T10:00:00.000Z'),
      read_quota: async () => sampleQuotaReport('2026-12-05T10:00:00.000Z'),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    })).rejects.toMatchObject({ code: 'capacity_public_repo_refused' });
    expect(publicGh.calls.map(call => `${call.method} ${call.endpoint}`)).toEqual(['GET repos/aimpact-inc/rh-public']);

    // Visibility is re-checked before every write: flipping private -> public blocks the second write.
    const flipped = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 1, machine_alias: 'studio' } });
    const flipGh = fakePrivateGitHub('', { private: true, visibility: 'private' });
    const first = await publishCapacitySnapshot({
      env: flipped.env,
      gh_runner: flipGh.runner,
      now: () => Date.parse('2026-12-05T10:00:00.000Z'),
      read_quota: async () => sampleQuotaReport('2026-12-05T10:00:00.000Z'),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(first.outcome).toBe('published');

    flipGh.setVisibility({ private: false, visibility: 'public' });
    await expect(publishCapacitySnapshot({
      env: flipped.env,
      gh_runner: flipGh.runner,
      force: true,
      now: () => Date.parse('2026-12-05T10:15:00.000Z'),
      read_quota: async () => sampleQuotaReport('2026-12-05T10:15:00.000Z', 40),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    })).rejects.toMatchObject({ code: 'capacity_public_repo_refused' });
    expect(flipGh.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
    expect(flipGh.calls.filter(call => call.endpoint === 'repos/aimpact-inc/rh-control')).toHaveLength(2);

  });

  test.each([
    { private: true, full_name: 'aimpact-inc/rh-control' },
    { private: true, visibility: 'private' },
  ])('refuses an incomplete repository visibility response %j', async response => {
    await expect(assertPrivateCapacityRepository('aimpact-inc/rh-control', {
      gh_runner: () => ({ status: 0, stdout: JSON.stringify(response), stderr: '' }),
    })).rejects.toMatchObject({ code: 'capacity_visibility_check_failed' });
  });

  test('publish reads quota only through the shared PR #3980 TTL cache without spawning a second reader', async () => {
    const { root, home, env } = scratchHome({
      capacity: { repository: 'aimpact-inc/rh-control', issue: 1, machine_alias: 'studio' },
    });
    const bin = join(root, 'bin');
    const countFile = join(root, 'codex-count.log');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.repo-harness', 'quota'), { recursive: true });

    let clockMs = Date.parse('2026-12-05T10:00:00.000Z');
    writeFileSync(
      join(home, ...CLAUDE_QUOTA_CAPTURE_PATH),
      JSON.stringify({
        observed_at: new Date(clockMs).toISOString(),
        rate_limits: {
          five_hour: { used_percentage: 12, resets_at: Math.floor(clockMs / 1000) + 7200 },
          seven_day: { used_percentage: 25, resets_at: Math.floor(clockMs / 1000) + 86400 * 3 },
        },
      }),
      { mode: 0o600 },
    );

    const fakeCodex = `#!${process.execPath}
const fs = require('node:fs');
const rl = require('node:readline');
fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
const out = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') out({ id: msg.id, result: {} });
  else if (msg.method === 'account/rateLimits/read') {
    const base = ${Math.floor(clockMs / 1000)};
    out({ id: msg.id, result: { rateLimits: {
      primary: { usedPercent: 101, windowDurationMins: 300, resetsAt: base + 7200 },
      secondary: { usedPercent: 102, windowDurationMins: 10080, resetsAt: base + 86400 * 4 },
      credits: { hasCredits: false, unlimited: false, balance: null },
      planType: 'pro',
      rateLimitReachedType: null,
    } } });
  }
});
`;
    writeFileSync(join(bin, 'codex'), fakeCodex, { mode: 0o755 });
    chmodSync(join(bin, 'codex'), 0o755);

    const cachedEnv: NodeJS.ProcessEnv = { ...env, PATH: `${bin}:/bin:/usr/bin` };
    const gh = fakePrivateGitHub('');
    const first = await publishCapacitySnapshot({
      env: cachedEnv,
      gh_runner: gh.runner,
      now: () => clockMs,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(first.outcome).toBe('published');
    expect(first.snapshot.accounts.find(a => a.account === 'chatgpt')).toMatchObject({
      state: 'exhausted', weekly_used_percent: 100, five_hour: { state: 'exhausted', used_percent: 100 },
    });
    expect(first.snapshot.machines[0]?.free_slots).toBeNull();

    clockMs += 5 * 60_000;
    const second = await publishCapacitySnapshot({
      env: cachedEnv,
      gh_runner: gh.runner,
      force: true,
      now: () => clockMs,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(second.outcome).toBe('published');
    const spawns = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawns).toHaveLength(1);
  });

  test('publish skips unchanged snapshots, refreshes on change or near expiry, and show marks >2h snapshots unknown', async () => {
    const { env } = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 7, machine_alias: 'studio' } });
    const gh = fakePrivateGitHub(null);
    const t0 = Date.parse('2026-12-05T10:00:00.000Z');
    const fixedReport = sampleQuotaReport('2026-12-05T10:00:00.000Z', 30, -15);

    const dry = await publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      dry_run: true,
      now: () => t0,
      read_quota: async () => fixedReport,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(dry.outcome).toBe('dry_run');
    expect(gh.calls.filter(call => call.method === 'PATCH')).toHaveLength(0);

    const pub = await publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => t0,
      read_quota: async () => fixedReport,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(pub.outcome).toBe('published');
    expect(gh.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);

    // Identical content within 90m skips PATCH.
    const skipped = await publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => t0 + 60 * 60_000,
      read_quota: async () => fixedReport,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(skipped.outcome).toBe('skipped_unchanged');
    expect(gh.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);

    // Same content past 90m refreshes observed_at before the 2-hour stale threshold.
    const refreshed = await publishCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => t0 + 95 * 60_000,
      read_quota: async () => fixedReport,
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    });
    expect(refreshed.outcome).toBe('published');
    expect(gh.calls.filter(call => call.method === 'PATCH')).toHaveLength(2);

    // Read over REST with the same decoder: exact 2h boundary stays fresh; 2h + 1s becomes unknown.
    const publishedMs = Date.parse(refreshed.observed_at);
    const freshRead = await readCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => publishedMs + CAPACITY_STALE_MS,
    });
    expect(freshRead.status).toBe('fresh');
    expect(freshRead.stale).toBe(false);
    expect(freshRead.snapshot.protocol).toBe(CAPACITY_PROTOCOL);
    expect(freshRead.snapshot.accounts[0]?.state).toBe('normal');
    expect(freshRead.snapshot.machines[0]?.online).toBe(true);

    const staleRead = await readCapacitySnapshot({
      env,
      gh_runner: gh.runner,
      now: () => publishedMs + CAPACITY_STALE_MS + 1_000,
    });
    expect(staleRead.status).toBe('unknown');
    expect(staleRead.stale).toBe(true);
    expect(staleRead.reason).toBe('snapshot older than 2 hours');
    expect(staleRead.snapshot.accounts.every(account => account.state === 'unknown')).toBe(true);
    expect(staleRead.snapshot.machines.every(machine => machine.online === false && machine.free_slots === null)).toBe(true);
  });

  test('CLI command builder and scheduled runners share one owner-global hourly cadence', async () => {
    const unset = scratchHome({});
    const unsetRunner = createScheduledCapacitySnapshotRunner({
      env: unset.env,
      gh_runner: () => { throw new Error('must not call gh when unconfigured'); },
    });
    expect(await unsetRunner(new Date('2026-12-05T10:00:00.000Z'))).toEqual({ outcome: 'not_configured' });

    const { env } = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 3, machine_alias: 'studio' } });
    const gh = fakePrivateGitHub('');
    const t0 = new Date('2026-12-05T10:00:00.000Z');
    const sharedPorts = {
      env,
      gh_runner: gh.runner,
      read_quota: async () => sampleQuotaReport('2026-12-05T10:00:00.000Z'),
      collect_runtime_probes: sampleProbes,
      read_herdr: () => null,
    };
    const firstRunner = createScheduledCapacitySnapshotRunner(sharedPorts);
    const secondRunner = createScheduledCapacitySnapshotRunner(sharedPorts);

    const first = await firstRunner(t0);
    expect(first.outcome).toBe('published');
    // A second process sharing the same HOME skips inside the 1-hour cadence.
    const deduped = await secondRunner(new Date(t0.getTime() + 30 * 60_000));
    expect(deduped).toEqual({ outcome: 'skipped_not_due' });

    // CLI `capacity show` reads the published snapshot with --repo/--issue overrides and --json.
    const out: string[] = [];
    const err: string[] = [];
    const cmd = buildCapacityCommand({
      env: unset.env,
      gh_runner: gh.runner,
      now: () => t0.getTime() + 10 * 60_000,
      stdout: text => out.push(text),
      stderr: text => err.push(text),
    });
    await cmd.parseAsync(['show', '--repo', 'aimpact-inc/rh-control', '--issue', '3', '--json'], { from: 'user' });
    expect(err).toEqual([]);
    const parsed = JSON.parse(out.join('')) as { status: string; snapshot: CapacitySnapshotV1 };
    expect(parsed.status).toBe('fresh');
    expect(parsed.snapshot.machines[0]?.alias).toBe('studio');

    const nextTick = t0.getTime() + CAPACITY_PUBLISH_INTERVAL_MS;
    const refreshed = await secondRunner(new Date(nextTick));
    expect(refreshed).toMatchObject({ outcome: 'published', observed_at: new Date(nextTick).toISOString() });
  });

  test('the Supervisor clock publishes the hourly snapshot in a thread without a served repository and reports a refusal once per interval', async () => {
    const { home, env } = scratchHome({ capacity: { repository: 'aimpact-inc/rh-control', issue: 3 } });
    const gh = join(home, 'gh');
    writeFileSync(gh, `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/calls"
case "$*" in
  *PATCH*) cat > "$HOME/patched"; echo '{}' ;;
  *issues/3*) echo '{"body":null}' ;;
  *) [ -f "$HOME/public" ] && private=false || private=true
    echo '{"full_name":"aimpact-inc/rh-control","visibility":"private","private":'$private'}' ;;
esac
`, { mode: 0o755 });
    const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n');
    const reports: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => { reports.push(String(chunk)); return true; });
    let now = new Date('2026-12-05T10:00:00.000Z');
    let tick!: () => Promise<void>;
    const clock = createSupervisorClock({
      env: { ...env, REPO_HARNESS_GH_BIN: gh }, host: boardHostPorts({ env }), now: () => now, every: run => { tick = run; return () => {}; },
    });
    const at = async (minutes: number) => {
      now = new Date(Date.parse('2026-12-05T10:00:00.000Z') + minutes * 60_000);
      await tick();
      return calls().length;
    };
    try {
      expect(await at(0)).toBe(3);
      expect(decodeCapacitySnapshotBody(JSON.parse(readFileSync(join(home, 'patched'), 'utf8')).body).observed_at).toBe('2026-12-05T10:00:00.000Z');
      expect(await at(59)).toBe(3);
      expect(reports).toEqual([]);

      writeFileSync(join(home, 'public'), '');
      expect(await at(60)).toBe(4);
      expect(reports.map(line => JSON.parse(line))).toEqual([{
        ok: false, warning: 'capacity_snapshot_failed', code: 'capacity_public_repo_refused', message: expect.stringContaining('is not private'),
      }]);
      expect(await at(119)).toBe(4);
      expect(await at(120)).toBe(5);
    } finally {
      clock.close();
      stderr.mockRestore();
    }
  });

  test('collects a remote worker and its machine-specific space without reading terminal text', async () => {
    const { root, env } = scratchHome({});
    const bin = join(root, 'bin');
    const log = join(root, 'hc.log');
    mkdirSync(bin, { recursive: true });
    writeFileSync(log, '');

    const fakeHc = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === 'connect') {
  const req = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  const worker = (address) => ({
    address, name: 'worker-secret', state: 'live', turn: 2, pid: 100, foreground: null, reason: null,
    cwd: '/Users/alice/private',
    status: { state: 'working', msg: 'SECRET TERMINAL TEXT' },
    status_ms: 1733392800000,
    labels: { 'repo-harness.seat': 'worker-neon-high', 'repo-harness.issue': '3976', 'herdr.space': 'sp-1' },
  });
  console.log(JSON.stringify({
    jsonrpc: '2.0',
    id: req.id,
    result: {
      hidden_finished: 0,
      machines: [{ name: 'mini', state: 'connected' }, { name: 'offline-box', state: 'disconnected' }],
      terminals: [
        worker('t1'),
        { address: 't2', name: 'shell', state: 'live', turn: 1, pid: 101, foreground: null, reason: null, labels: {} },
        worker('mini/t1'),
        worker('offline-box/t1'),
      ],
    },
  }));
} else {
  process.exit(9);
}
`;
    const fakeHerdrApp = `#!${process.execPath}
console.log(JSON.stringify({
  spaces: [
    { id: 'sp-1', name: 'repo-harness', folder: '/Users/alice/private', machine: null, active: true, tabs: [] },
    { id: 'mini/sp-1', name: 'remote-space', machine: 'mini', tabs: [] },
  ],
}));
`;
    writeFileSync(join(bin, 'hc'), fakeHc, { mode: 0o755 });
    writeFileSync(join(bin, 'herdr-app'), fakeHerdrApp, { mode: 0o755 });
    chmodSync(join(bin, 'hc'), 0o755);
    chmodSync(join(bin, 'herdr-app'), 0o755);

    const observedAt = '2026-12-05T10:00:00.000Z';
    const snapshot = await collectLocalCapacitySnapshot(decodeCapacityConfig({
      allowed_machine_aliases: ['mini'],
      allowed_spaces: ['repo-harness', 'remote-space'],
    }), {
      env: { ...env, PATH: `${bin}:/bin:/usr/bin` },
      now: () => Date.parse(observedAt),
      read_quota: async () => sampleQuotaReport(observedAt),
      collect_runtime_probes: sampleProbes,
      worker_slot_limit: 3,
    });
    expect(snapshot.active_workers).toMatchObject([
      { machine: 'local', space: 'repo-harness', model: null, issue: 3976, state: 'working' },
      { machine: 'mini', space: 'remote-space', model: null, issue: 3976, state: 'working' },
    ]);
    expect(snapshot.machines[0]?.free_slots).toBe(2);
    const serialized = encodeCapacitySnapshotBody(snapshot);
    expect(serialized).not.toContain('SECRET TERMINAL TEXT');
    expect(serialized).not.toContain('/Users/alice/private');
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    expect(calls).toEqual([['connect']]);
    expect(calls.some(call => call[0] === 'read')).toBe(false);
    expect(calls.some(call => call.includes('offline-box/t1'))).toBe(false);
  });

  test.each([
    ['missing terminal list', {}],
    ['failed local detail read', { terminals: [{ address: 't1', state: 'live' }] }],
  ] as const)('leaves free slots unknown after %s', async (_scenario, list) => {
    const { root, env } = scratchHome({});
    writeFileSync(join(root, 'hc'), `#!/bin/sh
[ "$1" = connect ] || exit 9
printf '{"jsonrpc":"2.0","id":1,"result":%s}\\n' '${JSON.stringify(list)}'
`, { mode: 0o755 });
    const observedAt = '2026-12-05T10:00:00.000Z';
    const snapshot = await collectLocalCapacitySnapshot(decodeCapacityConfig(undefined), {
      env: { ...env, PATH: `${root}:/bin:/usr/bin` },
      now: () => Date.parse(observedAt),
      read_quota: async () => sampleQuotaReport(observedAt),
      collect_runtime_probes: sampleProbes,
    });
    expect(snapshot.machines[0]?.free_slots).toBeNull();
  });

  test('root CLI gates capacity publish on cloud', () => {
    const capacityCommand = buildProgram().commands.find(command => command.name() === 'capacity');
    expect(capacityCommand?.commands.map(command => command.name()).sort()).toEqual(['publish', 'show']);
    const sub = (name: string) => capacityCommand!.commands.find(command => command.name() === name)!;
    expect(() => assertCommandRunsInEnvironment('cloud', sub('publish'))).toThrow(RemoteOnlyCommandError);
    expect(() => assertCommandRunsInEnvironment('cloud', sub('show'))).not.toThrow();
    expect(() => assertCommandRunsInEnvironment('local', sub('publish'))).not.toThrow();
  });
});
