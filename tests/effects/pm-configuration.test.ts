import { applyPmDefaultBrain } from '../../src/effects/operator/pm-default-brain-route';
import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { randomUUID } from 'node:crypto';
import { automaticPmBrain, pmConfigurationPath, decodePmConfigurationView, decodePmConfigurationResult, decodePmConfigurationDiscovery } from '../../src/core/operator/pm-configuration';
import { startOperatorServer } from '../../src/effects/operator/server';
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLocalPmRepositoryId, localProjectPmId, decodeProjectPmSettingsRequest } from '../../src/core/board/pm-configuration';
import { applyProjectPmSettings, readProjectPmSettings, observeProjectPmSettings, type PmConfigurationError } from '../../src/effects/board/pm-configuration';
import { createPmDisplayScopeReader, createPmWakeScopeReader, verifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import { MailboxStore } from '../../src/effects/board/mailbox-store';
import { decodePmThreadView, decodePmInputReceipt } from '../../src/core/board/pm-input-result';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { hostConfigRepositoryKey } from '../../src/effects/git/repository-identity';
import { resolveGitCommonDirectory } from '../../src/effects/git/common-directory';
import { migrateOwnerRegistrations, registerRepoHarnessRepo, repoHarnessRepoIdFor, setRepoHarnessAccessMode } from '../../src/effects/repo-registry';
import { repoHarnessHome } from '../../src/effects/repo-harness-home';

const signals = () => new AbortController().signal;
const brains = [{ harness: 'pi', model: 'fixture/model' }, { harness: 'future-runtime', model: 'model-2' }];
const otherBrains = [...brains].reverse();
const raw = '{\r\n  "retention" : {"days":90, "rate":0.00},\r\n  "local": {"mode":"preserve"}\r\n}\r\n';

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pm-config-')));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.REPO_HARNESS_HOME;
  activateFreshAuditFixture(env);
  const path = join(home, 'project');
  mkdirSync(path);
  gitExecFileSync(['init', '-q', path], { env });
  gitExecFileSync(['-C', path, 'remote', 'add', 'origin', 'https://github.com/example/pm.git'], { env });
  mkdirSync(join(path, '.ai', 'harness'), { recursive: true });
  writeFileSync(join(path, '.ai', 'harness', 'policy.json'), JSON.stringify({ version: 1 }));
  expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);
  const registration = repoHarnessRepoIdFor(path);
  const repoKey = hostConfigRepositoryKey(resolveGitCommonDirectory(path, undefined, undefined, env));
  const dir = join(repoHarnessHome(env), 'repos', repoKey);
  const file = join(dir, 'config.json');
  const provider = join(home, 'metadata.json'), calls = join(home, 'calls');
  writeFileSync(provider, JSON.stringify({ id: 101, full_name: 'example/pm', default_branch: 'main' }));
  writeFileSync(calls, '');
  env.REPO_HARNESS_GH_BIN = join(home, 'gh');
  writeFileSync(env.REPO_HARNESS_GH_BIN, `#!${process.execPath}\nconst fs=require('fs');
const meta=JSON.parse(fs.readFileSync(${JSON.stringify(provider)})); if(process.argv.slice(2).join(' ')!=='api --hostname github.com repos/'+meta.full_name||process.env.GH_REPO)process.exit(1);
fs.appendFileSync(${JSON.stringify(calls)}, 'read\\n'); process.stdout.write(JSON.stringify(meta));\n`, { mode: 0o755 });
  env.GH_REPO = 'example/foreign';
  const read = () => readProjectPmSettings(registration, env, signals());
  const apply = (request: Parameters<typeof applyProjectPmSettings>[1], authority?: Parameters<typeof applyProjectPmSettings>[4]) =>
    applyProjectPmSettings(registration, request, env, signals(), authority);
  return { home, env, path, registration, dir, file, provider, calls, read, apply, close: () => rmSync(home, { recursive: true, force: true }) };
}
const expectCode = async (work: Promise<unknown>, code: PmConfigurationError['code']) => {
  try { await work; throw new Error('expected typed refusal'); }
  catch (error) { expect((error as PmConfigurationError).code).toBe(code); }
};

for (const migrated of [false,true]) test.skipIf(process.platform === 'win32')(`explicit local-only PM config and durable typed conversation bind a real registered checkout without origin or gh login (existing owner migration=${migrated})`, async () => {
  const f = fixture();
  const store = new MailboxStore(':memory:');
  try {
    gitExecFileSync(['-C', f.path, 'remote', 'remove', 'origin'], { env: f.env });
    if (migrated) {
      // Present-day v1 registration created under the old implicit default.
      // No new user permission, provider login, extra schema or legacy runtime.
      expect(setRepoHarnessAccessMode(f.path, 'read_only', { env: f.env }).registered).toBe(true);
      expect(migrateOwnerRegistrations({ env: f.env })).toEqual([f.registration]);
      expect(migrateOwnerRegistrations({ env: f.env })).toEqual([]);
    }
    await expectCode(f.read(), 'project_unverified');
    expect(readFileSync(f.calls, 'utf8')).toBe('');
    const initial = await readProjectPmSettings(f.registration, f.env, signals(), true);
    expect(initial.github).toBeNull();
    expect(isLocalPmRepositoryId(initial.repository_id)).toBe(true);
    expect(initial.pm).toBeNull();
    expect(decodePmConfigurationView(initial, f.registration)).toEqual(initial);
    const config = await f.apply({ expected_revision: initial.config_revision, brains, local_only: true });
    expect(config.pm).toMatchObject({ kind: 'local', repository: null, repository_database_id: null,
      local_repository_id: initial.repository_id, pm_id: localProjectPmId(initial.repository_id), brains });
    expect(decodePmConfigurationResult(config, f.registration)).toEqual(config);
    expect((await f.read()).pm).toEqual(config.pm); // no flag on normal resume
    const verified = await verifiedPmInputScope(f.registration, f.env, signals());
    expect(verified?.kind).toBe('local');
    expect(verified?.github).toBeNull();
    expect(verified?.scope.repository_id).toBe(initial.repository_id);
    const id = randomUUID(), payload = JSON.stringify({ quotes: [], text: 'local owner discussion' });
    const accepted = verified?.withCurrent(scope => store.acceptPmInput(scope, id, payload, new Date().toISOString()));
    expect(decodePmInputReceipt(accepted)).toMatchObject({ repository_id: initial.repository_id, state: 'queued', request_id: id });
    const visible = await createPmDisplayScopeReader(f.env)(f.registration,signals(),scope=>store.readPmThread(scope,null,f.registration));
    expect(decodePmThreadView(visible)?.entries[0]?.prompt).toBe('local owner discussion');
    expect(await createPmWakeScopeReader(f.env)(f.registration,signals(),()=>true)).toBeNull();
    await expectCode(f.apply({ expected_revision: config.config_revision, local_only: true, brains: [{...brains[0]!,approvals:'host'}] }), 'invalid_request');
    // Adding a remote never silently migrates a local identity or authorizes provider tools.
    gitExecFileSync(['-C', f.path, 'remote', 'add', 'origin', 'https://github.com/example/pm.git'], { env: f.env });
    expect((await verifiedPmInputScope(f.registration, f.env, signals()))?.kind).toBe('local');
    expect(readFileSync(f.calls, 'utf8')).toBe('');
    // Same pathname replacement is a different local identity, not the prior conversation.
    renameSync(join(f.path,'.git'),join(f.home,'prior-dot-git'));
    gitExecFileSync(['init','-q',f.path],{env:f.env});
    expect(verified?.withCurrent(()=>true)).toBeNull();
    expect(await verifiedPmInputScope(f.registration,f.env,signals())).toBeNull();
    await expectCode(f.read(),'config_binding_mismatch');
  } finally { store.close(); f.close(); }
});

test.skipIf(process.platform === 'win32')('an existing GitHub PM cannot be silently converted to local-only on a provider outage', async () => {
  const f = fixture();
  try {
    const initial = await f.read();
    const configured = await f.apply({ expected_revision: initial.config_revision, brains });
    const bytes = readFileSync(f.file,'utf8');
    gitExecFileSync(['-C',f.path,'remote','remove','origin'],{env:f.env});
    await expectCode(readProjectPmSettings(f.registration,f.env,signals(),true),'config_binding_mismatch');
    await expectCode(f.apply({ expected_revision: configured.config_revision, local_only:true, brains }), 'config_binding_mismatch');
    expect(await verifiedPmInputScope(f.registration,f.env,signals())).toBeNull();
    expect(readFileSync(f.file,'utf8')).toBe(bytes);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('owner creates and edits one stable PM bound from exact provider without entering identity; unrelated bytes preserved', async () => {
  const f = fixture();
  try {
    const initial = await f.read();
    expect(initial).toMatchObject({ registration_id: f.registration, repository_id: '101', github: 'example/pm', pm_config_revision: null, pm: null });
    expect(initial.config_revision).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(existsSync(f.file)).toBe(false);
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(f.file, raw);
    const created = await f.apply({ expected_revision: initial.config_revision, brains, bot_id: 'owner-bot' });
    expect(created).toMatchObject({ changed: true, repository_id: '101', pm: { repository: 'example/pm', repository_database_id: 101, pm_id: 'pm-101', bot_id: 'owner-bot', brains } });
    const bytes = readFileSync(f.file, 'utf8');
    expect(bytes).toContain('"retention" : {"days":90, "rate":0.00}');
    expect(bytes).toContain('"local": {"mode":"preserve"}');
    expect(bytes.endsWith('\r\n')).toBe(true);
    const scope = await verifiedPmInputScope(f.registration, f.env, signals());
    if (created.pm_config_revision === null) throw new Error('runtime PM revision missing');
    expect(scope?.scope.config_revision).toBe(created.pm_config_revision);
    expect(created.config_revision).not.toBe(created.pm_config_revision);
    expect(scope?.brains).toEqual(brains);
    const unchanged = await f.apply({ expected_revision: created.config_revision, brains });
    expect(unchanged.changed).toBe(false);
    expect(readFileSync(f.file, 'utf8')).toBe(bytes);
    const edited = await f.apply({ expected_revision: created.config_revision, brains: otherBrains });
    expect(edited.changed).toBe(true);
    expect(edited.config_revision).not.toBe(created.config_revision);
    expect(edited.pm).toMatchObject({ pm_id: 'pm-101', bot_id: 'owner-bot', brains: otherBrains });
    expect(scope?.withCurrent(() => 'stale')).toBeNull();
    expect((await f.read()).config_revision).toBe(edited.config_revision);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('concurrent stale revisions cannot overwrite the winning edit; prior explicit identity is kept', async () => {
  const f = fixture();
  try {
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(f.file, JSON.stringify({ local: { keep: true }, pm: { pm_id: 'manual-pm', bot_id: 'manual-bot', repository: 'example/pm', repository_database_id: 101, brains } }));
    const before = await f.read();
    const [a, b] = await Promise.allSettled([
      f.apply({ expected_revision: before.config_revision, brains: otherBrains }, { knownPmId: () => 'manual-pm' }),
      f.apply({ expected_revision: before.config_revision, brains: [{ harness: 'pi', model: 'fixture/third' }] }, { knownPmId: () => 'manual-pm' }),
    ]);
    const settled = [a,b];
    expect(settled.filter(each => each.status === 'fulfilled')).toHaveLength(1);
    const failed = settled.find(each => each.status === 'rejected');
    expect(failed?.status === 'rejected' && failed.reason.code).toBe('revision_conflict');
    const winner = settled.find(each => each.status === 'fulfilled');
    if (winner?.status !== 'fulfilled') throw new Error('expected exact winning receipt');
    expect((await f.read()).config_revision).toBe(winner.value.config_revision);
    expect((await f.read()).pm).toMatchObject({ pm_id: 'manual-pm', bot_id: 'manual-bot' });
    expect(JSON.parse(readFileSync(f.file, 'utf8')).local).toEqual({ keep: true });
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('same-repo known PM conflict, foreign provider identity, changed origin and seat authorization refuse without rewriting', async () => {
  const f = fixture();
  try {
    const initial = await f.read();
    await expectCode(f.apply({ expected_revision: initial.config_revision, brains }, { knownPmId: id => { expect(id).toBe('101'); return 'other-pm'; } }), 'pm_identity_conflict');
    expect(existsSync(f.file)).toBe(false);
    const created = await f.apply({ expected_revision: initial.config_revision, brains });
    const before = readFileSync(f.file);
    writeFileSync(f.provider, JSON.stringify({ id: 999, full_name: 'example/pm', default_branch: 'main' }));
    await expectCode(f.apply({ expected_revision: created.config_revision, brains: otherBrains }), 'config_binding_mismatch');
    expect(await verifiedPmInputScope(f.registration, f.env, signals())).toBeNull();
    writeFileSync(f.provider, JSON.stringify({ id: 101, full_name: 'example/pm', default_branch: 'main' }));
    gitExecFileSync(['-C', f.path, 'remote', 'set-url', 'origin', 'https://github.com/example/foreign.git'], { env: f.env });
    const priorCalls = readFileSync(f.calls, 'utf8');
    await expectCode(f.apply({ expected_revision: created.config_revision, brains: otherBrains }), 'config_binding_mismatch');
    expect(await verifiedPmInputScope(f.registration, f.env, signals())).toBeNull();
    expect(readFileSync(f.calls, 'utf8')).toBe(priorCalls);
    gitExecFileSync(['-C', f.path, 'remote', 'set-url', 'origin', 'https://github.com/example/pm.git'], { env: f.env });
    const calls = readFileSync(f.calls, 'utf8');
    await expectCode(applyProjectPmSettings(f.registration, { expected_revision: created.config_revision, brains: otherBrains }, { ...f.env, REPO_HARNESS_SEAT: 'worker-a' }, signals()), 'owner_required');
    expect(readFileSync(f.calls, 'utf8')).toBe(calls);
    setRepoHarnessAccessMode(f.path, 'read_only', { env: f.env });
    await expectCode(f.apply({ expected_revision: created.config_revision, brains: otherBrains }), 'project_unverified');
    expect(readFileSync(f.file)).toEqual(before);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('a manual concurrent edit or origin change immediately before rename is never overwritten', async () => {
  const f = fixture();
  try {
    const initial = await f.read();
    const created = await f.apply({ expected_revision: initial.config_revision, brains });
    const before = readFileSync(f.file, 'utf8');
    let changed = '';
    await expectCode(f.apply({ expected_revision: created.config_revision, brains: otherBrains }, { knownPmId: () => {
      changed = before.replace(/^\{/, '{"manual":true,');
      writeFileSync(f.file, changed);
      return 'pm-101';
    } }), 'revision_conflict');
    expect(readFileSync(f.file, 'utf8')).toBe(changed);
    await expectCode(f.apply({ expected_revision: created.config_revision, brains: otherBrains }, { knownPmId: () => {
      gitExecFileSync(['-C', f.path, 'remote', 'set-url', 'origin', 'https://github.com/example/foreign.git'], { env: f.env });
      return 'pm-101';
    } }), 'project_unverified');
    expect(readFileSync(f.file, 'utf8')).toBe(changed);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('linked or malformed config never gets silently replaced; native profile and identity are not request fields', async () => {
  const f = fixture();
  try {
    mkdirSync(f.dir, { recursive: true });
    const target = join(f.home, 'outside.json');
    writeFileSync(target, raw);
    symlinkSync(target, f.file);
    await expectCode(f.apply({ expected_revision: 'sha256:' + 'a'.repeat(64), brains }), 'config_is_link');
    expect(readFileSync(target, 'utf8')).toBe(raw);
    rmSync(f.file);
    writeFileSync(f.file, '{"pm":null,"pm":null,"local":true}');
    await expectCode(f.apply({ expected_revision: 'sha256:' + 'a'.repeat(64), brains }), 'config_invalid');
    expect(readFileSync(f.file, 'utf8')).toBe('{"pm":null,"pm":null,"local":true}');
    expect(decodeProjectPmSettingsRequest({ expected_revision: 'sha256:' + 'a'.repeat(64), brains, pm_id: 'other-pm' })).toBeNull();
    expect(decodeProjectPmSettingsRequest({ expected_revision: 'sha256:' + 'a'.repeat(64), brains, nativePermissions: 'unrestricted' })).toBeNull();
    expect(decodeProjectPmSettingsRequest({ expected_revision: 'sha256:' + 'a'.repeat(64), brains: [brains[0], brains[0]] })).toBeNull();
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('unconfigured revision is bound to the observed project even before a PM exists', async () => {
  const f = fixture();
  try {
    const original = await f.read();
    expect(original.pm).toBeNull();
    gitExecFileSync(['-C', f.path, 'remote', 'set-url', 'origin', 'https://github.com/example/foreign.git'], { env: f.env });
    writeFileSync(f.provider, JSON.stringify({ id: 202, full_name: 'example/foreign', default_branch: 'main' }));
    const repurposed = await f.read();
    expect(repurposed.pm).toBeNull();
    expect(repurposed.config_revision).not.toBe(original.config_revision);
    await expectCode(f.apply({ expected_revision: original.config_revision, brains }), 'revision_conflict');
    expect(existsSync(f.file)).toBe(false);
    writeFileSync(f.provider, JSON.stringify({ id: 303, full_name: 'example/foreign', default_branch: 'main' }));
    await expectCode(f.apply({ expected_revision: repurposed.config_revision, brains }), 'revision_conflict');
    expect(existsSync(f.file)).toBe(false);
    const fresh = await f.read();
    expect(await f.apply({ expected_revision: fresh.config_revision, brains })).toMatchObject({ pm: { repository_database_id: 303, pm_id: 'pm-303' } });
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('identical configured PM sections keep the same runtime revision but never authorize another checkout edit', async () => {
  const f = fixture();
  try {
    const original = await f.read();
    const created = await f.apply({ expected_revision: original.config_revision, brains });
    const bytes = readFileSync(f.file);
    const path = join(f.home, 'second-clone');
    mkdirSync(path);
    gitExecFileSync(['init', '-q', path], { env: f.env });
    gitExecFileSync(['-C', path, 'remote', 'add', 'origin', 'https://github.com/example/pm.git'], { env: f.env });
    mkdirSync(join(path, '.ai', 'harness'), { recursive: true });
    writeFileSync(join(path, '.ai', 'harness', 'policy.json'), JSON.stringify({ version: 1 }));
    expect(registerRepoHarnessRepo(path, 'manual', { env: f.env }).registered).toBe(true);
    expect(setRepoHarnessAccessMode(path, 'read_write', { env: f.env }).registered).toBe(true);
    const registration = repoHarnessRepoIdFor(path);
    const key = hostConfigRepositoryKey(resolveGitCommonDirectory(path, undefined, undefined, f.env));
    const dir = join(repoHarnessHome(f.env), 'repos', key);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'config.json');
    writeFileSync(file, bytes);
    const second = await readProjectPmSettings(registration, f.env, signals());
    expect(second.pm_config_revision).toBe(created.pm_config_revision);
    expect(second.config_revision).not.toBe(created.config_revision);
    await expectCode(applyProjectPmSettings(registration, { expected_revision: created.config_revision, brains: otherBrains }, f.env, signals()), 'revision_conflict');
    expect(readFileSync(file)).toEqual(bytes);
    const changed = await applyProjectPmSettings(registration, { expected_revision: second.config_revision, brains: otherBrains }, f.env, signals(),
      { knownPmId: () => 'pm-101' });
    expect(changed.pm?.pm_id).toBe('pm-101');
    expect(changed.pm_config_revision).not.toBe(created.pm_config_revision);
    expect(readFileSync(f.file)).toEqual(bytes);
  } finally { f.close(); }
});

test.skipIf(process.platform === 'win32')('native PM settings channel verifies owner token, exact selected clone, CAS and audited replay', async () => {
  const f = fixture();
  const server = await startOperatorServer({ host: '127.0.0.1', port: 0, env: f.env });
  try {
    const path = pmConfigurationPath(f.registration);
    const post = (suffix: string, body: unknown, headers: Record<string,string> = {}) => fetch(server.url + path + suffix, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-repo-harness-write-token': server.write_token, ...headers }, body: JSON.stringify(body),
    });
    expect((await fetch(server.url + path + '/read')).status).toBe(405);
    expect((await post('/read', {}, {'x-repo-harness-write-token':'wrong'})).status).toBe(403);
    expect((await post('/read', {}, {origin: server.url})).status).toBe(403);
    expect((await post('/read', {extra:true})).status).toBe(400);
    expect((await post('/read?extra=true', {})).status).toBe(400);
    const read = await post('/read', {});
    expect(read.status).toBe(200);
    const initial = decodePmConfigurationView(await read.json(), f.registration);
    expect(initial.pm).toBeNull();
    expect(existsSync(f.file)).toBe(false);
    const payload = { request_id: randomUUID(), expected_revision: initial.config_revision, brains };
    expect((await post('/apply', payload, {origin: server.url})).status).toBe(403);
    expect((await post('/apply', payload, {'x-repo-harness-write-token':'wrong'})).status).toBe(403);
    expect((await post('/apply', {...payload, permission: 'disabled'})).status).toBe(400);
    expect((await post('/apply?extra=true', payload)).status).toBe(400);
    expect(existsSync(f.file)).toBe(false);
    const applied = await post('/apply', payload);
    expect(applied.status).toBe(200);
    const result = decodePmConfigurationResult(await applied.json(), f.registration);
    expect(result).toMatchObject({changed:true, pm:{pm_id:'pm-101',brains}});
    const saved = readFileSync(f.file,'utf8');
    const replay = await post('/apply',payload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(readFileSync(f.file,'utf8')).toBe(saved);
    expect((await post('/apply',{...payload,request_id:randomUUID()})).status).toBe(409);
    expect((await post('/apply',{...payload,brains:otherBrains})).status).toBe(409);
    const fresh = decodePmConfigurationView(await (await post('/read',{})).json(),f.registration);
    expect(fresh.config_revision).toBe(result.config_revision);
    expect(fresh.pm?.brains).toEqual(brains);
    expect(() => decodePmConfigurationView(fresh,'another-clone')).toThrow();
    expect(() => decodePmConfigurationView({...fresh,config_file:f.file},f.registration)).toThrow();
    expect(JSON.stringify(fresh)).not.toContain(f.home);
  } finally { await server.close(); f.close(); }
});

test.skipIf(process.platform === 'win32')('native local-only setup with a configured origin never requires provider login and binds audited replay to the selected scope', async () => {
  const f = fixture();
  const server = await startOperatorServer({ host: '127.0.0.1', port: 0, env: f.env });
  try {
    const path = pmConfigurationPath(f.registration);
    const post = (suffix: string, body: unknown) => fetch(server.url + path + suffix, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-repo-harness-write-token': server.write_token }, body: JSON.stringify(body),
    });
    // The provider cannot answer, but a local-only selection must not call it at all.
    writeFileSync(f.provider, 'malformed-provider-result');
    const read = await post('/read', {local_only:true});
    expect(read.status).toBe(200);
    const initial = decodePmConfigurationView(await read.json(), f.registration);
    expect(initial.github).toBeNull();
    expect(isLocalPmRepositoryId(initial.repository_id)).toBe(true);
    expect(initial.pm).toBeNull();
    const payload = {request_id:randomUUID(),expected_revision:initial.config_revision,brains,local_only:true};
    const applied = await post('/apply',payload);
    expect(applied.status).toBe(200);
    const result = decodePmConfigurationResult(await applied.json(),f.registration);
    expect(result.pm).toMatchObject({kind:'local',local_repository_id:initial.repository_id});
    const replay=await post('/apply',payload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    const {local_only:_,...providerPayload}=payload;
    expect((await post('/apply',providerPayload)).status).toBe(409);
    const resumed=await post('/read',{});
    expect(resumed.status).toBe(200);
    expect(decodePmConfigurationView(await resumed.json(),f.registration).pm).toEqual(result.pm);
    expect(readFileSync(f.calls,'utf8')).toBe('');
  } finally { await server.close(); f.close(); }
});

test.skipIf(process.platform === 'win32')('connect discovery observes the exact registered checkout and rejects stale config without writing', async () => {
  const f = fixture();
  try {
    const available = [{ harness: 'pi', model: 'fixture/model', preferred: true }];
    const discovery = await observeProjectPmSettings(f.registration, f.env, signals(), async cwd => {
      expect(cwd).toBe(f.path);
      expect(existsSync(f.file)).toBe(false);
      return available;
    });
    const decoded = decodePmConfigurationDiscovery({settings: discovery.settings, choices: discovery.observation, default_brain: null}, f.registration);
    expect(decoded.choices).toEqual(available);
    expect(automaticPmBrain(decoded)).toBeUndefined(); // sole available runtime still needs the owner
    const chosen = {...decoded, default_brain: { harness: 'pi', model: 'fixture/model' }};
    expect(automaticPmBrain(chosen)).toEqual(available[0]);
    expect(automaticPmBrain({...chosen, choices:[...available,{...available[0]!, model:'other', preferred:true}]})).toEqual(available[0]);
    expect(automaticPmBrain({...chosen, choices:[{...available[0]!, model:'other', preferred:true}]})).toBeUndefined();
    expect(() => decodePmConfigurationDiscovery({settings: discovery.settings, choices: [...available,...available], default_brain: null}, f.registration)).toThrow();
    expect(() => decodePmConfigurationDiscovery({settings: discovery.settings, choices: available, default_brain: null}, 'another-project')).toThrow();
    const created = await f.apply({expected_revision: discovery.settings.config_revision, brains: [{harness: 'pi', model: 'fixture/model'}]});
    expect(created.pm?.pm_id).toBe('pm-101');
    expect(automaticPmBrain({...chosen,settings:created})).toBeUndefined();
    const beforeDefaultChange = readFileSync(f.file, 'utf8');
    const laterDefault = { harness: 'pi', model: 'fixture/other' };
    await applyPmDefaultBrain({expected_revision:'absent',brain:laterDefault},f.env,async()=>[{...laterDefault,preferred:true}]);
    expect(readFileSync(f.file,'utf8')).toBe(beforeDefaultChange);
    expect((await f.read()).pm?.brains).toEqual([{harness:'pi',model:'fixture/model'}]);
    await expectCode(observeProjectPmSettings(f.registration, f.env, signals(), async () => {
      const doc = JSON.parse(readFileSync(f.file, 'utf8'));
      doc.pm.brains = [{harness:'pi',model:'fixture/changed'}];
      writeFileSync(f.file, JSON.stringify(doc));
      return available;
    }), 'revision_conflict');
    expect(JSON.parse(readFileSync(f.file, 'utf8')).pm.brains[0].model).toBe('fixture/changed');
  } finally { f.close(); }
});
