import { describe, expect, test, spyOn } from 'bun:test';
import * as childProcess from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeRuntimeOverlay, projectRuntimeOverlay, RUNTIME_LIMIT, unavailableRuntimeOverlay, type RuntimeIdentity, type RuntimeObservation } from '../../src/core/operator/runtime-status';
import { createRuntimeStatusObserver, observeHcTerminal, type RuntimeInvalidation, type RuntimeSnapshot } from '../../src/effects/operator/runtime-status';
import { decodeRuntimeConfig, startDefaultRuntimeService, startRuntimeService, type HerdrCoreRuntimeConfig } from '../../src/effects/operator/runtime-service';
import { configureRuntimeSource, RUNTIME_SOURCE_EVENTS, RUNTIME_SOURCE_PROTOCOL, type ConfiguredRuntimeSource } from '../../src/effects/operator/runtime-source';
import { HC_MIN_VERSION, HcVersionMismatchError, hcVersionCheck } from '../../src/core/terminal/herdr-pin';
import { fakeHc } from '../helpers/fake-hc';
import { startOperatorServer } from '../../src/effects/operator/server';

const at = '2026-10-08T00:00:00.000Z';
const identity: RuntimeIdentity = {
  source_host: 'fixture-host', repository_id: `sha256:${'a'.repeat(64)}`, task: 'task-1', role: 'implementer', round: 1, pipeline_state_version: 7,
  request_id: 'request-1', context_sha256: `sha256:${'b'.repeat(64)}`, runtime_session: 'runtime-1', attempt: 1,
  generation: 'generation-1', source_epoch: 0, hc_core: 'core-1', terminal_id: 't12',
};
const terminal = { terminal_id: 't12', revision: 1, status: 'working' };
const observation = (changes: Partial<RuntimeObservation> = {}): RuntimeObservation => ({ identity, revision: 1, state: 'working', reason: 'unknown', changed_at: null, source: 'hc-status', ...changes });
const snapshot = (o = observation()): RuntimeSnapshot => ({ bindings: [o.identity], observations: [o] });
const project = (observations: RuntimeObservation[], bindings: RuntimeIdentity[] = [identity]) => projectRuntimeOverlay(bindings, observations, at, 0, Date.parse(at));
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

const versionCheck = () => hcVersionCheck('0.1.15', HC_MIN_VERSION);
const versionReason = () => {
  const { expected, actual } = versionCheck();
  return { code: 'hc_version_mismatch' as const, expected, actual };
};

describe('structured runtime overlay', () => {
  test('requires the v7 reason field and accepts only bounded unavailable version facts', () => {
    const reason = versionReason(), overlay = unavailableRuntimeOverlay(0, reason);
    expect(decodeRuntimeOverlay(overlay)).toEqual(overlay);
    const { reason: omitted, ...missing } = overlay;
    expect(omitted).toEqual(reason);
    for (const invalid of [
      missing,
      { ...overlay, projection_version: 'repo-harness.runtime-overlay.v6' },
      { ...overlay, status: 'ready', observed_at: at },
      { ...overlay, reason: { ...reason, message: '/private/secret' } },
      { ...overlay, reason: { ...reason, actual: { version: '/private/secret' } } },
      { ...overlay, reason: { ...reason, actual: { version: null } } },
      { ...overlay, reason: { ...reason, expected: { min_version: '0.1.17', revision: 'a'.repeat(40) } } },
      { ...overlay, reason: { code: 'hc_pin_unavailable' } },
      { ...overlay, reason: { code: 'hc_pin_unavailable', expected: reason.expected } },
      { ...overlay, reason: { code: 'herdr_version_mismatch', expected: reason.expected, actual: reason.actual } },
    ]) expect(() => decodeRuntimeOverlay(invalid)).toThrow();
    expect(project([observation()]).reason).toBeNull();
  });
  test('hc maps only its status words and strips raw fields; no report is unknown', () => {
    for (const [input, state] of [
      ['idle', 'idle'],
      ['working', 'working'],
      ['blocked', 'blocked'],
      ['done', 'done-unseen'],
      ['error', 'unknown'],
      [null, 'unknown'],
      ['toString', 'unknown'],
      [undefined, 'unknown'],
    ] as const) {
      const result = observeHcTerminal({ ...terminal, status: input, title: 'private-secret', cwd: '/private/path', text: 'auth-secret' }, identity)!;
      expect(result.state).toBe(state);
      expect(result.reason).toBe('unknown');
      expect(result.changed_at).toBeNull();
      expect(JSON.stringify(result)).not.toMatch(/private-secret|auth-secret|\"title\"|\"cwd\"|\"text\"/);
    }
    expect(observeHcTerminal({ ...terminal, terminal_id: 't13' }, identity)).toBeNull();
    expect(() => observeHcTerminal({ ...terminal, revision: -1 }, identity)).toThrow();
  });

  test('deduplicates, rejects conflicts and fences out-of-order revisions', () => {
    expect(project([observation(), observation()]).badges).toHaveLength(1);
    expect(project([observation(), observation({ state: 'idle' })]).badges).toEqual([]);
    expect(project([observation({ revision: 3 }), observation({ revision: 2, state: 'idle' })]).badges[0].state).toBe('working');
    expect(project([observation()], [identity, identity]).badges).toEqual([]);
    expect(project([observation()], [identity, { ...identity, request_id: 'request-2' }]).badges).toEqual([]);
  });

  test('same-revision identity key permutations are semantic duplicates, not conflicts', () => {
    const reordered = Object.fromEntries(Object.entries(identity).reverse()) as unknown as RuntimeIdentity;
    const result = project([observation(), observation({ identity: reordered })]);
    expect(result.badges).toHaveLength(1); expect(result.unclaimed).toBe(0);
    expect(project([observation(), observation({ identity: reordered, state: 'idle' })]).badges).toEqual([]);
  });

  test('every dispatch and runtime identity field is required; reuse and moves are unclaimed', () => {
    for (const key of Object.keys(identity) as (keyof RuntimeIdentity)[]) {
      const changed = { ...identity, [key]: typeof identity[key] === 'number' ? (identity[key] as number) + 1 : key.endsWith('sha256') || key === 'repository_id' ? `sha256:${'c'.repeat(64)}` : 'other' };
      const result = project([observation({ identity: changed })]);
      expect(result.badges).toEqual([]); expect(result.unclaimed).toBe(1);
    }
  });

  test('bounds payloads and rejects unknown fields, raw paths and invented hc completion', () => {
    const overlay = project([observation()]);
    expect(() => decodeRuntimeOverlay({ ...overlay, raw_terminal: 'secret' })).toThrow();
    expect(() => project([observation({ identity: { ...identity, task: '/private/path' } })])).toThrow();
    expect(() => project([observation({ state: 'settled' as RuntimeObservation['state'] })])).toThrow();
    expect(() => project(Array.from({ length: RUNTIME_LIMIT + 1 }, () => observation()))).toThrow();
    expect(() => decodeRuntimeOverlay({ ...overlay, badges: [overlay.badges[0], overlay.badges[0]] })).toThrow();
  });
});

describe('snapshot lifecycle', () => {
  test('preserves startup and snapshot version failures, clears generic failures and recovers', async () => {
    let failure: Error | null = new HcVersionMismatchError(versionCheck());
    const observer = createRuntimeStatusObserver({ async subscribe() {
      if (failure) throw failure;
      return () => {};
    }, async snapshot(epoch) {
      if (failure) throw failure;
      return snapshot(observation({ identity: { ...identity, source_epoch: epoch } }));
    } }, () => Date.parse(at));
    try {
      await observer.start();
      expect(observer.read()).toEqual(unavailableRuntimeOverlay(0, versionReason()));
      failure = null; await observer.start();
      expect(observer.read()).toMatchObject({ status: 'ready', reason: null });
      failure = new HcVersionMismatchError(versionCheck()); await observer.refresh();
      expect(observer.read()).toMatchObject({ status: 'unavailable', reason: versionReason() });
      const returned = observer.read();
      (returned.reason as { actual: { version: string } }).actual.version = 'caller-mutated';
      expect(observer.read().reason).toEqual(versionReason());
      failure = new Error('/private/secret version mismatch'); await observer.refresh();
      expect(observer.read()).toMatchObject({ status: 'unavailable', reason: null });
      expect(JSON.stringify(observer.read())).not.toContain('/private/secret');
      failure = null; await observer.refresh();
      expect(observer.read()).toMatchObject({ status: 'ready', reason: null });
    } finally { observer.stop(); }
  });

  test('preserves a version failure before the first snapshot and clears it on disconnect', async () => {
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() {
      throw new HcVersionMismatchError(versionCheck());
    } });
    try {
      await observer.start();
      expect(observer.read()).toEqual(unavailableRuntimeOverlay(0, versionReason()));
      observer.invalidate('disconnected');
      expect(observer.read()).toEqual(unavailableRuntimeOverlay());
    } finally { observer.stop(); }
  });

  test('subscribes before snapshot; events during read force a serialized second read', async () => {
    const first = deferred<RuntimeSnapshot>(), second = deferred<RuntimeSnapshot>();
    let event!: (e: RuntimeInvalidation) => void, calls = 0, subscribed = false;
    const observer = createRuntimeStatusObserver({ async subscribe(cb) { event = cb; subscribed = true; return () => {}; },
      snapshot() { expect(subscribed).toBe(true); calls++; return calls === 1 ? first.promise : second.promise; } }, () => Date.parse(at));
    const started = observer.start(); await Promise.resolve();
    const parallel = observer.refresh(); event('updated'); first.resolve(snapshot(observation({ state: 'idle' })));
    await Promise.resolve(); await Promise.resolve();
    second.resolve(snapshot()); await started; await parallel;
    expect(calls).toBe(2); expect(observer.read().badges[0].state).toBe('working'); observer.stop();
  });

  test('successful snapshots update observation time only; failed refresh keeps original age; silence is stale, not failure', async () => {
    let clock = Date.parse(at), fail = false;
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() { if (fail) throw new Error('fixture'); return snapshot(); } }, () => clock);
    await observer.start(); clock += 600_000;
    expect(observer.read().badges[0]).toMatchObject({ state: 'working', freshness: 'stale', changed_at: null });
    fail = true; await observer.refresh(); expect(observer.read().observed_at).toBe(at); expect(observer.read().status).toBe('unavailable');
    fail = false; await observer.refresh(); expect(observer.read().observed_at).toBe(new Date(clock).toISOString());
    expect(observer.read().badges[0].changed_at).toBeNull(); observer.stop();
  });

  test('reconnect and lost events discard old epoch; disconnect shows original observation age', async () => {
    let event!: (e: RuntimeInvalidation) => void;
    const observer = createRuntimeStatusObserver({ async subscribe(cb) { event = cb; return () => {}; }, async snapshot(epoch) { return snapshot(observation({ identity: { ...identity, source_epoch: epoch } })); } }, () => Date.parse(at));
    await observer.start(); event('disconnected');
    expect(observer.read()).toMatchObject({ observed_at: at, status: 'unavailable' }); expect(observer.read().badges[0].freshness).toBe('disconnected');
    event('reconnect'); await observer.refresh(); expect(observer.read().source_epoch).toBe(1);
    event('events_lost'); await observer.refresh(); expect(observer.read().source_epoch).toBe(2); observer.stop();
  });

  test('conflicting revision stays unclaimed until a higher revision', async () => {
    let observations = [observation(), observation({ state: 'idle' })];
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() { return { bindings: [identity], observations }; } }, () => Date.parse(at));
    await observer.start(); expect(observer.read().badges).toEqual([]);
    observations = [observation()]; await observer.refresh(); expect(observer.read().badges).toEqual([]);
    observations = [observation({ revision: 2 })]; await observer.refresh(); expect(observer.read().badges[0].state).toBe('working'); observer.stop();
  });

  test('identity key permutations across snapshots do not create a persistent conflict', async () => {
    let current = observation();
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() { return snapshot(current); } }, () => Date.parse(at));
    await observer.start(); current = observation({ identity: Object.fromEntries(Object.entries(identity).reverse()) as unknown as RuntimeIdentity });
    await observer.refresh(); expect(observer.read().badges).toHaveLength(1); expect(observer.read().unclaimed).toBe(0);
    current = { ...current, state: 'idle' }; await observer.refresh(); expect(observer.read().badges).toEqual([]);
    current = { ...current, revision: 2 }; await observer.refresh(); expect(observer.read().badges[0].state).toBe('idle'); observer.stop();
  });

  test('late pre-reconnect responses cannot replace the new epoch snapshot', async () => {
    const old = deferred<RuntimeSnapshot>(); let calls = 0;
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, snapshot(epoch) {
      calls++; return calls === 1 ? old.promise : Promise.resolve(snapshot(observation({ identity: { ...identity, source_epoch: epoch } })));
    } }, () => Date.parse(at));
    const start = observer.start(); await Promise.resolve(); observer.invalidate('reconnect');
    old.resolve(snapshot(observation({ state: 'idle' }))); await start;
    expect(observer.read()).toMatchObject({ source_epoch: 1, status: 'ready' }); expect(observer.read().badges[0].state).toBe('working'); observer.stop();
  });

  test('event storms and subscription failures fail closed without publishing unstable observations', async () => {
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() {
      observer.invalidate('updated'); return snapshot();
    } }, () => Date.parse(at));
    await observer.start(); expect(observer.read().status).toBe('unavailable'); observer.stop();
    const failed = createRuntimeStatusObserver({ async subscribe() { throw new Error('fixture'); }, async snapshot() { throw new Error('must not read'); } });
    await failed.start(); expect(failed.read()).toEqual(unavailableRuntimeOverlay());
  });

  test('stop while subscribe is pending closes the late subscription and ignores its callbacks', async () => {
    const subscription = deferred<() => void>(); let invalidate!: (event: RuntimeInvalidation) => void, closes = 0, snapshots = 0;
    const observer = createRuntimeStatusObserver({ subscribe(callback) { invalidate = callback; return subscription.promise; },
      async snapshot() { snapshots++; return snapshot(); } });
    const start = observer.start(); observer.stop(); const stopped = observer.read();
    subscription.resolve(() => { closes++; }); await start;
    expect(closes).toBe(1); expect(snapshots).toBe(0);
    for (const event of ['updated','reconnect','events_lost','disconnected'] as const) invalidate(event);
    await Promise.resolve(); expect(observer.read()).toEqual(stopped); expect(snapshots).toBe(0);
  });

  test('restart owns a new generation; late old subscription cannot overwrite or close the new one', async () => {
    const first = deferred<() => void>(), second = deferred<() => void>();
    const callbacks: ((event: RuntimeInvalidation) => void)[] = []; let firstCloses = 0, secondCloses = 0, snapshots = 0;
    const observer = createRuntimeStatusObserver({ subscribe(callback) { callbacks.push(callback); return callbacks.length === 1 ? first.promise : second.promise; },
      async snapshot(epoch) { snapshots++; return snapshot(observation({ identity: { ...identity, source_epoch: epoch } })); } }, () => Date.parse(at));
    const oldStart = observer.start(); observer.stop(); const newStart = observer.start();
    second.resolve(() => { secondCloses++; }); await newStart; const current = observer.read();
    expect(current.source_epoch).toBe(1); expect(current.badges[0].state).toBe('working'); expect(snapshots).toBe(1);
    first.resolve(() => { firstCloses++; }); await oldStart;
    callbacks[0]('events_lost'); callbacks[0]('disconnected');
    callbacks[0]({ type: 'failure', error: new HcVersionMismatchError(versionCheck()) }); await Promise.resolve();
    expect(observer.read()).toEqual(current); expect(firstCloses).toBe(1); expect(secondCloses).toBe(0); expect(snapshots).toBe(1);
    callbacks[1]('updated'); await observer.refresh(); expect(snapshots).toBe(2);
    observer.stop(); expect(secondCloses).toBe(1);
  });

  test('old snapshot completion after restart cannot alter the new generation cache or pending fence', async () => {
    const oldRead = deferred<RuntimeSnapshot>(); let reads = 0;
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, snapshot(epoch) {
      reads++; return reads === 1 ? oldRead.promise : Promise.resolve(snapshot(observation({ identity: { ...identity, source_epoch: epoch } })));
    } }, () => Date.parse(at));
    const first = observer.start(); await Promise.resolve(); observer.stop(); await observer.start(); const current = observer.read();
    oldRead.resolve(snapshot(observation({ state: 'idle' }))); await first;
    expect(observer.read()).toEqual(current); expect(reads).toBe(2); observer.stop();
  });

  test('stopped observer rejects a slow response; untrusted caller mutations cannot alter cached identity', async () => {
    let slow = false; const response = deferred<RuntimeSnapshot>();
    const input = snapshot({ ...observation(), identity: { ...identity } });
    const observer = createRuntimeStatusObserver({ async subscribe() { return () => {}; }, async snapshot() { return slow ? response.promise : input; } }, () => Date.parse(at));
    await observer.start(); input.bindings[0].task = 'caller-mutated';
    expect(observer.read().badges[0].identity.task).toBe('task-1');
    slow = true; const refresh = observer.refresh(); observer.stop(); response.resolve(snapshot()); await refresh;
    expect(observer.read().status).toBe('unavailable'); expect(observer.read().badges[0].freshness).toBe('disconnected');
  });
});

test.skipIf(process.platform === 'win32')('runtime service retains a core-below-pin reason without probing on reads', async () => {
  const f = fakeHc('rh-runtime-reason'), configPath = join(f.root, 'runtime.json');
  let service: Awaited<ReturnType<typeof startRuntimeService>> | null = null;
  try {
    f.setVersion('0.1.15');
    writeFileSync(configPath, JSON.stringify({ protocol: 'repo-harness.runtime-config.v2', kind: 'herdr-core', source_host: 'fixture', deadline_ms: 2000 }));
    service = await startRuntimeService(configPath, f.env);
    expect(service.read()).toEqual(unavailableRuntimeOverlay(0, versionReason()));
    const result = service.read(); (result.reason as { expected: { min_version: string } }).expected.min_version = 'caller-mutated';
    const statusCalls = () => f.argv().filter(line => line.startsWith('server status')).length;
    expect(service.read().reason).toEqual(versionReason()); expect(statusCalls()).toBe(1);
    await service.refresh();
    expect(service.read()).toEqual(unavailableRuntimeOverlay(0, versionReason())); expect(statusCalls()).toBe(2);
    // The core was below the pin, so no terminal stream was opened.
    expect(f.argv().some(line => line.startsWith('events'))).toBe(false);
  } finally { service?.close(); f.cleanup(); }
});

test('GET and HEAD use only the injected cache; no subprocess or canonical state mutation', async () => {
  const overlay = project([observation()]), before = JSON.stringify(overlay);
  const server = await startOperatorServer({ port: 0, read_runtime_status: () => overlay });
  const spies = [spyOn(childProcess, 'spawn'), spyOn(childProcess, 'spawnSync'), spyOn(childProcess, 'execFile'), spyOn(childProcess, 'execFileSync')];
  try {
    const response = await fetch(`${server.url}/api/v1/runtime/status`); expect(response.status).toBe(200);
    expect(await response.json()).toEqual(overlay);
    const head = await fetch(`${server.url}/api/v1/runtime/status`, { method: 'HEAD' }); expect(head.status).toBe(200); expect(await head.text()).toBe('');
    expect((await fetch(`${server.url}/api/v1/runtime/status?host=fixture`)).status).toBe(400);
    expect((await fetch(`${server.url}/api/v1/runtime/status`, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
    const pipeline = await fetch(`${server.url}/api/v1/pipelines`);
    expect(pipeline.status).toBe(404);
    expect(await pipeline.json()).toMatchObject({ error: { code: 'not_found' } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(overlay)).toBe(before);
  } finally { for (const spy of spies) spy.mockRestore(); await server.close(); }
  const defaultServer = await startOperatorServer({ port: 0 });
  try { expect(await (await fetch(`${defaultServer.url}/api/v1/runtime/status`)).json()).toEqual(unavailableRuntimeOverlay()); }
  finally { await defaultServer.close(); }
});

describe('configured synthetic source adapter', () => {
  function fixture() {
    const config: ConfiguredRuntimeSource = {
      source_host: identity.source_host, deadline_ms: 1000,
      bindings: async epoch => [{ ...identity, source_epoch: epoch }],
      transport: {
        capabilities: async () => ({ protocol: RUNTIME_SOURCE_PROTOCOL, source_host: identity.source_host, hc_core: identity.hc_core, agent_status: true }),
        subscribe: async () => () => {},
        snapshot: async () => ({ protocol: 'repo-harness.runtime-source.snapshot.v2', source_host: identity.source_host,
          hc_core: identity.hc_core, terminals: [terminal] }),
      },
    };
    return config;
  }

  test('configures explicit capabilities before subscription, binds structured terminals and counts unbound terminals', async () => {
    const config = fixture(), calls: string[] = [];
    let callback!: (event: string) => void, closed = false;
    const cap = config.transport.capabilities, frame = config.transport.snapshot;
    config.transport.capabilities = async signal => { calls.push('capabilities'); return cap(signal); };
    config.transport.subscribe = async (events, cb) => { expect(events).toEqual(RUNTIME_SOURCE_EVENTS); calls.push('subscribe'); callback = cb; return () => { closed = true; }; };
    config.bindings = async epoch => { calls.push('bindings'); return [{ ...identity, source_epoch: epoch }]; };
    config.transport.snapshot = async signal => { calls.push('snapshot'); return { ...await frame(signal) as object, terminals: [terminal, { ...terminal, terminal_id: 't1b' }] }; };
    const source = await configureRuntimeSource(config), observer = createRuntimeStatusObserver(source, () => Date.parse(at));
    expect(calls).toEqual(['capabilities']); await observer.start();
    expect(calls).toEqual(['capabilities','subscribe','bindings','snapshot','bindings']);
    expect(observer.read().unclaimed).toBe(1); expect(observer.read().badges[0].state).toBe('working');
    const before = calls.length; callback('unrelated-event'); await Promise.resolve(); expect(calls.length).toBe(before);
    callback('terminal.changed'); await observer.refresh(); expect(calls.length).toBeGreaterThan(before);
    observer.stop(); expect(closed).toBe(true);
  });

  test('fails closed for unsupported capabilities, conflicting source identity and oversized payloads', async () => {
    for (const changes of [{ source_host: 'different-host' }, { hc_core: '/private/core' }, { agent_status: false }, { unknown: true }]) {
      const config = fixture(), cap = config.transport.capabilities;
      config.transport.capabilities = async signal => ({ ...await cap(signal) as object, ...changes });
      await expect(configureRuntimeSource(config)).rejects.toThrow();
    }
    const config = fixture(), frame = config.transport.snapshot;
    config.transport.snapshot = async signal => ({ ...await frame(signal) as object, terminals: [{ ...terminal, text: 'x'.repeat(1024 * 1024) }] });
    const source = await configureRuntimeSource(config); await expect(source.snapshot(0)).rejects.toThrow('runtime_source_limit');
    config.transport.snapshot = async signal => ({ ...await frame(signal) as object, hc_core: 'core-2' });
    await expect(source.snapshot(0)).rejects.toThrow('runtime_source_identity');
  });

  test('requires complete bindings for the requested epoch and refuses a switch during snapshot read', async () => {
    const config = fixture(); let reads = 0;
    config.bindings = async () => [{ ...identity, request_id: ++reads === 1 ? 'request-1' : 'request-2' }];
    const source = await configureRuntimeSource(config);
    await expect(source.snapshot(0)).rejects.toThrow('runtime_binding_changed');
    config.bindings = async () => [identity]; await expect(source.snapshot(1)).rejects.toThrow('runtime_binding_identity');
    config.bindings = async () => [{ ...identity, generation: undefined } as unknown as RuntimeIdentity];
    const missingBinding = await configureRuntimeSource(config);
    await expect(missingBinding.snapshot(0)).rejects.toThrow('runtime_identity_invalid');
  });

  test('capability deadlines abort and late subscription completion closes its resource', async () => {
    const config = fixture(); config.deadline_ms = 1; let aborted = false;
    config.transport.capabilities = signal => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); });
    await expect(configureRuntimeSource(config)).rejects.toThrow('runtime_source_timeout'); expect(aborted).toBe(true);
    const late = fixture(); late.deadline_ms = 1; const subscription = deferred<() => void>(); let closed = false;
    late.transport.subscribe = async () => subscription.promise;
    const source = await configureRuntimeSource(late);
    await expect(source.subscribe(() => {})).rejects.toThrow('runtime_source_timeout');
    subscription.resolve(() => { closed = true; }); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(closed).toBe(true);
  });

  test('configured observation starts outside GET; HTTP cache reads do not call transport or binding producer', async () => {
    const config = fixture(); let calls = 0;
    const frame = config.transport.snapshot;
    config.transport.snapshot = async signal => { calls++; return frame(signal); };
    const source = await configureRuntimeSource(config), observer = createRuntimeStatusObserver(source, () => Date.parse(at));
    await observer.start(); const before = calls;
    const server = await startOperatorServer({ port: 0, read_runtime_status: observer.read });
    try {
      const response = await fetch(`${server.url}/api/v1/runtime/status`);
      expect((await response.json()).badges[0].state).toBe('working'); expect(calls).toBe(before);
    } finally { await server.close(); observer.stop(); }
  });
});

describe('runtime config v2 and retirement guards', () => {
  test('config v2 accepts only closed herdr-core configs and rejects non-empty native_sources overlays', () => {
    const herdr: HerdrCoreRuntimeConfig = { protocol: 'repo-harness.runtime-config.v2', kind: 'herdr-core', source_host: 'host', deadline_ms: 1000 };
    expect(decodeRuntimeConfig(herdr)).toEqual(herdr);
    for (const invalid of [
      { ...herdr, protocol: 'repo-harness.runtime-config.v1' },
      { ...herdr, protocol: 'repo-harness.herdr-runtime-config.v1' },
      { ...herdr, deadline_ms: 0 },
      { ...herdr, deadline_ms: 10_001 },
      { ...herdr, herdr_session: 'session' },
      { ...herdr, socket_path: '/tmp/herdr.sock' },
      { ...herdr, sources: [{ source_id: 'source-1', provider: 'codex', snapshot_path: '/tmp/explicit-native.json' }] },
    ]) expect(() => decodeRuntimeConfig(invalid)).toThrow('runtime_config_invalid');

    const overlay = project([observation()]);
    expect(decodeRuntimeOverlay(overlay)).toEqual(overlay);
    for (const invalid of [
      { ...overlay, projection_version: 'repo-harness.runtime-overlay.v3' },
      { ...overlay, native_sources: [{ source_id: 'source-1', provider: 'pi' }] },
    ]) expect(() => decodeRuntimeOverlay(invalid)).toThrow('runtime_overlay_invalid');
  });

  test('a classic Herdr config gives an explicit config repair error', () => {
    const config = { protocol: 'repo-harness.runtime-config.v2', kind: 'herdr', source_host: 'host', herdr_session: 'session', socket_path: '/tmp/explicit-herdr.sock', deadline_ms: 1000 };
    for (const fields of [{}, { bindings_path: '/tmp/bindings.json', pipeline_snapshot: '/tmp/snapshot.json' }]) {
      expect(() => decodeRuntimeConfig({ ...config, ...fields })).toThrow('runtime_config_classic_herdr_retired');
    }
  });

  test('a retired native capture config fails closed with a repair message naming herdr-core', async () => {
    const config = {
      protocol: 'repo-harness.runtime-config.v2',
      kind: 'native',
      sources: [{ source_id: 'local-pi', provider: 'pi', snapshot_path: '/tmp/pi-capture.json' }],
    };
    expect(() => decodeRuntimeConfig(config)).toThrow(/runtime_config_native_capture_retired.*herdr-core/);
    const root = mkdtempSync(join(tmpdir(), 'rh-native-retired-'));
    const configPath = join(root, 'runtime.json');
    try {
      writeFileSync(configPath, JSON.stringify(config));
      await expect(startRuntimeService(configPath)).rejects.toThrow(/runtime_config_native_capture_retired.*herdr-core/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('default runtime service connects to herdr-core without a config file', async () => {
    const f = fakeHc('rh-runtime-default');
    f.setSnapshot(2, [{ address: 't12', name: 'task-1', status: { state: 'working' } }]);
    let service: Awaited<ReturnType<typeof startDefaultRuntimeService>> | null = null;
    try {
      service = await startDefaultRuntimeService(f.env);
      expect(service.read()).toMatchObject({
        projection_version: 'repo-harness.runtime-overlay.v7',
        status: 'ready',
        reason: null,
        unclaimed: 1,
        badges: [],
        native_sources: [],
      });
    } finally {
      service?.close();
      f.cleanup();
    }
  });
});
