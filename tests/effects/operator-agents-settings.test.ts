import { activateFreshAuditFixture } from '../helpers/read-operator-audit';
import { readOperatorAuditRecords } from '../helpers/read-operator-audit';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  decodeAgentsConfig,
  decodeAgentsSettings,
  type AgentRuntimeProbeV1,
  type AgentRuntimesCacheV1,
} from '../../src/core/board/seats-dispatch/agents-settings';
import { decodeSeatOverridesResponse } from '../../src/core/board/seats-dispatch/seat-overrides';
import { ROLE_SEAT_IDS, CURRENT_ROLE_SEAT_IDS, currentSeatsConfig, newWorkerSeat, type RoleSeatId, type CurrentRoleSeatId, type SeatConfigV1, type SeatId, decodeSeatsConfig, decodeSeatsSettings, DEFAULT_SEATS_CONFIG, MODEL_FAMILY_LABELS, type SeatRoutingV1 } from '../../src/core/board/seats-settings';
import { workerSeatId } from '../../src/core/board/worker-seat-id';
import { routeList, workerSeats } from '../helpers/seat-config-fixture';
import { SEAT_POOL_STALE_MS, buildSeatPool, decodeSeatPool, emptySeatPoolProbe } from '../../src/core/board/seats-dispatch/seat-pool';
import { repositoryCreateWriteRoute } from '../../src/effects/operator/repository-open-route';
import { OPERATOR_PROJECT_CREATE_PATH, validLocalProjectName } from '../../src/core/operator/project-create';
import { PM_DEFAULT_BRAIN_PATH, decodePmDefaultBrainDiscovery } from '../../src/core/operator/pm-default-brain';
import { readSeatOverridesSettings, readSeatsSettings, seatOverridesRevokeWriteRoute, seatOverridesWriteRoute, seatsSettingsWriteRoute, SEATS_CONFIGURATION_FAILURES } from '../../src/effects/operator/seats-settings-route';
import { applySeatsSettings, probeAgySeat, readSeatsConfiguration, revokeSeatOverride } from '../../src/effects/board/seats-dispatch/seats-configuration';
import { readAgyInstallation } from '../../src/effects/board/host-catalog-reader';
import { setSeat } from '../../src/cli/commands/seats';
import { agyEnvironment, agyProbeEnv, readAgyCatalogOffThread } from '../../src/effects/board/seats-catalog';
import { buildSeatLaunch } from '../../src/core/board/seats-dispatch/seat-launch';
import { seatAccountQuotas, selectSeatRoute } from '../../src/core/board/seats-dispatch/seat-routing';
import { migrateSeatsConfiguration } from '../../src/effects/board/seats-dispatch/seats-migration';
import { decodeMachineLoadAnswer, decodeMachinesReport, OPERATOR_MACHINES_PATH } from '../../src/core/operator/machines';
import { buildQuotaReport, OPERATOR_QUOTA_PATH, unknownQuotaReading } from '../../src/core/board/seats-dispatch/quota';
import { probeAgentRuntimes, registryRuntimes } from '../../src/effects/setup/agent-runtime-probe';
import { startOperatorServer, type OperatorServerHandle } from '../../src/effects/operator/server';
import { repoHarnessRepoIdFor, canonicalRepoPath, readRepoHarnessRegistryStrictSnapshot } from '../../src/effects/repo-registry';
import { renderGlobalRulesBlock, renderHarnessWorkflowBlock, setReportingLanguage } from '../../src/cli/installer/global-context';
import { createOperatorLanguageSettings } from '../../src/cli/commands/operator-actions';
import { reportingLanguageWriteRoute } from '../../src/effects/operator/language-settings-route';
import { acquireRuntimeTransactionLock, globalRuntimeScope } from '../../src/effects/locking/runtime-transaction-lock';
import { agyCatalogScript, type AgyCatalogFixture } from '../helpers/agy-cli-fixture';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { recordPluginSelection } from '../helpers/install-ownership';
import { releasedRulesBlock } from '../helpers/upgrade-fixtures';

const PROBE: AgentRuntimeProbeV1 = {
  protocol: 1,
  kind: 'agent_runtime_probe',
  collected_at: '2026-10-27T00:00:00.000Z',
  entries: [
    { id: 'claude', group: 'default', installation: { kind: 'available', via: 'executable', version: '2.1.0' } },
    { id: 'codex', group: 'default', installation: { kind: 'available', via: 'executable', version: 'codex-cli 0.164.0' } },
    { id: 'pi', group: 'default', installation: { kind: 'available', via: 'executable', version: '1.10.0' } },
    { id: 'antigravity', group: 'default', installation: { kind: 'not_found' } },
  ],
};

interface Harness {
  readonly server: OperatorServerHandle;
  readonly home: string;
  readonly harnessHome: string;
  readonly configPath: string;
  readonly writeToken: string;
  readonly env: NodeJS.ProcessEnv;
  cache: AgentRuntimesCacheV1;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** HOME and REPO_HARNESS_HOME are separate temporary roots, so each authority is checked at its own place. */
async function startHarness(config?: unknown, readQuota = async (): Promise<unknown> => buildQuotaReport([unknownQuotaReading('claude', 'no capture')], Date.now()), sourceRoot?: string, collectors: Partial<Parameters<typeof startOperatorServer>[0]> = {}): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'repo-harness-agents-home-'));
  const harnessHome = mkdtempSync(join(tmpdir(), 'repo-harness-agents-state-'));
  activateFreshAuditFixture({HOME:home,REPO_HARNESS_HOME:harnessHome});
  const configPath = join(home, '.repo-harness', 'config.json');
  if (config !== undefined) {
    mkdirSync(join(home, '.repo-harness'), { recursive: true });
    writeFileSync(configPath, typeof config === 'string' ? config : `${JSON.stringify(config, null, 2)}\n`);
  }
  const state: { cache: AgentRuntimesCacheV1 } = { cache: { status: 'ready', probe: PROBE } };
  const env: NodeJS.ProcessEnv = { HOME: home, REPO_HARNESS_HOME: harnessHome };
  const server = await startOperatorServer({
    port: 0,
    env,
    language_settings: createOperatorLanguageSettings({ HOME: home, REPO_HARNESS_HOME: harnessHome }, sourceRoot),
    read_agent_runtimes: () => state.cache,
    read_quota: readQuota,
    ...collectors,
  });
  cleanups.push(async () => {
    await server.close();
    for (const path of [home, harnessHome]) rmSync(path, { recursive: true, force: true });
  });
  return Object.defineProperty({ server, home, harnessHome, configPath, writeToken: server.write_token, env } as Harness, 'cache', {
    get: () => state.cache, set: (value: AgentRuntimesCacheV1) => { state.cache = value; },
  });
}

function post(harness: Harness, body: Record<string, unknown>, section: 'agents' | 'seats' = 'agents'): Promise<Response> {
  return fetch(`${harness.server.url}/api/v1/settings/${section}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
    body: JSON.stringify({ request_id: randomUUID(), ...body }),
  });
}

async function settings(harness: Harness): Promise<ReturnType<typeof decodeAgentsSettings>> {
  const response = await fetch(`${harness.server.url}/api/v1/settings/agents`);
  expect(response.status).toBe(200);
  return decodeAgentsSettings(await response.json());
}

const sha256 = (path: string) => `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;

describe('open repository route', () => {
  const open = async (h: Harness, body: object) => {
    const response = await fetch(`${h.server.url}/api/v1/repositories/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': h.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), ...body }),
    });
    return { status: response.status, body: await response.json() };
  };
  const listed = async (h: Harness) => (await (await fetch(`${h.server.url}/api/v1/repositories`)).json()).repositories;
  function folder(h: Harness, name: string, adopted: boolean) {
    const root = join(canonicalRepoPath(h.home), name);
    mkdirSync(join(root, '.ai', 'harness'), { recursive: true });
    if (adopted) writeFileSync(join(root, '.ai', 'harness', 'policy.json'), '{}');
    return root;
  }

  test('POST registers an adopted folder read-only, and a second open keeps the row', async () => {
    const h = await startHarness(undefined, undefined, undefined, {
      docs_collector: true, direction_collector: true, architecture_map_collector: true, on_demand_collectors: true,
    });
    // The first cycles end with an empty registry.
    for (const path of ['board/seats', 'docs/tree', 'direction', 'feature-tree', 'architecture/map']) {
      for (let tries = 0; tries < 100; tries++) {
        if ((await (await fetch(`${h.server.url}/api/v1/repositories/repo_unknown/${path}`)).text()).includes('repository_not_found')) break;
        await Bun.sleep(20);
      }
    }
    const root = folder(h, 'existing', true);
    const registry = join(h.harnessHome, 'registered-repos.json');
    const id = repoHarnessRepoIdFor(root);
    expect(await open(h, { path: root })).toEqual({ status: 200, body: { repository_id: id } });
    expect(await listed(h)).toEqual([{ repository_id: id, display_name: 'existing', access_mode: 'read_only' }]);
    // The board and the collectors read the registry on their own cycles; the new repository must not be refused until then.
    for (const path of ['board/seats', 'board/parents', 'docs/tree', 'direction', 'feature-tree', 'architecture/map']) {
      const response = await fetch(`${h.server.url}/api/v1/repositories/${id}/${path}`);
      expect([path, await response.text()]).toEqual([path, expect.not.stringContaining('repository_not_found')]);
    }
    const stored = readFileSync(registry);
    expect(await open(h, { path: root })).toEqual({ status: 200, body: { repository_id: id } });
    expect(readFileSync(registry)).toEqual(stored);
  });

  test('POST refuses a folder without repo-harness, a relative path and a damaged registry, and writes nothing', async () => {
    const h = await startHarness();
    const registry = join(h.harnessHome, 'registered-repos.json');
    const plain = await open(h, { path: folder(h, 'plain', false) });
    expect([plain.status, plain.body.error.code]).toEqual([409, 'repository_not_adopted']);
    expect((await open(h, { path: 'plain' })).status).toBe(400);
    expect(existsSync(registry)).toBe(false);
    writeFileSync(registry, '{ damaged');
    const damaged = await open(h, { path: folder(h, 'existing', true) });
    expect([damaged.status, damaged.body.error.code]).toEqual([503, 'registry_unavailable']);
    expect(readFileSync(registry, 'utf8')).toBe('{ damaged');
  });
});

describe('local project create route', () => {
  const create = async (h: Harness, body: object, requestId = randomUUID(), authenticated = true) => {
    const response = await fetch(`${h.server.url}${OPERATOR_PROJECT_CREATE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authenticated ? { 'X-Repo-Harness-Write-Token': h.writeToken } : {}) },
      body: JSON.stringify({ request_id: requestId, ...body }),
    });
    return { status: response.status, body: await response.json() };
  };
  test('creates a new local main Git root, adopts/registers it and replays the same receipt without recreating', async () => {
    const h = await startHarness();
    const parent = canonicalRepoPath(h.home), name = 'new-app', root = join(parent, name);
    const requestId = randomUUID();
    const response = await create(h, { parent, name }, requestId);
    const id = repoHarnessRepoIdFor(root);
    expect(response).toEqual({ status: 200, body: { path: root, repository_id: id } });
    expect(execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()).toBe('refs/heads/main');
    expect(execFileSync('git', ['remote'], { cwd: root, encoding: 'utf8' })).toBe('');
    expect(existsSync(join(root, '.ai', 'harness', 'policy.json'))).toBe(true);
    expect((await (await fetch(`${h.server.url}/api/v1/repositories`)).json()).repositories).toEqual([{ repository_id: id, display_name: name, access_mode: 'read_write' }]);
    const auth=readRepoHarnessRegistryStrictSnapshot({env:h.env}).authorizationRevision;
    expect(auth).toBeGreaterThan(0);
    const pmRead=await fetch(h.server.url+PM_DEFAULT_BRAIN_PATH+'/read',{method:'POST',headers:{'content-type':'application/json','x-repo-harness-write-token':h.writeToken},body:'{}'});
    expect(pmRead.status).toBe(200);
    expect(decodePmDefaultBrainDiscovery(await pmRead.json())).toEqual({revision:'absent',brain:null,choices:[],runtimes:[]});
    // Probe the actual native adapter with a fixture executable, not a fake HTTP inventory. No model prompt or quota use.
    // Windows native Pi launch differs; its model-discovery adapter has separate platform coverage.
    if(process.platform!=='win32'){
      const bin=join(h.harnessHome,'pi');
      writeFileSync(bin,"#!/bin/sh\nprintf '%s\\n' 'provider model context max-out thinking images' 'example model-1 100K 8K yes no'\n",{mode:0o755});
      h.env.PATH=h.harnessHome;
      try{
        // This read exercises loadOarProcessBundle and the actual adapter listing.
        const discovered=await fetch(h.server.url+PM_DEFAULT_BRAIN_PATH+'/read',{method:'POST',headers:{'content-type':'application/json','x-repo-harness-write-token':h.writeToken},body:'{"discover_brains":true}'});
        expect(discovered.status).toBe(200);
        const inventory=decodePmDefaultBrainDiscovery(await discovered.json());
        expect(inventory.choices).toContainEqual({harness:'pi',model:'example/model-1',preferred:false});
        expect(inventory.runtimes).toContainEqual({harness:'pi',installation:'installed',pm_connectable:true,seat_runtime:'pi',seat_models:['example/model-1']});
      }finally{delete h.env.PATH;}
    }
    writeFileSync(join(root, 'mine.txt'), 'keep');
    expect(await create(h, { parent, name }, requestId)).toEqual(response);
    expect(readRepoHarnessRegistryStrictSnapshot({env:h.env}).authorizationRevision).toBe(auth);
    expect((await create(h, { parent, name })).body.error.code).toBe('repository_create_exists');
    expect(readFileSync(join(root, 'mine.txt'), 'utf8')).toBe('keep');
  });
  test('rejects unsafe names, unauthenticated writes, file or directory collisions and missing parents before modifying them', async () => {
    const h = await startHarness();
    const parent = canonicalRepoPath(h.home), existing = join(parent, 'existing');
    mkdirSync(existing);
    writeFileSync(join(existing, 'mine.txt'), 'keep');
    writeFileSync(join(parent, 'file'), 'keep');
    for (const name of ['', '..', '../escape', 'sub/dir', 'sub\\dir', 'con', 'nul.txt', 'project.', 'a'.repeat(81)]) {
      expect(validLocalProjectName(name)).toBe(false);
      expect((await create(h, { parent, name })).status).toBe(400);
    }
    expect((await create(h, { parent, name: 'unauth' }, randomUUID(), false)).status).toBe(403);
    expect(existsSync(join(parent, 'unauth'))).toBe(false);
    for (const name of ['existing', 'file']) expect((await create(h, { parent, name })).body.error.code).toBe('repository_create_exists');
    expect((await create(h, { parent: join(parent, 'missing'), name: 'child' })).body.error.code).toBe('repository_create_parent');
    expect(readdirSync(existing)).toEqual(['mine.txt']);
    expect(readFileSync(join(parent, 'file'), 'utf8')).toBe('keep');
    expect(existsSync(join(h.harnessHome, 'registered-repos.json'))).toBe(false);
  });
  test('an existing read-only registration is not upgraded even if its folder is missing', async () => {
    const h = await startHarness();
    const parent=canonicalRepoPath(h.home), name='retired-local', root=join(parent,name);
    mkdirSync(root);
    execFileSync('git',['init','--quiet','--initial-branch=main'],{cwd:root});
    mkdirSync(join(root,'.ai','harness'),{recursive:true});
    writeFileSync(join(root,'.ai','harness','policy.json'),'{}');
    const opened=await fetch(h.server.url+'/api/v1/repositories/open',{method:'POST',headers:{'content-type':'application/json','x-repo-harness-write-token':h.writeToken},body:JSON.stringify({request_id:randomUUID(),path:root})});
    expect(opened.status).toBe(200);
    const id=repoHarnessRepoIdFor(root);
    const before=readRepoHarnessRegistryStrictSnapshot({env:h.env});
    expect(before.repos.find(repo=>repo.id===id)?.accessMode).toBe('read_only');
    rmSync(root,{recursive:true,force:true});
    expect((await create(h,{parent,name})).body.error.code).toBe('repository_create_exists');
    expect(existsSync(root)).toBe(false);
    expect(readRepoHarnessRegistryStrictSnapshot({env:h.env})).toEqual(before);
  });
  test('a failed Git initialization keeps the new folder and does not pretend registration succeeded', async () => {
    const h = await startHarness();
    const parent = canonicalRepoPath(h.home), name = 'incomplete', root = join(parent, name);
    const route = repositoryCreateWriteRoute({ HOME: h.home, REPO_HARNESS_HOME: h.harnessHome,
      REPO_HARNESS_GIT_BIN: join(parent, 'missing-git-executable') }, () => { throw new Error('unexpected registration'); });
    const result = await route.decode({ parent, name }, []).execute(randomUUID());
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'repository_create_incomplete' } } });
    expect(readdirSync(root)).toEqual([]);
    expect(existsSync(join(h.harnessHome, 'registered-repos.json'))).toBe(false);
    await expect(route.decode({ parent, name }, []).execute(randomUUID())).rejects.toMatchObject({ code: 'repository_create_exists' });
    expect(existsSync(root)).toBe(true);
  });
});

describe('repository setup route', () => {
  const setup = async (h: Harness, path: string) => {
    const response = await fetch(`${h.server.url}/api/v1/repositories/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': h.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), path }),
    });
    return { status: response.status, body: await response.json() };
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd });

  test('POST sets up a plain repository, keeps its files and registers it', async () => {
    const h = await startHarness();
    const root = join(canonicalRepoPath(h.home), 'plain');
    mkdirSync(root);
    git(root, 'init', '-q');
    writeFileSync(join(root, 'README.md'), 'mine\n');
    const id = repoHarnessRepoIdFor(root);
    expect(await setup(h, root)).toEqual({ status: 200, body: { repository_id: id } });
    expect(existsSync(join(root, '.ai', 'harness', 'policy.json'))).toBe(true);
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('mine\n');
    const { repositories } = await (await fetch(`${h.server.url}/api/v1/repositories`)).json();
    expect(repositories).toEqual([{ repository_id: id, display_name: 'plain', access_mode: 'read_only' }]);
  });

  test('POST reports the cause of a failed setup, and a retry runs the failed check again', async () => {
    const h = await startHarness();
    const home = canonicalRepoPath(h.home);
    const blocked = join(home, 'blocked');
    mkdirSync(blocked);
    git(blocked, 'init', '-q');
    writeFileSync(join(blocked, '.ai'), 'a file');
    const early = await setup(h, blocked);
    expect([early.status, early.body.error.code]).toEqual([422, 'repository_setup_failed']);
    expect(early.body.error.message).toContain('.ai/harness/policy.json');

    // A detached checkout without a remote names no review base, so the adoption plan is refused.
    const detached = join(home, 'detached');
    mkdirSync(detached);
    git(detached, 'init', '-q');
    git(detached, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(detached, 'checkout', '-q', '--detach');
    const refused = await setup(h, detached);
    expect(refused.status).toBe(422);
    expect(refused.body.error.message).not.toBe(detached);
    expect(refused.body.error.message).toMatch(/base|branch/iu);

    // A folder whose policy file is present, but whose setup cannot finish, is not reported as set up.
    const partial = join(home, 'partial');
    mkdirSync(partial);
    git(partial, 'init', '-q');
    expect((await setup(h, partial)).status).toBe(200);
    writeFileSync(join(partial, '.ai', 'harness', 'policy.json'), '{ damaged');
    for (let attempt = 0; attempt < 2; attempt++) expect((await setup(h, partial)).status).toBe(422);
  });

  test('POST refuses a linked worktree before it writes, and reports why the home folder fails', async () => {
    const h = await startHarness();
    const home = canonicalRepoPath(h.home);
    const root = join(home, 'main');
    const linked = join(home, 'linked');
    mkdirSync(root);
    git(root, 'init', '-q');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(root, 'worktree', 'add', '-q', linked);
    const worktree = await setup(h, linked);
    expect([worktree.status, worktree.body.error.code]).toEqual([409, 'repository_not_primary_checkout']);
    expect(readdirSync(linked)).toEqual(['.git']);
    const refused = await setup(h, home);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'repository_setup_failed']);
    expect(refused.body.error.message).toContain('HOME');
    expect(existsSync(join(home, '.ai'))).toBe(false);
  });
});

describe('language settings routes', () => {
  const reportPath = '/api/v1/settings/report-language';
  const send = (h: Harness, path: string, body: unknown, requestId = randomUUID()) => fetch(`${h.server.url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': h.writeToken },
    body: JSON.stringify({ request_id: requestId, ...body as object }),
  });
  const notSetUp = (['pi', 'antigravity'] as const).map((host) => ({ host, state: 'not-set-up', preset: null }));
  const refusal = async (response: Response) => [response.status, (await response.json()).error.code];
  function repository(h: Harness) {
    const root = join(canonicalRepoPath(h.home), 'repo');
    mkdirSync(join(root, '.ai', 'harness'), { recursive: true });
    const id = repoHarnessRepoIdFor(root);
    writeFileSync(join(h.harnessHome, 'registered-repos.json'), JSON.stringify({ version: 1, authorizationRevision: 1,
      repos: [{ id, path: root, accessMode: 'read_only', source: 'manual', registeredAt: '2026-11-07', lastSeenAt: '2026-11-07' }] }));
    return { path: `/api/v1/repositories/${id}/documentation-language`, policy: join(root, '.ai', 'harness', 'policy.json') };
  }

  test('GET lists every supported host; POST changes only the named host and replays the result', async () => {
    const h = await startHarness();
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    mkdirSync(join(h.home, '.codex'), { recursive: true });
    writeFileSync(join(h.home, '.claude', 'CLAUDE.md'), renderGlobalRulesBlock(resolve(import.meta.dir, '../..'), { preset: 'custom', instruction: 'Report in French.' }) + '\n' + renderHarnessWorkflowBlock(resolve(import.meta.dir, '../..')));
    writeFileSync(join(h.home, '.codex', 'AGENTS.md'), releasedRulesBlock());
    expect(await (await fetch(`${h.server.url}${reportPath}`)).json()).toEqual({ hosts: [
      { host: 'claude', state: 'managed-current', preset: 'custom' }, { host: 'codex', state: 'managed-stale', preset: 'en' },
      ...notSetUp,
    ] });
    const claude = readFileSync(join(h.home, '.claude', 'CLAUDE.md'));
    const id = randomUUID();
    for (let i = 0; i < 2; i++) {
      const response = await send(h, reportPath, { host: 'codex', preset: 'ja' }, id);
      expect([response.status, await response.json()]).toEqual([200, { changed_hosts: ['codex'] }]);
    }
    expect(readFileSync(join(h.home, '.claude', 'CLAUDE.md'))).toEqual(claude);
    expect(readFileSync(join(h.home, '.codex', 'AGENTS.md'), 'utf8')).toContain('- Use Japanese to report to user.');
    expect(await (await fetch(`${h.server.url}${reportPath}`)).json()).toEqual({ hosts: [
      { host: 'claude', state: 'managed-current', preset: 'custom' }, { host: 'codex', state: 'managed-current', preset: 'ja' },
      ...notSetUp,
    ] });
    expect(existsSync(join(h.home, '.repo-harness', 'global-context-backups'))).toBe(false);
    writeFileSync(join(h.home, '.codex', 'AGENTS.md'), '<!-- BEGIN: repo-harness global-working-rules -->');
    const refused = await send(h, reportPath, { host: 'codex', preset: 'zh-CN' });
    expect([refused.status, (await refused.json()).error.code]).toEqual([409, 'report_language_refused']);
  });

  test.skipIf(process.platform === 'win32')('POST syncs recorded Antigravity rules and preserves missing or unrecorded files', async () => {
    const h = await startHarness();
    const sourceRoot = resolve(import.meta.dir, '../..');
    const config = join(h.home, '.gemini', 'config');
    const file = join(config, 'AGENTS.md');
    const save = async (preset: 'en' | 'zh-CN') => {
      const response = await send(h, reportPath, { host: 'antigravity', preset });
      const body = await response.json();
      return response.ok ? body.changed_hosts : body.error.code;
    };
    expect(await save('en')).toBe('report_language_host_not_set_up');
    expect(existsSync(config)).toBe(false);
    mkdirSync(config, { recursive: true });
    writeFileSync(file, 'Personal rules.\n');
    expect(await save('zh-CN')).toBe('report_language_host_not_set_up');
    expect(readFileSync(file, 'utf8')).toBe('Personal rules.\n');

    expect(setReportingLanguage(h.home, sourceRoot, ['antigravity'], 'en').changed_hosts).toEqual(['antigravity']);
    expect(await save('zh-CN')).toEqual(['antigravity']);
    expect(readFileSync(file, 'utf8')).toStartWith('Personal rules.\n');
    expect((await (await fetch(`${h.server.url}${reportPath}`)).json()).hosts).toContainEqual({ host: 'antigravity', state: 'managed-current', preset: 'zh-CN' });
    rmSync(file);
    expect(await save('en')).toBe('report_language_host_not_set_up');
    expect(existsSync(file)).toBe(false);
  });

  test('reporting language includes Pi when its plugin is selected', async () => {
    const h = await startHarness();
    const path = join(h.home, '.pi', 'agent', 'AGENTS.md');
    expect(await refusal(await send(h, reportPath, { host: 'pi', preset: 'en' }))).toEqual([409, 'report_language_host_not_set_up']);
    expect(existsSync(path)).toBe(false);
    recordPluginSelection({ HOME: h.home }, ['pi']);
    const saved = await send(h, reportPath, { host: 'pi', preset: 'en' });
    expect([saved.status, await saved.json()]).toEqual([200, { changed_hosts: ['pi'] }]);
    expect((await (await fetch(`${h.server.url}${reportPath}`)).json()).hosts).toContainEqual({ host: 'pi', state: 'managed-current', preset: 'en' });
  });

  test('POST sets the language of an unrecorded edited block after a whole-file recovery copy', async () => {
    const h = await startHarness();
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    mkdirSync(join(h.home, '.codex'), { recursive: true });
    const paths = [join(h.home, '.claude', 'CLAUDE.md'), join(h.home, '.codex', 'AGENTS.md')];
    writeFileSync(paths[0]!, renderGlobalRulesBlock(resolve(import.meta.dir, '../..'), { preset: 'custom', instruction: 'Report in French.' }));
    writeFileSync(paths[1]!, 'Personal rule.\n\n<!-- BEGIN: repo-harness global-working-rules -->\nunknown\n<!-- END: repo-harness global-working-rules -->\n');
    const before = paths.map(path => readFileSync(path, 'utf8'));
    const saved = await send(h, reportPath, { host: 'codex', preset: 'en' });
    const body = await saved.json();
    expect([saved.status, body.changed_hosts]).toEqual([200, ['codex']]);
    expect(body.notice).toContain(`replaced-edited:${paths[1]}`);
    expect(readFileSync(body.notice.match(/copy: ([^;]+);/)[1], 'utf8')).toBe(before[1]);
    expect(readFileSync(paths[0]!, 'utf8')).toBe(before[0]);
    expect(readFileSync(paths[1]!, 'utf8')).toContain('Use English to report to user.');
    expect(readFileSync(paths[1]!, 'utf8')).toStartWith('Personal rule.\n');
  });

  test('a read_only repository saves only documentation.language and keeps JSON bytes around it', async () => {
    const h = await startHarness();
    const repo = repository(h);
    const raw = '{\r\n\t"other": [1,  2] \t,\r\n\t"documentation" : { "language":"en" , "profile": "full" }\r\n}\r\n';
    writeFileSync(repo.policy, raw);
    chmodSync(repo.policy, 0o640);
    const before = statSync(repo.policy);
    expect(await (await fetch(`${h.server.url}${repo.path}`)).json()).toEqual({ language: 'en' });
    const response = await send(h, repo.path, { language: 'zh-CN' });
    expect([response.status, await response.json()]).toEqual([200, { language: 'zh-CN' }]);
    expect(readFileSync(repo.policy, 'utf8')).toBe(raw.replace('"en"', '"zh-CN"'));
    expect(statSync(repo.policy).ino).not.toBe(before.ino);
    expect(statSync(repo.policy).mode & 0o777).toBe(before.mode & 0o777);
    expect(await (await fetch(`${h.server.url}${repo.path}`)).json()).toEqual({ language: 'zh-CN' });
    writeFileSync(repo.policy, '{"other":1}\n');
    expect(await (await fetch(`${h.server.url}${repo.path}`)).json()).toEqual({ language: null });
    expect((await send(h, repo.path, { language: 'follow-user' })).status).toBe(200);
    expect(JSON.parse(readFileSync(repo.policy, 'utf8'))).toEqual({ other: 1, documentation: { language: 'follow-user' } });
  });

  test('the project profile of a repository has no answer until a save, and a wrong stored value can be replaced', async () => {
    const h = await startHarness();
    const { path: languagePath, policy } = repository(h);
    const path = languagePath.replace('documentation-language', 'project-profile');
    const read = async () => await (await fetch(`${h.server.url}${path}`)).json();
    writeFileSync(policy, '{ "mine": 1 }\n');
    expect(await read()).toEqual({ status: 'unset' });
    expect((await send(h, path, { users: 'many' })).status).toBe(400);
    expect(readFileSync(policy, 'utf8')).toBe('{ "mine": 1 }\n');
    const saved = { status: 'set', profile: { users: 'seed', confirmed_on: new Date().toISOString().slice(0, 10) }, due: false };
    expect(await (await send(h, path, { users: 'seed' })).json()).toEqual(saved);
    expect(await read()).toEqual(saved);
    expect(JSON.parse(readFileSync(policy, 'utf8'))).toEqual({ mine: 1, project_profile: saved.profile });
    writeFileSync(policy, '{ "project_profile": { "users": "seed", "confirmed_on": "2026-01-01" } }\n');
    expect((await read()).due).toBe(true);
    writeFileSync(policy, '{ "project_profile": "seed" }\n');
    expect((await read()).status).toBe('invalid');
    expect((await send(h, path, { users: 'none' })).status).toBe(200);
    expect((await read()).profile.users).toBe('none');
  });

  test('GET follows a linked rules file and returns null presets for an unreadable rules template', async () => {
    const h = await startHarness(undefined, undefined, join(tmpdir(), randomUUID()));
    mkdirSync(join(h.home, '.codex'), { recursive: true });
    mkdirSync(join(h.home, '.claude'), { recursive: true });
    const codex = join(h.home, '.codex', 'AGENTS.md');
    writeFileSync(codex, renderGlobalRulesBlock(resolve(import.meta.dir, '../..'), { preset: 'en', instruction: 'Use English to report to user.' }));
    symlinkSync(codex, join(h.home, '.claude', 'CLAUDE.md'));
    const response = await fetch(`${h.server.url}${reportPath}`);
    expect([response.status, await response.json()]).toEqual([200, { hosts: [
      { host: 'claude', state: 'unreadable', preset: null }, { host: 'codex', state: 'unreadable', preset: null },
      ...notSetUp,
    ] }]);
  });

  test('a missing reporting adapter refuses execution without rejecting a valid body', async () => {
    const operation = reportingLanguageWriteRoute().decode({ host: 'claude', preset: 'follow' }, []);
    await expect(operation.execute(randomUUID())).rejects.toMatchObject({ status: 503, code: 'language_settings_unavailable' });
  });

  test('a held runtime transaction refuses reporting changes until install or update finishes', async () => {
    const h = await startHarness();
    for (const host of ['claude', 'codex']) expect((await send(h, reportPath, { host, preset: 'en' })).status).toBe(200);
    const paths = [join(h.home, '.claude', 'CLAUDE.md'), join(h.home, '.codex', 'AGENTS.md')];
    const before = paths.map(path => readFileSync(path, 'utf8'));
    const lock = acquireRuntimeTransactionLock(globalRuntimeScope({ HOME: h.home }));
    try {
      const response = await send(h, reportPath, { host: 'claude', preset: 'zh-CN' });
      const { error } = await response.json();
      expect([response.status, error.code, error.next_action]).toEqual([
        409, 'runtime_busy', 'Wait for rh update or install to finish, then save again.',
      ]);
      expect(paths.map(path => readFileSync(path, 'utf8'))).toEqual(before);
      lock.assertOwned();
    } finally { lock.release(); }
    expect((await send(h, reportPath, { host: 'claude', preset: 'zh-CN' })).status).toBe(200);
  });

  test.skipIf(process.platform === 'win32')('GET and POST refuse a FIFO policy without opening it', async () => {
    const h = await startHarness();
    const repo = repository(h);
    execFileSync('mkfifo', [repo.policy]);
    for (const response of [await fetch(`${h.server.url}${repo.path}`), await send(h, repo.path, { language: 'en' })]) {
      expect([response.status, (await response.json()).error.code]).toEqual([409, 'policy_unreadable']);
    }
    expect(lstatSync(repo.policy).isFIFO()).toBe(true);
  });

  test('refuses unknown repositories, missing policies and invalid JSON without a write', async () => {
    const h = await startHarness();
    const unknown = await send(h, '/api/v1/repositories/unknown/documentation-language', { language: 'en' });
    expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'repository_not_found']);
    const repo = repository(h);
    const missing = await send(h, repo.path, { language: 'en' });
    expect([missing.status, (await missing.json()).error.next_action]).toEqual([409, 'rh init']);
    expect(existsSync(repo.policy)).toBe(false);
    writeFileSync(repo.policy, '{broken');
    const invalid = await send(h, repo.path, { language: 'en' });
    expect([invalid.status, (await invalid.json()).error.code]).toEqual([409, 'policy_invalid']);
    expect(readFileSync(repo.policy, 'utf8')).toBe('{broken');
    rmSync(repo.policy);
    mkdirSync(repo.policy);
    for (const response of [await fetch(`${h.server.url}${repo.path}`), await send(h, repo.path, { language: 'en' })]) {
      const { error } = await response.json();
      expect([response.status, error.code]).toEqual([409, 'policy_unreadable']);
      expect(error.next_action).toContain('readable regular file');
    }
    expect(readdirSync(repo.policy)).toEqual([]);
  });

  test('both routes reject invalid bodies and require the shared same-origin write token', async () => {
    const h = await startHarness();
    mkdirSync(join(h.home, '.claude'));
    const repo = repository(h);
    for (const [path, valid, invalid] of [[reportPath, { host: 'claude', preset: 'follow' }, { host: 'claude', preset: 'custom' }], [repo.path, { language: 'en' }, { language: 'follow' }]] as const) {
      expect((await send(h, path, invalid)).status).toBe(400);
      expect((await send(h, path, { ...valid, extra: true })).status).toBe(400);
      const guardHeaders: Record<string, string>[] = [
        {},
        { Origin: 'http://other.invalid', 'X-Repo-Harness-Write-Token': h.writeToken },
      ];
      for (const headers of guardHeaders) {
        const denied = await fetch(`${h.server.url}${path}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_id: randomUUID(), ...valid }) });
        expect(denied.status).toBe(403);
      }
    }
    expect(existsSync(repo.policy)).toBe(false);
    expect(existsSync(join(h.home, '.claude', 'CLAUDE.md'))).toBe(false);
  });
});

describe('agent settings routes', () => {
  test('quota GET returns the report unchanged and refuses query selectors, PUT and invalid reports', async () => {
    const report = buildQuotaReport([unknownQuotaReading('claude', 'no capture'), unknownQuotaReading('chatgpt', 'not logged in')], Date.now());
    let value: unknown = report, reads = 0;
    const harness = await startHarness(undefined, async () => { reads++; return value; });
    const url = `${harness.server.url}${OPERATOR_QUOTA_PATH}`;
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(report);
    for (const [target, method, status, code] of [[`${url}?account=claude`, 'GET', 400, 'invalid_request'], [url, 'PUT', 405, 'method_not_allowed']] as const) {
      const refused = await fetch(target, { method });
      expect([refused.status, (await refused.json()).error.code]).toEqual([status, code]);
    }
    expect(reads).toBe(1);
    value = { ...report, extra: true };
    const invalid = await fetch(url);
    expect([invalid.status, (await invalid.json()).error.code]).toEqual([502, 'quota_invalid']);
    value = report;
    expect((await fetch(url)).status).toBe(200);
    expect(reads).toBe(3);
  });

  test('quota admits one read at a time and releases the slot after completion', async () => {
    const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<unknown>();
    let reads = 0;
    const report = buildQuotaReport([], Date.now());
    const harness = await startHarness(undefined, () => { reads++; started.resolve(); return pending.promise; });
    const url = `${harness.server.url}${OPERATOR_QUOTA_PATH}`;
    const first = fetch(url);
    await started.promise;
    const second = await fetch(url);
    expect([second.status, (await second.json()).error.code]).toEqual([503, 'quota_busy']);
    expect(reads).toBe(1);
    pending.resolve(report);
    expect(await (await first).json()).toEqual(report);
    expect((await fetch(url)).status).toBe(200);
    expect(reads).toBe(2);
  });

  test('machines GET reads this machine, and a host without hc is a state and not an error', async () => {
    const harness = await startHarness();
    const url = `${harness.server.url}${OPERATOR_MACHINES_PATH}`;
    const [first, second] = await Promise.all([fetch(url), fetch(url)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const report = decodeMachinesReport(await first.json());
    // Two reads at the same time share one reading.
    expect(await second.json()).toEqual(report);
    expect(report.local.cores).toBeGreaterThan(0);
    expect(report.local.memory!.total_bytes).toBeGreaterThan(0);
    expect(report.local.disk!.total_bytes).toBeGreaterThan(0);
    expect([report.herdr, report.local.seats]).toEqual([{ state: 'missing' }, null]);
    expect((await fetch(`${url}?on=box`)).status).toBe(400);
    expect(decodeMachineLoadAnswer(await (await fetch(`${url}/box/load`)).json())).toMatchObject({ name: 'box', reading: null });
    expect((await fetch(`${url}/box%3Brm/load`)).status).toBe(400);
  });

  test('Pi review fixture is admitted through the settings route and named in unsupported-runtime guidance', async () => {
    const harness = await startHarness();
    const before = await settings(harness);
    expect(before.runtimes.entries.find(entry => entry.id === 'pi')?.review_supported).toBe(true);
    const response = await post(harness, { expected_revision: before.config.revision,
      changes: [{ runtime: 'pi', enabled: true, uses: ['review'] }] });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect((await settings(harness)).config.uses.review).toEqual(['pi']);
    expect(JSON.parse(readFileSync(harness.configPath, 'utf8')).agents.uses.review).toEqual(['pi']);
    const invalid = await post(harness, { expected_revision: saved.config_revision,
      changes: [{ runtime: 'antigravity', enabled: true, uses: ['review'] }] });
    expect(invalid.status).toBe(422);
    const error = (await invalid.json()).error;
    expect(error.message).toContain('pi'); expect(error.next_action).toContain('pi');
  });

  test('GET reads the absent section and the probe cache without command paths', async () => {
    const harness = await startHarness();
    const value = await settings(harness);
    expect(value.config).toEqual({ revision: 'absent', enabled: [], uses: { review: [] } });
    expect(value.runtimes).toMatchObject({ status: 'ready', reason: null, collected_at: PROBE.collected_at });
    expect(value.runtimes.entries.map(entry => [entry.id, entry.review_supported])).toEqual([
      ['claude', true], ['codex', true], ['pi', true], ['antigravity', false],
    ]);
    expect(value.protocol).toBe(2);
    expect(value.runtimes.entries.every(entry => !Object.hasOwn(entry, 'docs_supported'))).toBe(true);
    expect(value.runtimes.entries.every(entry => !Object.hasOwn(entry, 'capabilities'))).toBe(true);
    expect((await fetch(`${harness.server.url}/api/v1/settings/agents?x=1`)).status).toBe(400);
    expect((await fetch(`${harness.server.url}/api/v1/settings/agents`, { method: 'PUT' })).status).toBe(405);

    harness.cache = { status: 'unavailable', reason: 'collection_pending' };
    expect((await settings(harness)).runtimes).toEqual({ status: 'unavailable', reason: 'collection_pending', collected_at: null, entries: [] });
  });

  test('POST writes only the agents section, under HOME, with an audit under REPO_HARNESS_HOME', async () => {
    const harness = await startHarness({ security: { mode: 'strict' }, seats: { untouched: true } });
    const before = await settings(harness);
    const response = await post(harness, {
      expected_revision: before.config.revision,
      changes: [{ runtime: 'codex', enabled: true, uses: ['review'] }, { runtime: 'antigravity', enabled: true, uses: [] }],
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({
      config_revision: sha256(harness.configPath),
      changed_keys: ['agents.enabled', 'agents.uses.review'],
    });
    const stored = JSON.parse(readFileSync(harness.configPath, 'utf8'));
    expect(stored).toEqual({
      security: { mode: 'strict' }, seats: { untouched: true },
      agents: { enabled: ['antigravity', 'codex'], uses: { review: ['codex'] } },
    });
    expect((await settings(harness)).config.revision).toBe(result.config_revision);
    expect(existsSync(join(harness.home, '.repo-harness', 'operator'))).toBe(false);
    const audit = readOperatorAuditRecords(operatorAuditPath({ REPO_HARNESS_HOME: harness.harnessHome }));
    expect(audit.map(record => record.phase==='intent'?[record.phase,record.operation,record.target]:[record.phase,null,null])).toEqual([['intent', 'settings_agents', 'config'], ['result', null, null]]);

    const same = await post(harness, { expected_revision: result.config_revision, changes: [{ runtime: 'codex', enabled: true, uses: ['review'] }] });
    expect(await same.json()).toEqual({ config_revision: result.config_revision, changed_keys: [] });
  });

  test('an active installer transaction returns 503 busy without changing settings', async () => {
    const harness = await startHarness({ security: { mode: 'strict' } });
    const before = await settings(harness);
    const original = readFileSync(harness.configPath, 'utf8');
    const lock = acquireRuntimeTransactionLock(globalRuntimeScope({ HOME: harness.home }));
    try {
      const response = await post(harness, { expected_revision: before.config.revision, changes: [{ runtime: 'codex', enabled: true, uses: [] }] });
      expect([response.status, (await response.json()).error.code]).toEqual([503, 'busy']);
      expect(readFileSync(harness.configPath, 'utf8')).toBe(original);
      lock.assertOwned();
    } finally { lock.release(); }
    const retry = await post(harness, { expected_revision: before.config.revision, changes: [{ runtime: 'codex', enabled: true, uses: [] }] });
    expect(retry.status).toBe(200);
    expect(JSON.parse(readFileSync(harness.configPath, 'utf8'))).toMatchObject({ security: { mode: 'strict' }, agents: { enabled: ['codex'] } });
  });

  test('a stale revision gets 409 revision_conflict and leaves the file unchanged', async () => {
    const harness = await startHarness({ agents: { enabled: ['claude'], uses: { review: [] } } });
    const read = (await settings(harness)).config.revision;
    writeFileSync(harness.configPath, `${JSON.stringify({ agents: { enabled: ['claude', 'codex'], uses: { review: [] } } })}\n`);
    const changed = readFileSync(harness.configPath, 'utf8');
    const response = await post(harness, { expected_revision: read, changes: [{ runtime: 'antigravity', enabled: true, uses: [] }] });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({ code: 'revision_conflict' });
    expect(readFileSync(harness.configPath, 'utf8')).toBe(changed);
  });

  test('refuses an invalid change with a typed 422 and writes nothing', async () => {
    const harness = await startHarness();
    for (const [body, code] of [
      [{ changes: [{ runtime: 'antigravity', enabled: true, uses: ['review'] }] }, 'use_not_supported'],
      [{ changes: [{ runtime: 'nope', enabled: true, uses: [] }] }, 'runtime_unknown'],
      [{ changes: [{ runtime: 'codex', enabled: false, uses: ['review'] }] }, 'runtime_not_enabled'],
    ] as const) {
      const response = await post(harness, { expected_revision: 'absent', ...body });
      expect([response.status, (await response.json()).error.code]).toEqual([422, code]);
    }
    expect(existsSync(harness.configPath)).toBe(false);
  });

  test('retired docs fields are invalid requests and never change review settings', async () => {
    const agents = { enabled: ['claude'], uses: { review: ['claude'] } };
    const harness = await startHarness({ agents });
    const before = await settings(harness);
    const original = readFileSync(harness.configPath);
    for (const request of [
      { changes: [{ runtime: 'claude', enabled: true, uses: ['docs'] }] },
      { changes: [], default_docs_runtime: null },
    ]) {
      const response = await post(harness, { expected_revision: before.config.revision, ...request });
      expect([response.status, (await response.json()).error.code]).toEqual([400, 'invalid_body']);
    }
    expect(readFileSync(harness.configPath)).toEqual(original);
  });

  test('refuses an unknown field, a missing probe, an invalid section and a linked file', async () => {
    const harness = await startHarness();
    const extra = await post(harness, { expected_revision: 'absent', changes: [], launch: true });
    expect([extra.status, (await extra.json()).error.code]).toEqual([400, 'invalid_body']);

    harness.cache = { status: 'unavailable', reason: 'probe_timeout' };
    const pending = await post(harness, { expected_revision: 'absent', changes: [{ runtime: 'codex', enabled: true, uses: [] }] });
    expect([pending.status, (await pending.json()).error.code]).toEqual([503, 'runtimes_unavailable']);
    expect(existsSync(harness.configPath)).toBe(false);

    const invalid = await startHarness({ agents: { enabled: ['codex'], uses: { review: ['grok'] } } });
    const get = await fetch(`${invalid.server.url}/api/v1/settings/agents`);
    expect([get.status, (await get.json()).error.code]).toEqual([503, 'config_invalid']);

    for (const [seats, code] of [
      [{}, 'seats_config_invalid'],
      [{ ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing, mode: 'standard', hyper: { claude: RETIRED_HYPER, advisor: RETIRED_HYPER, codex: RETIRED_HYPER } } }, 'seats_config_migration_required'],
    ] as const) {
      const blocked = await startHarness({ agents: PANE_AGENTS, seats });
      const before = (await settings(blocked)).config.revision;
      const disable = await post(blocked, { expected_revision: before, changes: [{ runtime: 'codex', enabled: false, uses: [] }] });
      expect([disable.status, (await disable.json()).error.code]).toEqual([503, code]);
      expect(sha256(blocked.configPath)).toBe(before);
    }

    const linked = await startHarness();
    const target = join(linked.home, 'elsewhere.json');
    writeFileSync(target, '{}\n');
    mkdirSync(join(linked.home, '.repo-harness'), { recursive: true });
    symlinkSync(target, linked.configPath);
    const revision = (await settings(linked)).config.revision;
    const refused = await post(linked, { expected_revision: revision, changes: [{ runtime: 'codex', enabled: true, uses: [] }] });
    const linkError = (await refused.json()).error;
    expect([refused.status, linkError.code]).toEqual([409, 'config_is_link']);
    expect(linkError.next_action).toContain('links to');
    expect(readFileSync(target, 'utf8')).toBe('{}\n');
  });

  test('Hosts refuses to disable Codex until all seats using it move', async () => {
    const codexSeats = {
      ...PI_GEMINI_SEATS,
      workers: workerSeats({ runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'high' }),
      gatekeeper: { ...PI_GEMINI_SEATS.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.3-astra' },
    };
    const harness = await startHarness({ agents: PANE_AGENTS, seats: codexSeats });
    const { revision, ...section } = (await seats(harness)).config;
    const original = readFileSync(harness.configPath, 'utf8');
    const disable = [{ runtime: 'codex', enabled: false, uses: [] }];
    const refused = await post(harness, { expected_revision: revision, changes: disable });
    const { error } = await refused.json();
    expect([refused.status, error?.code]).toEqual([422, 'runtime_in_use']);
    const affected = ['worker-astra-medium', 'worker-astra-high', 'gatekeeper'] as const;
    for (const id of affected) {
      expect(error.message).toContain(`${id} (codex)`);
    }
    expect(readFileSync(harness.configPath, 'utf8')).toBe(original);

    const moved = { ...section, workers: workerSeats({ runtime: 'claude', model: 'opus', effort: 'high' }), gatekeeper: { ...section.gatekeeper, runtime: 'claude' as const, model: null } };
    const saved = await post(harness, { expected_revision: revision, seats: moved }, 'seats');
    expect(saved.status).toBe(200);
    const disabled = await post(harness, { expected_revision: (await saved.json()).config_revision, changes: disable });
    expect(disabled.status).toBe(200);
    expect((await settings(harness)).config.enabled).toEqual(['claude', 'pi']);
    expect((await seats(harness)).config.gatekeeper.runtime).toBe('claude');
  });

  test('disables a runtime that left the list, and still refuses to enable it', async () => {
    const harness = await startHarness({ agents: { enabled: ['codex', 'gone'], uses: { review: ['gone'] } } });
    const revision = (await settings(harness)).config.revision;
    const enable = await post(harness, { expected_revision: revision, changes: [{ runtime: 'gone', enabled: true, uses: ['review'] }] });
    expect([enable.status, (await enable.json()).error.code]).toEqual([422, 'runtime_unknown']);

    const disable = await post(harness, { expected_revision: revision, changes: [{ runtime: 'gone', enabled: false, uses: [] }] });
    expect(disable.status).toBe(200);
    expect((await disable.json()).changed_keys).toEqual(['agents.enabled', 'agents.uses.review']);
    expect(JSON.parse(readFileSync(harness.configPath, 'utf8')).agents).toEqual({ enabled: ['codex'], uses: { review: [] } });
  });
});

const PANE_AGENTS = { enabled: ['claude', 'codex', 'pi'], uses: { review: [] } };
const ALL_PANE_AGENTS = { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] };
/** A worker seat of the retired shape, which only a migration reads. */
const RETIRED_WORKER = { runtime: 'codex', model: 'gpt-6.1-sol', advisor_model: null, effort: 'medium', tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const satisfies SeatConfigV1;
const RETIRED_HYPER = { model: null, effort: null };
const RETIRED_LIGHT = { runtime: 'agy', model: 'gemini-helium-xhigh', advisor_model: null, effort: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const satisfies SeatConfigV1;
const SOL_MEDIUM = 'worker-codex-custom-e721d8fa-medium', ASTRA_HIGH = 'worker-astra-high', OPUS_HIGH = 'worker-opus-high', HELIUM = 'worker-helium-xhigh', NEON_AGY = 'worker-neon-high';
/** A `workers` map of this seat, under the id that its route states. */
const only = (seat: SeatConfigV1) => ({ [workerSeatId(seat)]: seat });
const ASTRA = 'worker-astra-medium', NEON = 'worker-pi-neon-high';
const PI_GEMINI_SEATS = {
  ...DEFAULT_SEATS_CONFIG,
  workers: workerSeats(
    { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
    { runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' },
    { runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'xhigh' },
    { runtime: 'pi', model: 'zai/glm-5.3-flash', effort: null },
  ),
};

/** The official agy install path under the harness HOME, so the catalog probe finds it without PATH. */
function installAgy(home: string, catalog: AgyCatalogFixture, release?: string): void {
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy'), `#!${process.execPath}\n${agyCatalogScript(catalog, undefined, undefined, release)}`, { mode: 0o755 });
}

/** The routing and session values that a probe forwards, and the variables that must stay out across the whole list. */
const PROBE_ROUTED = ['HTTP_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'HTTPS_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;
const PROBE_CREDENTIALS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'AGY_LLM_GATEWAY_CUSTOM'] as const;

async function seats(harness: Harness): Promise<ReturnType<typeof decodeSeatsSettings>> {
  const response = await fetch(`${harness.server.url}/api/v1/settings/seats`);
  expect(response.status).toBe(200);
  return decodeSeatsSettings(await response.json());
}

const filesUnder = (root: string): string[] => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort();

describe('seat settings contract without transport', () => {
  test('fresh Claude-only seat settings require an explicit replacement for the unavailable shipped gatekeeper', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-claude-only-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    const original = JSON.stringify({ agents: { ...PANE_AGENTS, enabled: ['claude'] } });
    writeFileSync(path, original);
    const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'state') };
    const { revision, ...section } = (await readSeatsSettings(env)).config;
    expect(section.gatekeeper.runtime).toBe('codex');
    const worker = newWorkerSeat({ runtime: 'claude', model: 'opus', effort: null });
    const id = workerSeatId(worker);
    const seats = { ...section, workers: only(worker), routing: { ...section.routing, normal: routeList(id) } };
    const route = seatsSettingsWriteRoute(env);
    await expect(route.decode({ expected_revision: revision, seats }, []).execute(randomUUID())).rejects.toMatchObject({ code: 'seat_runtime_not_enabled' });
    expect(readFileSync(path, 'utf8')).toBe(original);
    const selected = { ...seats, gatekeeper: { ...seats.gatekeeper, runtime: 'claude' as const, model: 'opus' } };
    expect((await route.decode({ expected_revision: revision, seats: selected }, []).execute(randomUUID())).status).toBe(200);
    expect((await readSeatsSettings(env)).config).toMatchObject(selected);
  });

  test('an optional harness round-trips on workers only and leaves the stored route unchanged', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-harness-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const worker = newWorkerSeat({ runtime: 'claude', model: 'opus', effort: 'high' });
    const id = workerSeatId(worker);
    const seats = { ...DEFAULT_SEATS_CONFIG, workers: only(worker), routing: { ...DEFAULT_SEATS_CONFIG.routing, deep: routeList(id) } };
    expect(decodeSeatsConfig(seats)).toStrictEqual(seats);
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: ALL_PANE_AGENTS, seats }));
    const env = { HOME: home }, route = seatsSettingsWriteRoute(env);
    const { revision } = (await readSeatsSettings(env)).config;
    const next = { ...currentSeatsConfig(seats), workers: only({ ...worker, harness: 'lean' }) };
    if (process.platform !== 'win32') {
      // An older global rh cannot read the harness choice, so no seat setting changes while it is installed (#4695).
      const bin = join(home, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'rh'), '#!/bin/sh\necho 0.44.1\n', { mode: 0o755 });
      const older = { HOME: home, PATH: bin };
      const before = readFileSync(join(home, '.repo-harness', 'config.json'), 'utf8');
      const target = { expected_revision: revision, seat: 'gatekeeper', owner_approved: true };
      for (const write of [
        seatsSettingsWriteRoute(older).decode({ expected_revision: revision, seats: next }, []),
        seatOverridesWriteRoute(older).decode({ ...target, runtime: 'codex', model: null, effort: null }, []),
        seatOverridesRevokeWriteRoute(older).decode(target, []),
      ]) await expect(write.execute(randomUUID())).rejects.toMatchObject({ status: 409, code: 'global_cli_outdated' });
      expect(readFileSync(join(home, '.repo-harness', 'config.json'), 'utf8')).toBe(before);
    }
    const saved = await route.decode({ expected_revision: revision, seats: next }, []).execute(randomUUID());
    expect(saved).toMatchObject({ status: 200, body: { changed_keys: [`seats.workers.${id}.harness`] } });
    expect((await readSeatsSettings(env)).config).toMatchObject(next);
    for (const invalid of [
      { ...seats, workers: { [id]: { ...worker, harness: 'unknown' } } },
      { ...seats, reviewer: { ...seats.reviewer, harness: 'lean' } },
    ]) {
      expect(() => decodeSeatsConfig(invalid)).toThrow('seats_config_invalid');
      expect(() => route.decode({ expected_revision: revision, seats: invalid }, [])).toThrow('seats_settings_request_invalid');
    }
  });

  test('Claude advisors use the Claude families, round-trip on save, and reject other runtimes and models', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-advisor-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const opus = { runtime: 'claude', model: 'opus', effort: 'high' } as const, OPUS = workerSeatId(opus);
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: ALL_PANE_AGENTS, seats: { ...DEFAULT_SEATS_CONFIG, workers: workerSeats(opus) } }));
    const env = { HOME: home }, initial = (await readSeatsSettings(env)), route = seatsSettingsWriteRoute(env);
    for (const id of CURRENT_ROLE_SEAT_IDS) if (initial.defaults[id] !== null) expect(initial.defaults[id]!.advisor_model).toBeNull();
    const { advisor_model: _omitted, ...withoutAdvisor } = initial.config.workers[OPUS]!;
    const section = { ...DEFAULT_SEATS_CONFIG, workers: { [OPUS]: withoutAdvisor } };
    expect(decodeSeatsConfig(section).workers[OPUS]!.advisor_model).toBeNull();
    for (const advisor_model of [...Object.keys(MODEL_FAMILY_LABELS), null]) {
      const { revision, ...seats } = (await readSeatsSettings(env)).config;
      const saved = await route.decode({ expected_revision: revision, seats: { ...seats,
        workers: { [OPUS]: { ...seats.workers[OPUS]!, advisor_model } } } }, []).execute(randomUUID());
      expect(saved).toMatchObject({ status: 200, body: { changed_keys: [`seats.workers.${OPUS}.advisor_model`] } });
      expect((await readSeatsSettings(env)).config.workers[OPUS]!.advisor_model).toBe(advisor_model);
    }
    for (const patch of [{ runtime: 'codex', advisor_model: 'fable' }, { runtime: 'pi', model: 'zai/glm-5.3', advisor_model: 'fable' },
      ...['unknown', 'toString', '', 42].map(advisor_model => ({ advisor_model }))]) {
      const advised = { ...newWorkerSeat(opus), ...patch };
      const seats = { ...DEFAULT_SEATS_CONFIG, workers: { [workerSeatId(advised as SeatConfigV1)]: advised } };
      expect(() => decodeSeatsConfig(seats)).toThrow('seats_config_invalid');
      expect(() => route.decode({ expected_revision: 'absent', seats }, [])).toThrow('seats_settings_request_invalid');
    }
  });

  test('saves a recommended or user-set Pi model and refuses a Pi model without a provider', async () => {
    const model = 'magpie/cursor/deepseek-v41-flash-1017';
    const worker = { ...newWorkerSeat({ runtime: 'pi', model, effort: null }) };
    const home = mkdtempSync(join(tmpdir(), 'seats-pi-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: PANE_AGENTS, seats: { ...PI_GEMINI_SEATS, workers: { ...PI_GEMINI_SEATS.workers, ...only(worker) } } }));
    const env = { HOME: home }, before = decodeSeatsSettings(await readSeatsSettings(env)), route = seatsSettingsWriteRoute(env);
    const addedModels = ['magpie/opencode-go/deepseek-v4.1-flash', 'magpie/group/deepseek-v4.1-flash', 'magpie/zcode/GLM-5.3', 'magpie/zcode/GLM-5.3-Flash'];
    // The orchestrator range recommends models in the owner's order, and one worker range lists every catalog route. Other valid Pi ids still save.
    const opus = { runtime: 'claude', model: 'opus' } as const;
    const neon = { runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon' } as const;
    expect(Object.hasOwn(before.ranges.seats, "orchestrator")).toBe(false);
    expect(before.ranges.worker.models).toEqual([
      { runtime: 'agy', model: 'claude-opus-5-5-high' }, { runtime: 'agy', model: 'gemini-4-carbon-high' },
      ...['high', 'low', 'medium', 'xhigh'].map(effort => ({ runtime: 'agy' as const, model: `gemini-4-neon-${effort}` })),
      ...['high', 'low', 'medium', 'xhigh'].map(effort => ({ runtime: 'agy' as const, model: `gemini-helium-${effort}` })),
      ...['fable', 'haiku', 'opus', 'sonnet'].map(name => ({ runtime: 'claude' as const, model: name })),
      { runtime: 'codex', model: 'gpt-6.3-astra' },
      { runtime: 'pi', model: 'google-ai-ultra/gemini-4-carbon' }, neon, { runtime: 'pi', model: 'google-ai-ultra/gemini-helium' },
      { runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra' }, { runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash' },
      { runtime: 'pi', model: 'magpie/zcode/GLM-5.4' }, { runtime: 'pi', model: 'zai/glm-5.3-flash' },
    ]);
    const { revision, ...section } = before.config;
    const saved = await route.decode({ expected_revision: revision, seats: { ...section, reviewer: { ...section.reviewer, effort: 'medium' } } }, []).execute(randomUUID());
    expect(saved.status).toBe(200);
    for (const addedModel of addedModels) {
      const next = { ...worker, model: addedModel };
      const result = await route.decode({ expected_revision: (await readSeatsSettings(env)).config.revision, seats: { ...section, workers: only(next) } }, []).execute(randomUUID());
      expect(result.status).toBe(200);
      expect((await readSeatsSettings(env)).config.workers[workerSeatId(next)]!.model).toBe(addedModel);
    }
    const gpt = { ...worker, model: 'magpie/codex/gpt-6.3-astra', effort: 'high' };
    expect((await route.decode({ expected_revision: (await readSeatsSettings(env)).config.revision, seats: { ...section, workers: only(gpt) } }, []).execute(randomUUID())).status).toBe(200);
    expect((await readSeatsSettings(env)).config.workers[workerSeatId(gpt)]).toMatchObject({ runtime: 'pi', model: gpt.model, effort: 'high' });
    expect((await route.decode({ expected_revision: (await readSeatsSettings(env)).config.revision, seats: { ...section, reviewer: { ...section.reviewer!, runtime: 'pi', model: 'zai/glm-5.3' } } }, []).execute(randomUUID())).status).toBe(200);
    expect((await readSeatsSettings(env)).config.reviewer).toMatchObject({ runtime: 'pi', model: 'zai/glm-5.3' });
    // A well-shaped custom ID outside the recommendations still saves (#3250).
    const custom = { ...worker, model: 'magpie/other' };
    expect((await route.decode({ expected_revision: (await readSeatsSettings(env)).config.revision, seats: { ...section, workers: only(custom) } }, []).execute(randomUUID())).status).toBe(200);
    expect((await readSeatsSettings(env)).config.workers[workerSeatId(custom)]!.model).toBe('magpie/other');
    const current = (await readSeatsSettings(env)).config.revision;
    for (const forbidden of [
      'magpie',
      'magpie/anthropic/claude-opus-4-6',
      'magpie/google/gemini-4-neon',
      'openrouter/anthropic/claude-sonnet-5',
      'cursor/claude-sonnet-5',
      'gemini-app/gemini-neon',
      'anthropic/claude-opus-4-6',
      'google/gemini-2.5-pro',
    ]) {
      const refused = { ...worker, model: forbidden };
      expect(() => route.decode({ expected_revision: current, seats: { ...section, workers: only(refused) } }, []), forbidden)
        .toThrow(`seats_settings_request_invalid: seats.workers.${workerSeatId(refused)}.model`);
    }
    const ultra = { ...worker, model: 'google-ai-ultra/gemini-4-neon' };
    expect((await route.decode({ expected_revision: current, seats: { ...section, workers: only(ultra) } }, []).execute(randomUUID())).status).toBe(200);
  });

  test.each([
    ['gatekeeper', 'pi', 'google-ai-ultra/gemini-4-carbon', 'high', ['pi', '--provider', 'google-ai-ultra', '--model', 'gemini-4-carbon', '--thinking', 'high']],
    ['worker', 'pi', 'google-ai-ultra/gemini-4-neon', 'high', ['pi', '--provider', 'google-ai-ultra', '--model', 'gemini-4-neon', '--thinking', 'high']],
    ['worker', 'pi', 'magpie/codex/gpt-6.3-astra', 'high', ['pi', '--provider', 'magpie', '--model', 'codex/gpt-6.3-astra', '--thinking', 'high']],
    ['gatekeeper', 'pi', 'magpie/codex/gpt-6.3-astra', 'high', ['pi', '--provider', 'magpie', '--model', 'codex/gpt-6.3-astra', '--thinking', 'high']],
    ['worker', 'codex', 'gpt-6.3-astra', 'high', ['codex', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']],
    ['gatekeeper', 'codex', 'gpt-6.3-astra', 'high', ['codex', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="high"']],
    ['worker', 'codex', 'gpt-6.3-astra', 'medium', ['codex', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"']],
  ] as const)('saves a %s on %s/%s at %s and builds its launch argv', async (kind, runtime, model, effort, expectedArgv) => {
    const seatConfig = {
      ...(kind === 'worker' ? PI_GEMINI_SEATS.workers[ASTRA]! : PI_GEMINI_SEATS.gatekeeper),
      runtime,
      model,
      effort,
    };
    const seatId = kind === 'worker' ? workerSeatId(seatConfig) : kind;
    const home = mkdtempSync(join(tmpdir(), 'seats-model-launch-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const gatekeeperFallback = { ...PI_GEMINI_SEATS.gatekeeper, runtime: 'codex' as const, model: 'gpt-6-astra' };
    writeFileSync(join(home, '.repo-harness', 'config.json'), JSON.stringify({ agents: PANE_AGENTS,
      seats: { ...PI_GEMINI_SEATS, 'gatekeeper-fallback': gatekeeperFallback } }));
    const env = { HOME: home }, before = (await readSeatsSettings(env)), route = seatsSettingsWriteRoute(env);
    const { revision, ...section } = before.config;
    const next = kind === 'worker' ? { ...section, workers: { ...section.workers, [seatId]: seatConfig } } : { ...section, gatekeeper: seatConfig };
    const saved = await route.decode({ expected_revision: revision, seats: next }, []).execute(randomUUID());
    expect(saved.status).toBe(200);
    const storedConfig = (await readSeatsSettings(env)).config;
    const stored = kind === 'worker' ? storedConfig.workers[seatId]! : storedConfig.gatekeeper!;
    expect(storedConfig['gatekeeper-fallback']?.model).toBe('gpt-6-astra');
    expect(stored).toMatchObject({ runtime, model, effort });
    const launch = buildSeatLaunch(kind === 'worker' ? workerSeatId(stored) : 'gatekeeper', stored, 'seats');
    expect(launch.runtime).toBe(runtime);
    const start = launch.argv.indexOf(runtime);
    expect(launch.argv.slice(start, start + expectedArgv.length)).toEqual([...expectedArgv]);
  });

  test.each([
    ['orchestrator', 'pi', 'magpie/codex/gpt-6.3-astra'],
    ['orchestrator', 'codex', 'gpt-6.3-astra'],
  ] as const)('refuses a %s on %s/%s at save', (seat, runtime, model) => {
    const config = { ...PI_GEMINI_SEATS[seat], runtime, model, effort: 'medium' };
    const route = seatsSettingsWriteRoute();
    expect(() => route.decode({ expected_revision: 'absent', seats: { ...PI_GEMINI_SEATS, [seat]: config } }, []))
      .toThrow('seats_settings_request_invalid');
  });

  test.each([
    ['codex', 'gpt-6.3-astra'],
    ['pi', 'magpie/codex/gpt-6.3-astra'],
  ] as const)('accepts Astra on %s/%s for the worker and all review seats at save', (runtime, model) => {
    for (const seat of ['worker', 'gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const) {
      const config = { ...(seat === 'worker' ? PI_GEMINI_SEATS.workers[ASTRA]! : PI_GEMINI_SEATS[seat] ?? PI_GEMINI_SEATS.gatekeeper), runtime, model, effort: 'medium' };
      const id = workerSeatId(config);
      const seats = seat === 'worker' ? { ...PI_GEMINI_SEATS, workers: { [id]: config } } : { ...PI_GEMINI_SEATS, [seat]: config };
      expect(seatsSettingsWriteRoute().decode({ expected_revision: 'absent', seats: currentSeatsConfig(seats) }, []).operation).toBe('settings_seats');
      const decoded = decodeSeatsConfig(seats);
      expect(seat === 'worker' ? decoded.workers[id] : decoded[seat]).toEqual(config);
    }
  });

  test('Pi models require a provider and model id', () => {
    const route = seatsSettingsWriteRoute();
    for (const model of ['deepseek', '/deepseek', 'magpie/']) {
      const worker = { ...newWorkerSeat({ runtime: 'pi', model, effort: null }) };
      expect(() => decodeSeatsConfig({ ...DEFAULT_SEATS_CONFIG, workers: { [workerSeatId(worker)]: worker } })).toThrow(`seats_config_invalid: seats.workers.${workerSeatId(worker)}.model`);
      const seats = { ...DEFAULT_SEATS_CONFIG, workers: { [workerSeatId(worker)]: worker } };
      expect(() => route.decode({ expected_revision: 'absent', seats: currentSeatsConfig(seats) }, [])).toThrow('seats_settings_request_invalid');
    }
  });

  test('review seats reject write tools at the decoder boundary', () => {
    const route = seatsSettingsWriteRoute();
    for (const id of ['gatekeeper', 'gatekeeper-fallback', 'reviewer'] as const) {
      const seat = DEFAULT_SEATS_CONFIG[id] ?? { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi', model: 'magpie/cursor/deepseek-v41-flash-1017', effort: null };
      expect(decodeSeatsConfig({ ...DEFAULT_SEATS_CONFIG, [id]: seat })[id]).toEqual(seat);
      for (const patch of ['edit', 'gh', 'mcp', 'tasks'].map(tool => ({ tools: ['read', tool].sort() }))) {
        const seats = { ...DEFAULT_SEATS_CONFIG, [id]: { ...seat, ...patch } };
        expect(() => decodeSeatsConfig(seats), `${id} ${JSON.stringify(patch)}`).toThrow('seats_config_invalid');
        expect(() => route.decode({ expected_revision: 'absent', seats }, [])).toThrow('seats_settings_request_invalid');
      }
    }
  });

  test('malformed present values stay invalid when introduced keys are missing', () => {
    const { routing: _routing, ...withoutRouting } = DEFAULT_SEATS_CONFIG;
    const { gatekeeper: _gatekeeper, ...withoutGatekeeper } = DEFAULT_SEATS_CONFIG;
    for (const seats of [{ ...withoutRouting, orchestrator: {} }, { ...withoutGatekeeper, routing: {} }]) {
      expect(() => decodeSeatsConfig(seats)).toThrow('seats_config_invalid');
    }
  });

  test('old stored sections require update and GET exposes all seats and routing ranges', async () => {
    const original = { orchestrator: DEFAULT_SEATS_CONFIG.orchestrator, worker: RETIRED_WORKER };
    expect(() => decodeSeatsConfig(original)).toThrow(expect.objectContaining({ code: 'seats_config_migration_required', next_action: 'rh update' }));
    expect(SEATS_CONFIGURATION_FAILURES.seats_config_migration_required.next_action).toBe('rh update');
    expect(() => decodeSeatsConfig({ ...original, extra: {} })).toThrow('seats_config_invalid');
    expect(() => decodeSeatsConfig({ worker: original.worker })).toThrow(expect.objectContaining({ code: "seats_config_migration_required" }));
    const home = mkdtempSync(join(tmpdir(), 'seats-contract-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const settings = (await readSeatsSettings({ HOME: home }));
    expect(Object.keys(settings.defaults)).toEqual([...CURRENT_ROLE_SEAT_IDS, 'workers', 'routing']);
    expect(settings.ranges.worker).toMatchObject({ tools: expect.arrayContaining(['edit', 'gh', 'net', 'read', 'shell']) });
    for (const id of ['gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const) expect(settings.ranges.seats[id]).toEqual({ tools: ['net', 'read', 'shell'],
      models: [
        { runtime: 'codex', model: 'gpt-6.3-astra' }, { runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra' },
        { runtime: 'claude', model: 'opus' },
        ...(id === 'gatekeeper' ? [{ runtime: 'agy' as const, model: 'gemini-4-carbon-high' }] : []),
        ...['low', 'medium', 'high', 'xhigh'].map(effort => ({ runtime: 'agy' as const, model: `gemini-helium-${effort}` })),
        { runtime: 'pi', model: 'google-ai-ultra/gemini-helium' },
        { runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash' }, { runtime: 'pi', model: 'zai/glm-5.3-flash' },
        ...(id === 'reviewer' ? [{ runtime: 'pi' as const, model: 'magpie/zcode/GLM-5.4' }] : []),
      ] });
    expect(settings.defaults['gatekeeper-fallback']).toBeNull();
    expect(Object.hasOwn(settings.defaults, "council")).toBe(false);
    expect(settings.defaults.workers).toEqual({});
    expect(Object.hasOwn(settings.ranges.seats, "council")).toBe(false);
    for (const id of CURRENT_ROLE_SEAT_IDS.filter(id => id !== 'gatekeeper-fallback')) {
      expect(settings.defaults[id]?.tools).toEqual(expect.arrayContaining(['net']));
    }
  });

  test('the write route stores the full section and round-trips routing with Pi disabled', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-contract-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    const agents = { ...PANE_AGENTS, enabled: ['claude', 'codex'] };
    const originalSeats = { orchestrator: DEFAULT_SEATS_CONFIG.orchestrator, worker: RETIRED_WORKER, 'worker-light': RETIRED_LIGHT };
    writeFileSync(path, JSON.stringify({ agents, security: { mode: 'strict' }, seats: originalSeats }));
    const env = { HOME: home };
    await expect(readSeatsSettings(env)).rejects.toMatchObject({ code: 'seats_config_migration_required' });
    expect(migrateSeatsConfiguration(env, undefined, undefined, () => [])).toBe(true);
    const migratedBytes = readFileSync(path, 'utf8');
    expect(migrateSeatsConfiguration(env, undefined, undefined, () => [])).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(migratedBytes);
    const before = (await readSeatsSettings(env));
    const decoded = decodeSeatsConfig(JSON.parse(migratedBytes).seats);
    const STORED = workerSeatId(RETIRED_WORKER);
    expect(decoded.orchestrator).toEqual(originalSeats.orchestrator);
    expect(decoded.workers).toEqual({ ...only(RETIRED_WORKER), [HELIUM]: RETIRED_LIGHT });
    expect(decoded.routing).toEqual({ ...DEFAULT_SEATS_CONFIG.routing, normal: routeList(STORED), fast: routeList(HELIUM, STORED) });
    const routing: SeatRoutingV1 = { ...before.config.routing, claude_saving_below_remaining: 30, claude_hyper_at_or_above_remaining: 60, codex_credit_mode: 'review', codex_credit_floor: 2000,
      normal: routeList(OPUS_HIGH, STORED), fast: routeList(ASTRA_HIGH, STORED), frontend: routeList(OPUS_HIGH) };
    const { revision: _revision, ...storedSection } = before.config;
    const section = { ...storedSection,
      workers: { [STORED]: storedSection.workers[STORED]!, ...workerSeats({ runtime: 'codex', model: 'gpt-6.3-astra', effort: 'high' }, { runtime: 'claude', model: 'opus', effort: 'high' }) },
      gatekeeper: { ...storedSection.gatekeeper, runtime: 'codex' as const, model: 'gpt-6.3-astra' },
      routing };
    const response = await seatsSettingsWriteRoute(env).decode({ expected_revision: before.config.revision, seats: section }, []).execute(randomUUID());
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ config_revision: sha256(path), changed_keys: [
      `seats.workers.${HELIUM}`,
      `seats.workers.${ASTRA_HIGH}`, `seats.workers.${OPUS_HIGH}`,
      'seats.routing.normal', 'seats.routing.fast', 'seats.routing.frontend', 'seats.routing.claude_saving_below_remaining', 'seats.routing.claude_hyper_at_or_above_remaining',
      'seats.routing.codex_credit_mode', 'seats.routing.codex_credit_floor'] });
    const after = (await readSeatsSettings(env));
    expect(after.config).toEqual({ revision: sha256(path), ...section });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ agents, security: { mode: 'strict' }, seats: { ...section, orchestrator: decoded.orchestrator } });
  });

  test('the update migration refuses invalid sections without writing', () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-migration-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    for (const seats of [
      { orchestrator: {}, worker: { ...RETIRED_WORKER, runtime: 'unknown-active-runtime' } },
      { orchestrator: DEFAULT_SEATS_CONFIG.orchestrator, worker: RETIRED_WORKER, extra: {} },
    ]) {
      const original = JSON.stringify({ seats });
      writeFileSync(path, original);
      expect(() => migrateSeatsConfiguration({ HOME: home }, undefined, undefined, () => [])).toThrow('seats_config_invalid');
      expect(readFileSync(path, 'utf8')).toBe(original);
    }
  });

  test('routing accepts percent thresholds and the credit mode range and rejects old stored fields on save', () => {
    const route = seatsSettingsWriteRoute();
    for (const field of ['claude_saving_below_remaining', 'claude_hyper_at_or_above_remaining']) {
      for (const value of [0, 100, 25.5]) expect(decodeSeatsConfig({ ...DEFAULT_SEATS_CONFIG,
        routing: { ...DEFAULT_SEATS_CONFIG.routing, [field]: value } }).routing[field as keyof SeatRoutingV1]).toBe(value);
      for (const value of [-1, 101, null, '20']) expect(() => route.decode({ expected_revision: 'absent', seats: {
        ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing, [field]: value },
      } }, [])).toThrow('seats_settings_request_invalid');
    }
    // The exhaustion line has its own range (#2909); see EXHAUSTED_AT_OR_ABOVE_USED_RANGE.
    for (const [field, valid, refused] of [['codex_credit_mode', ['off', 'review', 'all'], ['on', null]], ['codex_credit_floor', [0, 2000, 0.5], [-1, '2000', null]],
      ['exhausted_at_or_above_used', [50, 95, 100], [49, 101, null, '95']]] as const) {
      for (const value of valid) expect(decodeSeatsConfig({ ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing, [field]: value } }).routing[field]).toBe(value);
      for (const value of refused) expect(() => route.decode({ expected_revision: 'absent', seats: {
        ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing, [field]: value },
      } }, [])).toThrow('seats_settings_request_invalid');
    }
    for (const field of ['mode', 'hyper', 'codex_hyper_at_or_above_remaining', 'agy_saving_below_remaining']) expect(() => route.decode({ expected_revision: 'absent', seats: {
      ...DEFAULT_SEATS_CONFIG, routing: { ...DEFAULT_SEATS_CONFIG.routing, [field]: field === 'mode' ? 'hyper' : field === 'hyper' ? {} : 50 },
    } }, [])).toThrow('seats_settings_request_invalid');
  });

  test('routing refuses unknown, duplicate, ill-formed and non-worker routes and accepts an empty list and equal priorities', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-contract-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, '.repo-harness'));
    const path = join(home, '.repo-harness', 'config.json');
    const original = JSON.stringify({ agents: PANE_AGENTS, seats: PI_GEMINI_SEATS });
    writeFileSync(path, original);
    const env = { HOME: home }, { revision, ...seats } = (await readSeatsSettings(env)).config, route = seatsSettingsWriteRoute(env);
    const decode = (patch: Record<string, unknown>, workers = seats.workers) => route.decode({ expected_revision: revision, seats: {
      ...seats, workers, routing: { ...seats.routing, ...patch },
    } }, []);
    for (const [task, candidates] of [
      ['fast', [{ seat: 'worker-ghost-high', priority: 1 }]], ['fast', [{ seat: ASTRA, priority: 1 }, { seat: ASTRA, priority: 2 }]],
      ['fast', [{ seat: 'orchestrator', priority: 1 }]], ['frontend', [{ seat: ASTRA, priority: 0 }]], ['frontend', [{ seat: ASTRA, priority: 1.5 }]],
      ['normal', [ASTRA]],
    ]) expect(() => decode({ [task as string]: candidates })).toThrow('seats_settings_request_invalid');
    const { [NEON]: _removed, ...withoutNeon } = seats.workers;
    expect(() => decode({ fast: routeList(NEON) }, withoutNeon)).toThrow('seats_settings_request_invalid');
    expect(decode({ fast: [] }).operation).toBe('settings_seats');
    expect(decode({ fast: [{ seat: ASTRA, priority: 1 }, { seat: NEON, priority: 1 }] }).operation).toBe('settings_seats');
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  test('saving a route with a Pi DeepSeek worker preserves the configuration and the frontend list selects it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'seats-save-decoder-')), dir = join(home, '.repo-harness'), path = join(dir, 'config.json'), env = { HOME: home };
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const deepseek = { ...newWorkerSeat({ runtime: 'pi', model: 'magpie/cursor/deepseek-v41-flash-1017', effort: null }) };
    const id = workerSeatId(deepseek);
    const workers = { ...PI_GEMINI_SEATS.workers, [id]: deepseek };
    const written = JSON.stringify({ agents: PANE_AGENTS, seats: { ...PI_GEMINI_SEATS, workers,
      routing: { ...PI_GEMINI_SEATS.routing, frontend: routeList(ASTRA) } } });
    mkdirSync(dir); writeFileSync(path, written);
    const { revision, seats } = readSeatsConfiguration(env);
    const saved = await applySeatsSettings({ expected_revision: revision, seats: { ...seats, routing: { ...seats.routing, frontend: routeList(id) } } }, env);
    const { seats: stored } = readSeatsConfiguration(env);
    expect(stored.workers[id]).toEqual(seats.workers[id]);
    expect(selectSeatRoute('frontend', stored, seatAccountQuotas([], stored.routing))).toMatchObject({ id });
    expect((await applySeatsSettings({ expected_revision: saved.config_revision, seats: { ...stored, reviewer: { ...stored.reviewer, effort: 'medium' } } }, env)).changed_keys).toEqual(['seats.reviewer.effort']);
  });

});

describe('seat settings routes', () => {
  test('Settings and CLI repair a forbidden stored seat route; an owner override keeps its route', async () => {
    const forbidden = 'amazon-bedrock/us.anthropic.claude-opus-5-5';
    const gatekeeper = { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'pi' as const, model: forbidden };
    const override = {
      runtime: 'pi', model: forbidden, effort: 'high',
      authorized_at: '2026-11-27T15:30:00.000Z',
    };
    const harness = await startHarness({
      agents: PANE_AGENTS,
      seats: { ...PI_GEMINI_SEATS, gatekeeper, reviewer: gatekeeper },
      seat_overrides: { gatekeeper: override, 'gatekeeper-light': { ...override, active: false } },
    });
    const env = { HOME: harness.home };
    expect(() => readSeatsConfiguration(env)).toThrow('seats.gatekeeper.model');
    expect((await readSeatsSettings(env)).config.gatekeeper.model).toBe(forbidden);
    expect(readSeatOverridesSettings(env).overrides['gatekeeper-light']?.model).toBe(forbidden);
    await setSeat('reviewer', { runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, env);
    const { revision, ...section } = (await readSeatsSettings(env)).config;
    const saved = await seatsSettingsWriteRoute(env).decode({
      expected_revision: revision, seats: { ...section, gatekeeper: DEFAULT_SEATS_CONFIG.gatekeeper },
    }, []).execute(randomUUID());
    expect(saved.status).toBe(200);
    expect(readSeatsConfiguration(env).seats.gatekeeper.model).toBe(forbidden);
    const { config_revision } = readSeatOverridesSettings(env);
    const first = revokeSeatOverride({ expected_revision: config_revision, seat: 'gatekeeper', owner_approved: true }, env);
    revokeSeatOverride({ expected_revision: first.config_revision, seat: 'gatekeeper-light', owner_approved: true }, env);
    expect(readSeatsConfiguration(env).seats.gatekeeper).toEqual(DEFAULT_SEATS_CONFIG.gatekeeper);
    expect(readSeatsConfiguration(env).seats.reviewer.model).toBe('gpt-6.3-astra');
  });

  test.each([
    ['codex', 'gpt-6.2-sol'], ['pi', 'magpie/codex/gpt-6.2-sol'],
  ] as const)('upgrades a saved %s worker and removes gatekeeper-deep in one migration', async (runtime, model) => {
    const worker = { ...RETIRED_WORKER, runtime, model };
    const moved = { ...worker, model: runtime === 'pi' ? 'magpie/codex/gpt-6.3-astra' : 'gpt-6.3-astra' };
    const id = workerSeatId(moved);
    const { workers: _workers, routing: _routing, ...roles } = DEFAULT_SEATS_CONFIG;
    const harness = await startHarness({ agents: ALL_PANE_AGENTS, seats: {
      ...roles, worker,
      'gatekeeper-deep': { ...DEFAULT_SEATS_CONFIG.gatekeeper, model: 'gpt-6.2-sol' },
    } });
    const env = { HOME: harness.home };
    expect(migrateSeatsConfiguration(env, undefined, undefined, () => [])).toBe(true);
    expect(JSON.parse(readFileSync(harness.configPath, 'utf8')).seats).toEqual({
      ...DEFAULT_SEATS_CONFIG, workers: { [id]: moved }, routing: { ...DEFAULT_SEATS_CONFIG.routing, normal: routeList(id), fast: routeList(id) },
    });
    expect(migrateSeatsConfiguration(env, undefined, undefined, () => [])).toBe(false);

    const { revision, ...section } = (await seats(harness)).config;
    expect(section.workers[id]).toEqual(moved);
    const saved = await post(harness, { expected_revision: revision, seats: section }, 'seats');
    expect(saved.status).toBe(200);
    expect((await seats(harness)).config.workers[id]).toEqual(moved);
  });

  test('saves agy on all workers (with gh on/off), gatekeeper, and gatekeeper-fallback, and refuses to disable its host while in use', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    installAgy(harness.home, [{ id: 'gemini-4-neon', efforts: ['high'] }, { id: 'gemini-helium', efforts: ['high', 'xhigh'] }]);
    expect((await seats(harness)).ranges.runtimes.find(range => range.id === 'agy')).toMatchObject({ enabled: true, effort: true });
    const workerGhOn = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null, advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const;
    for (const retiredTool of ['schedule', 'tasks'] as const) {
      const { revision, ...section } = (await seats(harness)).config;
      const refused = await post(harness, { expected_revision: revision, seats: { ...section, workers: only({ ...workerGhOn, tools: [...workerGhOn.tools, retiredTool].sort() }) } }, 'seats');
      expect(refused.status).toBe(422);
      expect((await refused.json()).error.code).toBe('seat_tool_not_allowed');
    }
    for (const [model, effort] of [['gemini-4-neon-high', 'high'], ['well-shaped-free-model', null]] as const) {
      const { revision, ...section } = (await seats(harness)).config;
      const next = { ...workerGhOn, model, effort };
      const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(next) } }, 'seats');
      expect(response.status).toBe(200);
      expect((await seats(harness)).config.workers[workerSeatId(next)]).toEqual(next);
    }
    const orchestrator = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null, advisor_model: null, tools: ['gh', 'mcp', 'net', 'read', 'shell', 'tasks'] } as const;
    const council = { runtime: 'agy', model: 'gemini-4-carbon-high', effort: null, advisor_model: null, tools: ['net', 'read', 'shell'] } as const;
    const workerGhOff = { runtime: 'agy', model: 'gemini-helium-xhigh', effort: 'xhigh', advisor_model: null, tools: ['edit', 'net', 'read', 'shell'] } as const;
    const workerXhigh = { ...workerGhOn, model: 'gemini-4-neon-xhigh' } as const;
    const fallback = { runtime: 'agy', model: 'gemini-helium-xhigh', effort: null, advisor_model: null, tools: ['net', 'read', 'shell'] } as const;
    const gatekeeper = { ...fallback, model: 'gemini-4-neon-xhigh' } as const;
    {
      const { revision, ...section } = (await seats(harness)).config;
      const response = await post(harness, { expected_revision: revision, seats: {
        ...section,
        workers: { ...only(workerGhOn), ...only(workerXhigh), ...only(workerGhOff) },
        gatekeeper,
        'gatekeeper-fallback': fallback,
      } }, 'seats');
      expect(response.status).toBe(200);
      const updated = (await seats(harness)).config;
      expect(Object.hasOwn(updated, "orchestrator")).toBe(false);
      expect(Object.hasOwn(updated, "council")).toBe(false);
      expect(updated.workers).toEqual({ ...only(workerGhOn), ...only(workerXhigh), ...only(workerGhOff) });
      expect(updated.gatekeeper).toEqual(gatekeeper);
      expect(updated['gatekeeper-fallback']).toEqual(fallback);
    }
    const { config: { revision } } = await settings(harness);
    const disabled = await post(harness, { expected_revision: revision, changes: [{ runtime: 'antigravity', enabled: false, uses: [] }] });
    expect(disabled.status).toBe(422);
    expect((await disabled.json()).error.code).toBe('runtime_in_use');
  });

  test.each([
    ['gatekeeper', { tools: ['edit', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['reviewer', { tools: ['gh', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['worker', { model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] }, 'seat_model_invalid'],
    ['worker', { model: 'Malformed model', tools: ['edit', 'gh', 'net', 'read', 'shell'] }, 'seat_model_invalid'],
    ['worker', { effort: 'medium', tools: ['edit', 'gh', 'net', 'read', 'shell'] }, 'seat_effort_invalid'],
    ['worker', { advisor_model: 'opus', tools: ['edit', 'gh', 'net', 'read', 'shell'] }, 'seat_model_invalid'],
    ['gatekeeper', { tools: ['edit', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['gatekeeper-fallback', { tools: ['edit', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['worker', { tools: ['gh', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['worker', { tools: ['edit', 'gh', 'mcp', 'net', 'read', 'shell'] }, 'seat_tool_not_allowed'],
    ['worker', { tools: ['edit', 'gh', 'net', 'read', 'shell', 'tasks'] }, 'seat_tool_not_allowed'],
    ['worker', { tools: ['edit', 'gh', 'net', 'read', 'schedule', 'shell'] }, 'seat_tool_not_allowed'],
    ['worker', { model: 'well-shaped-free-model', effort: 'unsupported', tools: ['edit', 'gh', 'net', 'read', 'shell'] }, 'seat_effort_invalid'],
  ] as const)('refuses an invalid agy seat field on %s (%j)', async (id, patch, code) => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    const { revision, ...section } = (await seats(harness)).config;
    const agy = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null, advisor_model: null, ...patch };
    const response = await post(harness, { expected_revision: revision, seats: { ...section, ...(id === 'worker' ? { workers: only(agy as SeatConfigV1) } : { [id]: agy }) } }, 'seats');
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.code).toBe(code);
    expect(sha256(harness.configPath)).toBe(revision);
  });

  test('read-only agy workers of the retired shape survive update without silent edits and allow unrelated saves and explicit edit opt-in', async () => {
    const readOnly = ['net', 'read', 'shell'] as const;
    const neonSeat = { runtime: 'agy', model: 'gemini-4-neon-high', advisor_model: null, effort: null, tools: readOnly } as const satisfies SeatConfigV1;
    const lightSeat = { ...neonSeat, model: 'gemini-helium-xhigh' } as const;
    const harness = await startHarness({
      agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] },
      seats: { orchestrator: DEFAULT_SEATS_CONFIG.orchestrator, 'worker-neon': neonSeat, 'worker-light': lightSeat },
    });
    // rh update must not fail or silently add edit/gh to read-only agy worker seats.
    expect(migrateSeatsConfiguration({ HOME: harness.home }, undefined, undefined, () => [])).toBe(true);

    const read = await seats(harness);
    expect(read.config.workers).toEqual({ [NEON_AGY]: neonSeat, [HELIUM]: lightSeat });
    expect(Object.hasOwn(read.config, 'orchestrator')).toBe(false);

    // Saving an unrelated seat keeps read-only agy worker tools intact.
    const { revision, ...section } = read.config;
    const unrelatedSave = await post(harness, {
      expected_revision: revision,
      seats: { ...section, reviewer: { ...section.reviewer, effort: 'xhigh' } },
    }, 'seats');
    expect(unrelatedSave.status).toBe(200);
    const afterUnrelated = await seats(harness);
    expect(afterUnrelated.config.reviewer.effort).toBe('xhigh');
    expect(afterUnrelated.config.workers[NEON_AGY]!.tools).toEqual(readOnly);

    // Explicitly enabling edit on the neon worker saves cleanly.
    const { revision: rev2, ...section2 } = afterUnrelated.config;
    const enableEdit = await post(harness, {
      expected_revision: rev2,
      seats: { ...section2, workers: { ...section2.workers, [NEON_AGY]: { ...section2.workers[NEON_AGY]!, tools: ['edit', 'net', 'read', 'shell'] } } },
    }, 'seats');
    expect(enableEdit.status).toBe(200);
    expect((await seats(harness)).config.workers[NEON_AGY]!.tools).toEqual(['edit', 'net', 'read', 'shell']);
  });

  test('an agy seat effort must be on the catalog menu of its model, and the ranges carry that menu', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    installAgy(harness.home, [{ id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] }, { id: 'gemini-4-carbon', efforts: 'unavailable' }]);
    const read = await seats(harness);
    expect(read.ranges.agy_models).toContainEqual({ id: 'gemini-helium', efforts: ['low', 'medium', 'high', 'xhigh'] });
    expect(read.ranges.agy_models).toContainEqual({ id: 'gemini-4-carbon', efforts: null });
    const { revision, ...section } = read.config;
    const worker = { runtime: 'agy', model: 'gemini-helium', effort: 'max', advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const;
    const refused = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(worker) } }, 'seats');
    expect([refused.status, (await refused.json()).error.code]).toEqual([422, 'seat_effort_invalid']);
    expect(sha256(harness.configPath)).toBe(revision);
    // agy lists carbon without its menu: the effort cannot be checked, which is not an invalid effort.
    const unverified = await post(harness, { expected_revision: revision, seats: { ...section, workers: only({ ...worker, model: 'gemini-4-carbon', effort: 'high' }) } }, 'seats');
    expect([unverified.status, (await unverified.json()).error.code]).toEqual([503, 'seat_effort_unverified']);
    const saved = await post(harness, { expected_revision: revision, seats: { ...section, workers: only({ ...worker, effort: 'high' }) } }, 'seats');
    expect(saved.status).toBe(200);
  });

  test('an agy catalog refusal names the seat field and keeps the submitted model out of the body and the audit', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    installAgy(harness.home, [{ id: 'gemini-helium', efforts: ['high'] }]);
    const token = '0123456789abcdef0123456789abcdef01234567';
    const { revision, ...section } = (await seats(harness)).config;
    const gatekeeper = { runtime: 'agy', model: token, effort: 'high', advisor_model: null, tools: ['net', 'read', 'shell'] } as const;
    const refused = await post(harness, { expected_revision: revision, seats: { ...section, gatekeeper } }, 'seats');
    const body = await refused.text();
    expect([refused.status, JSON.parse(body).error.code]).toEqual([422, 'seat_effort_invalid']);
    expect(JSON.parse(body).error.message).toContain('seats.gatekeeper.model');
    expect(body).not.toContain(token);
    expect(readFileSync(operatorAuditPath({ REPO_HARNESS_HOME: harness.harnessHome }), 'utf8')).not.toContain(token);
  });

  test('a held host probe for absent seats keeps operator quota off the event loop (#4031)', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    const release = join(harness.home, 'release-seat-pool');
    installAgy(harness.home, [{ id: 'gemini-4-neon', efforts: ['xhigh'] }], release);
    const waitHeld = async () => {
      for (const deadline = Date.now() + 30_000; !existsSync(`${release}.held`);) {
        if (Date.now() > deadline) throw new Error('the host probe did not start');
        await Bun.sleep(20);
      }
    };

    // GET /api/v1/quota resolves absent seats off-thread so /healthz keeps answering while held.
    const pendingQuota = fetch(`${harness.server.url}${OPERATOR_QUOTA_PATH}`);
    await waitHeld();
    expect((await fetch(`${harness.server.url}/healthz`)).status).toBe(200);
    writeFileSync(release, '');
    const quotaResponse = await pendingQuota;
    expect(quotaResponse.status).toBe(200);
  });

  test('active owner overrides with absent seats apply to the Settings preset seat in readSeatsConfiguration (#4031)', async () => {
    const harness = await startHarness({ agents: { enabled: ['claude', 'pi'], uses: { review: [] } } });
    const env = { HOME: harness.home, REPO_HARNESS_HOME: harness.harnessHome };
    const { config_revision: rev1 } = decodeSeatOverridesResponse(await (await fetch(`${harness.server.url}/api/v1/settings/seats/overrides`)).json());
    const setOverride = (expected_revision: string, seat: string, runtime: string, model: string, effort: string) =>
      fetch(`${harness.server.url}/api/v1/settings/seats/overrides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
        body: JSON.stringify({ request_id: randomUUID(), expected_revision, seat, runtime, model, effort, owner_approved: true }),
      });
    const first = await setOverride(rev1, 'gatekeeper-light', 'pi', 'google-ai-ultra/gemini-4-neon', 'high');
    expect(first.status).toBe(200);
    const { config_revision: rev2 } = await first.json();
    const second = await setOverride(rev2, 'reviewer', 'claude', 'sonnet', 'high');
    expect(second.status).toBe(200);

    const probes = [
      { id: 'claude' as const, installation: 'available' as const, sign_in: 'logged_in' as const, models: 'ok' as const, listed: [{ id: 'opus', disabled: false }] },
      emptySeatPoolProbe('codex', 'not_installed'),
      emptySeatPoolProbe('agy', 'not_installed'),
      { ...emptySeatPoolProbe('pi', 'available'), piProviders: { zai: 'signed_out' as const, magpie: 'provider_missing' as const, 'google-ai-ultra': 'available' as const } },
    ];
    const resolved = readSeatsConfiguration(env, { probes });
    // Overridden seats apply to DEFAULT_SEATS_CONFIG (Settings authority), never widening grants or breaking restrictions.
    expect(resolved.seats['gatekeeper-light']).toMatchObject({
      runtime: 'pi',
      model: 'google-ai-ultra/gemini-4-neon',
      tools: DEFAULT_SEATS_CONFIG['gatekeeper-light'].tools,
    });
    expect(resolved.seats.reviewer).toMatchObject({
      runtime: 'claude',
      model: 'sonnet',
      tools: DEFAULT_SEATS_CONFIG.reviewer.tools,
    });
    // Non-overridden seats still take detected host defaults.
    expect(resolved.seats.orchestrator).toMatchObject({ runtime: 'claude', model: 'opus' });
  });

  test('a held agy catalog read leaves the other operator routes answering', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    const release = join(harness.home, 'release-catalog');
    installAgy(harness.home, [{ id: 'gemini-helium', efforts: ['high'] }], release);
    const pending = fetch(`${harness.server.url}/api/v1/settings/seats`);
    for (const deadline = Date.now() + 30_000; !existsSync(`${release}.held`);) {
      if (Date.now() > deadline) throw new Error('the catalog read did not start');
      await Bun.sleep(20);
    }
    expect((await fetch(`${harness.server.url}/healthz`)).status).toBe(200);
    writeFileSync(release, '');
    const read = await pending;
    expect(read.status).toBe(200);
    expect(decodeSeatsSettings(await read.json()).ranges.agy_models).toContainEqual({ id: 'gemini-helium', efforts: ['high'] });
  });

  test('a catalog probe forces the auto-updater off and forwards only credential-free session values', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repo-harness-agy-probe-env-'));
    /** One stub that records its own environment, and the three real reads that reach it. */
    const observe = async (name: string, shell: Readonly<Record<string, string>>): Promise<{ update: string | null; routed: [string, string][]; credentials: string[] }[]> => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const record = join(dir, 'observed.jsonl');
      const agy = join(dir, 'agy');
      writeFileSync(agy, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({
  update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  routed: ${JSON.stringify(PROBE_ROUTED)}.flatMap(entry => process.env[entry] === undefined ? [] : [[entry, process.env[entry]]]),
  credentials: ${JSON.stringify(PROBE_CREDENTIALS)}.filter(entry => process.env[entry] !== undefined),
}) + '\\n');
${agyCatalogScript([{ id: 'gemini-helium', efforts: ['high'] }])}`, { mode: 0o755 });
      const env = { HOME: dir, PATH: process.env.PATH ?? '', OAR_ANTIGRAVITY_BIN: agy, AGY_CLI_DISABLE_AUTO_UPDATE: 'false', ...shell };
      // The worker thread, the catalog child, and the standalone installation reader reach the same stub.
      expect((await readAgyCatalogOffThread(env)).kind).toBe('available');
      expect((await readAgyInstallation({ env: agyEnvironment(env) })).kind).toBe('available');
      expect(probeAgySeat(env).kind).toBe('available');
      return readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    };
    try {
      const clean = {
        HTTP_PROXY: 'http://proxy.example:3128', https_proxy: 'socks5://proxy.example:1080', ALL_PROXY: 'socks5h://proxy.example:1080',
        NO_PROXY: 'localhost,127.0.0.1,.example', NODE_EXTRA_CA_CERTS: join(root, 'ca.pem'), SSL_CERT_FILE: join(root, 'ca.pem'),
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
        XDG_RUNTIME_DIR: join(root, 'run'), DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, 'bus')}`,
      };
      const forwarded = await observe('clean', {
        ...clean,
        AGY_LLM_GATEWAY_URL: 'https://gateway.example:8443',
        AGY_LLM_GATEWAY_CUSTOM: 'should-not-forward',
      });
      expect(forwarded.length).toBeGreaterThan(1);
      for (const row of forwarded) {
        expect(row.update).toBe('true');
        expect(row.credentials).toEqual([]);
        expect(Object.fromEntries(row.routed)).toEqual(clean);
      }
      const refused = await observe('credentialed', {
        http_proxy: 'http://user:pass@proxy.example:3128', HTTPS_PROXY: 'https://user:pass@proxy.example:8443',
        all_proxy: 'http://proxy.example:1080?token=secret', no_proxy: 'proxy.example?token=secret',
        AGY_LLM_GATEWAY_URL: 'https://gateway.example/v1?token=secret',
        GEMINI_API_KEY: 'synthetic-gemini', GOOGLE_API_KEY: 'synthetic-google', AGY_LLM_GATEWAY_API_KEY: 'synthetic-gateway',
      });
      expect(refused.length).toBeGreaterThan(1);
      for (const row of refused) {
        expect(row.update).toBe('true');
        expect(row.routed).toEqual([]);
        expect(row.credentials).toEqual([]);
      }
      // A bypass list that spaces its entries still holds: dropping it would send an internal host through the proxy.
      const spaced = await observe('no-proxy-spaces', {
        HTTPS_PROXY: 'http://proxy.example:3128', NO_PROXY: 'localhost, .googleapis.com', no_proxy: 'localhost, .corp.example',
      });
      expect(spaced.length).toBeGreaterThan(1);
      for (const row of spaced) {
        expect(row.update).toBe('true');
        expect(Object.fromEntries(row.routed)).toEqual({
          HTTPS_PROXY: 'http://proxy.example:3128', NO_PROXY: 'localhost,.googleapis.com', no_proxy: 'localhost,.corp.example',
        });
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === 'win32').each([
    ['1.5.19', true], ['1.5.18', false],
  ] as const)('agy %s cleans only the conversation created by the catalog probe when supported', async (version, cleans) => {
    const home = mkdtempSync(join(tmpdir(), 'rh-agy-probe-clean-'));
    const log = join(home, 'calls.jsonl');
    const agy = join(home, 'agy');
    const probeId = '8d34d850-014a-42e3-8dbb-8390eb02e814';
    const catalog = agyCatalogScript([{ id: 'gemini-4-hydrogen', efforts: ['high'] }], version)
      .replace("'catalog-test'", JSON.stringify(probeId));
    writeFileSync(agy, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const record = args => fs.appendFileSync(log, JSON.stringify(args) + '\\n');
record(args);
if (args[0] === 'acp') process.on('exit', () => record(['acp exited']));
if (args[0] === 'conversations') process.exit(3);
${catalog}`, { mode: 0o755 });
    try {
      const probe = await readAgyCatalogOffThread({ HOME: home, PATH: '', OAR_ANTIGRAVITY_BIN: agy });
      expect(probe).toMatchObject({ kind: 'available', models: expect.arrayContaining([{ id: 'gemini-4-hydrogen', efforts: ['high'] }]) });
      const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
      const closed = calls.findIndex(args => args[0] === 'acp exited');
      expect(closed).toBeGreaterThan(0);
      expect(calls.slice(closed + 1)).toEqual(cleans ? [['conversations', 'clean', '--yes', probeId]] : []);
      expect(calls.slice(0, closed).map(args => args[0])).toEqual(['--help', '--version', 'acp']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['NO_PROXY with spaces around its entries', { NO_PROXY: 'localhost, .googleapis.com' }, { NO_PROXY: 'localhost,.googleapis.com' }],
    ['no_proxy with spaces around its entries', { no_proxy: 'localhost, .corp.example' }, { no_proxy: 'localhost,.corp.example' }],
    ['NO_PROXY with internal whitespace', { NO_PROXY: 'local host' }, {}],
    ['NO_PROXY with whitespace and commas only', { NO_PROXY: ' , ' }, {}],
    ['NO_PROXY with a control character', { NO_PROXY: 'localhost,\n.corp' }, {}],
    ['NO_PROXY with a user marker', { NO_PROXY: 'localhost,@corp' }, {}],
    ['NO_PROXY with a query marker', { NO_PROXY: 'localhost,?token' }, {}],
    ['NO_PROXY with a fragment marker', { NO_PROXY: 'localhost,#corp' }, {}],
    ['a proxy URL with a trailing newline', { HTTPS_PROXY: 'http://proxy.example:3128\n' }, {}],
    ['a proxy URL with an empty query', { HTTPS_PROXY: 'http://proxy.example:3128?' }, {}],
    ['a proxy URL with an empty fragment', { HTTPS_PROXY: 'http://proxy.example:3128#' }, {}],
    ['a hostless SOCKS URL', { ALL_PROXY: 'socks5://' }, {}],
    ['a proxy URL with an empty user', { http_proxy: 'http://@proxy.example:3128' }, {}],
    ['a gateway path normalized to the root', { AGY_LLM_GATEWAY_URL: 'https://gateway.example/tenant/../' }, {}],
    ['an origin-only gateway on its default port', { AGY_LLM_GATEWAY_URL: 'https://gateway.example:443/' }, {}],
    ['a proxy URL with a path', { HTTP_PROXY: 'http://proxy.example:3128/some/path' }, { HTTP_PROXY: 'http://proxy.example:3128/some/path' }],
    ['a CA path with a control character', { NODE_EXTRA_CA_CERTS: '/tmp/ca.pem\n' }, {}],
    ['a CA path with an ASCII space', { NODE_EXTRA_CA_CERTS: '/tmp/My Certs/ca.pem' }, { NODE_EXTRA_CA_CERTS: '/tmp/My Certs/ca.pem' }],
  ] as const)('agyProbeEnv admits %s only as a credential-free value', (label, shell, expected) => {
    const probe = agyProbeEnv({ ...shell });
    expect(Object.fromEntries(Object.keys(shell).flatMap(name => probe[name] === undefined ? [] : [[name, probe[name]]])), label).toEqual(expected);
  });

  test('an unreadable agy catalog keeps a stored agy effort, refuses a changed one and accepts the Default', async () => {
    const worker = { runtime: 'agy', model: 'gemini-helium', effort: 'high', advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const;
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] }, seats: { ...DEFAULT_SEATS_CONFIG, workers: only(worker) } });
    installAgy(harness.home, 'signed_out');
    const read = await seats(harness);
    expect(read.ranges.agy_models).toBeNull();
    const { revision, ...section } = read.config;
    const unrelated = await post(harness, { expected_revision: revision, seats: { ...section, reviewer: { ...section.reviewer, effort: 'xhigh' } } }, 'seats');
    expect(unrelated.status).toBe(200);
    const { revision: next, ...stored } = (await seats(harness)).config;
    expect(stored.workers).toEqual(only(worker));
    const changed = await post(harness, { expected_revision: next, seats: { ...stored, workers: only({ ...worker, effort: 'medium' }) } }, 'seats');
    expect([changed.status, (await changed.json()).error.code]).toEqual([503, 'seat_effort_unverified']);
    const defaulted = await post(harness, { expected_revision: next, seats: { ...stored, workers: only({ ...worker, effort: null }) } }, 'seats');
    expect(defaulted.status).toBe(200);
  });

  test('an agy worker refuses before save when Antigravity is disabled', async () => {
    const harness = await startHarness({ agents: PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const worker = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null, advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] };
    const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(worker as SeatConfigV1) } }, 'seats');
    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe('seat_runtime_not_enabled');
  });

  test('saves agy on a worker and on review seats with their role tools', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] } });
    const workerHelium = { runtime: 'agy', model: 'gemini-helium-xhigh', effort: null, advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const;
    const fallbackHelium = { runtime: 'agy', model: 'gemini-helium-xhigh', effort: null, advisor_model: null, tools: ['net', 'read', 'shell'] } as const;
    for (const [id, entry] of [
      ['workers', workerHelium], ['gatekeeper-fallback', fallbackHelium],
      ['gatekeeper', { ...fallbackHelium, model: 'gemini-4-carbon-high' }], ['reviewer', fallbackHelium],
    ] as const) {
      const { revision, ...section } = (await seats(harness)).config;
      const value = id === 'workers' ? only(entry) : entry;
      const response = await post(harness, { expected_revision: revision, seats: { ...section, [id]: value } }, 'seats');
      expect(response.status).toBe(200);
      expect((await seats(harness)).config[id]).toEqual(value);
    }
  });

  test.each(['claude-opus-5-5-high', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])('recommends and saves agy %s on worker', async model => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { config: { revision, ...section }, ranges } = await seats(harness);
    expect(ranges.worker.models).toContainEqual({ runtime: 'agy', model });
    const worker = { runtime: 'agy', model, effort: null, advisor_model: null, tools: ['edit', 'gh', 'net', 'read', 'shell'] } as const;
    const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(worker) } }, 'seats');
    expect(response.status).toBe(200);
    expect((await seats(harness)).config.workers).toEqual(only(worker));
  });

  test('saves Codex on reviewer and worker, applies each sandbox mode, and refuses retired Orchestrator launch', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const route = { runtime: 'codex', model: 'custom-codex-model', effort: 'high' } as const;
    const reviewRoute={runtime:'codex',model:'gpt-6.3-astra',effort:'high'} as const;
    const response = await post(harness, { expected_revision: revision, seats: {
      ...section, reviewer: { ...section.reviewer, ...reviewRoute }, workers: only(newWorkerSeat(route)),
    } }, 'seats');
    expect(response.status).toBe(200);
    expect(Object.hasOwn((await seats(harness)).config, "orchestrator")).toBe(false);
    const env={ HOME: harness.home, REPO_HARNESS_HOME: harness.harnessHome, TMPDIR: realpathSync(tmpdir()), PATH: '' };
    const cli=resolve(import.meta.dir,'../../src/cli/index.ts');
    for (const [id,model,mode,flags] of [['reviewer',reviewRoute.model,'read-only',['--pr','42']],[workerSeatId(route),route.model,'workspace-write',[]]] as const) {
      const output=execFileSync(process.execPath,[cli,'seats','argv',id,...flags,'--json'],{env,encoding:'utf8'});
      const launch=JSON.parse(output);
      expect(launch.runtime).toBe('codex');
      expect(launch.argv).toEqual(expect.arrayContaining(['codex','-m',model,'model_reasoning_effort="high"',mode]));
      expect(launch.argv).not.toContain('danger-full-access');
      expect(launch.argv.filter((arg:string)=>arg.startsWith('REPO_HARNESS_SEAT_EDIT_SCOPE='))).toEqual([]);
    }
    const retired=spawnSync(process.execPath,[cli,'seats','argv','orchestrator','--json'],{env,encoding:'utf8'});
    expect([retired.status,retired.stdout,JSON.parse(retired.stderr).error]).toEqual([1,'','seat_retired']);
  });

  test('unchanged retired seat on a disabled host cannot block edits to current seats', async () => {
    const retired = { runtime: 'agy', model: 'gemini-4-neon-high', effort: null, advisor_model: null, tools: ['gh', 'mcp', 'net', 'read', 'shell', 'tasks'] } as const;
    const council = { runtime: 'agy', model: 'gemini-4-carbon-high', effort: null, advisor_model: null, tools: ['net', 'read', 'shell'] } as const;
    const harness = await startHarness({ agents: PANE_AGENTS, seats: { ...DEFAULT_SEATS_CONFIG, orchestrator: retired, council } });
    const { revision, ...section } = (await seats(harness)).config;
    const active = { ...section.reviewer, advisor_model: null };
    const worker = newWorkerSeat({ runtime: 'claude', model: 'sonnet', effort: 'high' });
    const response = await post(harness, { expected_revision: revision, seats: { ...section, reviewer: active, workers: only(worker) } }, 'seats');
    expect(response.status).toBe(200);
    const { revision: nextRevision, ...saved } = (await seats(harness)).config;
    expect(Object.hasOwn(saved, "orchestrator")).toBe(false);
    expect(Object.hasOwn(saved, "council")).toBe(false);
    expect(JSON.parse(readFileSync(harness.configPath, "utf8")).seats).toMatchObject({ orchestrator: retired, council });
    expect(saved.workers).toEqual(only(worker));
    const denied = await post(harness, { expected_revision: nextRevision, seats: { ...saved, reviewer: { ...saved.reviewer, runtime: 'agy', model: 'gemini-4-carbon-high', effort: null } } }, 'seats');
    expect(denied.status).toBe(422);
    expect((await denied.json()).error.code).toBe('seat_runtime_not_enabled');
  });

  test('settings GET and the browser decoder serve the cached pool, with a stale mark and no free model id in the pool', async () => {
    const freeModel = 'custom/private-settings-model';
    const freeWorker = newWorkerSeat({ runtime: 'pi', model: freeModel, effort: null });
    const freeId = workerSeatId(freeWorker);
    const config = { ...DEFAULT_SEATS_CONFIG, workers: only(freeWorker) };
    const harness = await startHarness({ agents: PANE_AGENTS, seats: config });
    const directory = join(harness.home, '.repo-harness', 'seats');
    const path = join(directory, 'pool.json');
    const endpoint = `${harness.server.url}/api/v1/settings/seats`;
    expect((await (await fetch(endpoint)).json()).model_pool).toBeUndefined();
    expect(existsSync(directory)).toBe(false);
    mkdirSync(directory);
    const pi = emptySeatPoolProbe('pi', 'available');
    const report = buildSeatPool(config, [pi], new Date().toISOString());
    const previous = { ...report, seats: report.seats.filter(row => row.seat !== 'reviewer') };
    writeFileSync(path, JSON.stringify(previous));
    expect((await (await fetch(endpoint)).json()).model_pool).toBeUndefined();
    writeFileSync(path, JSON.stringify(report));
    const ready = await (await fetch(endpoint)).json();
    expect(ready.model_pool).toEqual({ status: 'ready', report });
    expect(ready.config.workers[freeId].model).toBe(freeModel);

    const old = { ...report, collected_at: new Date(Date.now() - SEAT_POOL_STALE_MS).toISOString() };
    const edited = { ...old, models: old.models.map(entry => ({ ...entry, reason: freeModel, account: freeModel })),
      workers: old.workers.map(row => ({ ...row, configured: { ...row.configured, field: freeModel } })) };
    const written = JSON.stringify(edited);
    writeFileSync(path, written);
    const response = await fetch(endpoint);
    expect(response.status).toBe(200);
    const { model_pool, ...rest } = await response.json() as { model_pool?: { status: 'ready' | 'stale'; report: unknown }; [k: string]: unknown };
    const base = decodeSeatsSettings(rest);
    const settings = model_pool === undefined
      ? base
      : { ...base, model_pool: { status: model_pool.status, report: decodeSeatPool(model_pool.report) } };
    expect(settings.model_pool).toEqual({ status: 'stale', report: old });
    expect(settings.model_pool?.report.workers.find(row => row.seat === freeId)?.configured).toEqual({
      field: `seats.workers.${freeId}.model`, table_entry: false, in_pool: false, reason: 'outside_recommendations',
    });
    expect(JSON.stringify(settings.model_pool)).not.toContain(freeModel);
    expect(readFileSync(path, 'utf8')).toBe(written);
  });

  test('settings GET derives absent seats and defaults from the cached pool without overriding saved seats (#4031)', async () => {
    const harness = await startHarness({ agents: PANE_AGENTS });
    const directory = join(harness.home, '.repo-harness', 'seats');
    mkdirSync(directory, { recursive: true });
    const piMagpie = {
      ...emptySeatPoolProbe('pi', 'available'),
      piProviders: { zai: 'available' as const, magpie: 'available' as const, 'google-ai-ultra': 'provider_missing' as const },
    };
    const report = buildSeatPool(DEFAULT_SEATS_CONFIG, [
      emptySeatPoolProbe('claude', 'not_installed'),
      emptySeatPoolProbe('codex', 'not_installed'),
      emptySeatPoolProbe('agy', 'not_installed'),
      piMagpie,
    ], new Date().toISOString());
    writeFileSync(join(directory, 'pool.json'), JSON.stringify(report));

    const fetchSettings = async (target: Awaited<ReturnType<typeof startHarness>>) => {
      const { model_pool: _pool, ...rest } = await (await fetch(`${target.server.url}/api/v1/settings/seats`)).json() as Record<string, unknown>;
      return decodeSeatsSettings(rest);
    };

    const fromDefaults = await fetchSettings(harness);
    const reviewTools = ['net', 'read', 'shell'];
    expect(fromDefaults.defaults.gatekeeper).toMatchObject({ runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra', tools: reviewTools });
    expect(fromDefaults.defaults['gatekeeper-light']).toMatchObject({ runtime: 'pi', model: 'magpie/group/deepseek-v4.1-flash', tools: reviewTools });
    expect(fromDefaults.config.gatekeeper).toMatchObject({ runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra', tools: reviewTools });
    expect(fromDefaults.config.workers).toEqual({});
    expect(fromDefaults.ranges.worker.tools).toEqual(expect.arrayContaining(['mcp', 'tasks']));

    const storedTools = ['edit', 'gh', 'mcp', 'net', 'read', 'shell', 'tasks'];
    const saved = await startHarness({ agents: PANE_AGENTS, seats: { ...DEFAULT_SEATS_CONFIG, workers: { [ASTRA]: { ...newWorkerSeat({ runtime: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }), tools: storedTools } } } });
    mkdirSync(join(saved.home, '.repo-harness', 'seats'), { recursive: true });
    writeFileSync(join(saved.home, '.repo-harness', 'seats', 'pool.json'), JSON.stringify(report));
    const withSavedSeats = await fetchSettings(saved);
    expect(withSavedSeats.config.workers[ASTRA]).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra', tools: storedTools });
    expect(withSavedSeats.config.gatekeeper).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra' });
    expect(withSavedSeats.defaults.gatekeeper).toMatchObject({ runtime: 'pi', model: 'magpie/codex/gpt-6.3-astra', tools: reviewTools });
  });
  test('a frontend route with a Pi Neon worker saves and reads back', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const neon = newWorkerSeat({ runtime: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high' });
    const id = workerSeatId(neon);
    const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(neon), routing: { ...section.routing, frontend: routeList(id) } } }, 'seats');
    expect(response.status).toBe(200);
    const stored = (await seats(harness)).config;
    expect(stored.workers[id]).toEqual(neon);
    expect(stored.routing.frontend).toEqual(routeList(id));
  });

  test('GLM 5.4 can be saved as a worker and routed', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { config: { revision, ...section }, ranges } = await seats(harness);
    const glm = { runtime: 'pi', model: 'magpie/zcode/GLM-5.4' } as const;
    expect(ranges.worker.models).toContainEqual(glm);
    const worker = newWorkerSeat({ ...glm, effort: null });
    const id = workerSeatId(worker);
    const routing = { ...section.routing, fast: routeList(id) };
    const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(worker), routing } }, 'seats');
    expect(response.status).toBe(200);
    const stored = (await seats(harness)).config;
    expect(stored.workers[id]).toEqual(worker);
    expect(stored.routing.fast).toEqual(routeList(id));
  });

  test('GET exposes current seats and tools without managed child-agent configuration', async () => {
    const harness = await startHarness({ agents: PANE_AGENTS });
    const value = await seats(harness);
    expect(Object.hasOwn(value.config, "orchestrator")).toBe(false);
    expect(Object.hasOwn(value.ranges,'roles')).toBe(false);
    expect(Object.hasOwn(value.config,'pi_sub_agent_models')).toBe(false);
    expect(Object.hasOwn(value.config.routing,'low_quota_explorer')).toBe(false);
    expect(Object.keys(value.ranges.seats)).toEqual([...CURRENT_ROLE_SEAT_IDS]);
    expect(Object.hasOwn(value.ranges.worker,'fleet')).toBe(false);
    for (const id of ['gatekeeper', 'gatekeeper-fallback', 'gatekeeper-light', 'reviewer'] as const) {
      expect(Object.hasOwn(value.ranges.seats[id],'fleet')).toBe(false);
    }
    expect(value.ranges.runtimes.map(runtime => [runtime.id, runtime.enabled])).toEqual([['claude', true], ['codex', true], ['pi', true], ['agy', false]]);
  });

  test('POST replaces only the seats section and touches nothing outside config.json', async () => {
    const harness = await startHarness({ security: { mode: 'strict' }, agents: ALL_PANE_AGENTS });
    const before = await seats(harness);
    const { revision, ...section } = before.config;
    const homeFiles = filesUnder(harness.home);
    const sonnet = newWorkerSeat({ runtime: 'claude', model: 'sonnet', effort: 'medium' });
    const response = await post(harness, { expected_revision: revision, seats: { ...section, workers: only(sonnet) } }, 'seats');
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toEqual({ config_revision: sha256(harness.configPath), changed_keys: [`seats.workers.${workerSeatId(sonnet)}`] });
    const stored = JSON.parse(readFileSync(harness.configPath, 'utf8'));
    expect(stored).toEqual({ security: { mode: 'strict' }, agents: ALL_PANE_AGENTS, seats: { ...section, workers: only(sonnet) } });
    // Running panes are not touched: besides config.json, the write leaves only the shared transaction lock under HOME.
    expect(filesUnder(harness.home).filter(path => !path.startsWith('.repo-harness/transactions'))).toEqual(homeFiles);
  });

  test('refuses each invalid active seat rule and writes nothing', async () => {
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['claude', 'pi'] }, seats: { ...DEFAULT_SEATS_CONFIG, gatekeeper: { ...DEFAULT_SEATS_CONFIG.gatekeeper, runtime: 'claude', model: 'opus' } } });
    const { revision, ...section } = (await seats(harness)).config;
    const claudeWorker = newWorkerSeat({ runtime: 'claude', model: 'opus', effort: 'high' });
    const original = readFileSync(harness.configPath, 'utf8');
    for (const [seat, patch, status, code] of [
      ['reviewer', { tools: ['edit', 'read'] }, 400, 'invalid_body'],
      ['worker', { runtime: 'codex' }, 422, 'seat_runtime_not_enabled'],
      ['reviewer', { effort: 'extreme' }, 422, 'seat_effort_invalid'],
    ] as const) {
      const seats = seat === 'worker' ? { ...section, workers: only({ ...claudeWorker, ...patch } as SeatConfigV1) }
        : { ...section, workers: only(claudeWorker), [seat]: { ...section[seat], ...patch } };
      const response = await post(harness, { expected_revision: revision, seats }, 'seats');
      expect([seat, response.status, (await response.json()).error.code]).toEqual([seat, status, code]);
    }
    expect(readFileSync(harness.configPath, 'utf8')).toBe(original);
  });

  test('a credit-mode save names the stale seat and succeeds when that seat is repaired', async () => {
    const claudeSeat = { ...PI_GEMINI_SEATS.workers[ASTRA]!, runtime: 'claude' as const, model: null };
    const harness = await startHarness({ agents: { ...PANE_AGENTS, enabled: ['claude', 'pi'] }, seats: {
      ...PI_GEMINI_SEATS,
      workers: only(claudeSeat),
      gatekeeper: { ...PI_GEMINI_SEATS.gatekeeper, runtime: 'codex', model: 'gpt-6.3-astra' },
    } });
    const { revision, ...section } = (await seats(harness)).config;
    const edited = { ...section, routing: { ...section.routing, codex_credit_mode: 'review' } };
    const refused = await post(harness, { expected_revision: revision, seats: edited }, 'seats');
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toMatchObject({
      code: 'seat_runtime_not_enabled', message: expect.stringContaining('Fix the gatekeeper seat'),
    });
    expect((await seats(harness)).config.routing.codex_credit_mode).toBe('off');

    const repaired = { ...edited, gatekeeper: { ...section.gatekeeper, runtime: 'claude', model: null } };
    expect((await post(harness, { expected_revision: revision, seats: repaired }, 'seats')).status).toBe(200);
    expect((await seats(harness)).config.routing.codex_credit_mode).toBe('review');
  });

  test('a Codex seat with edit and net saves and reads back', async () => {
    const editNet = ['edit', 'gh', 'mcp', 'net', 'read', 'shell', 'tasks'];
    const harness = await startHarness({ agents: PANE_AGENTS, seats: { ...PI_GEMINI_SEATS, workers: { [ASTRA]: { ...PI_GEMINI_SEATS.workers[ASTRA]!, tools: editNet } } } });
    const { revision, ...section } = (await seats(harness)).config;
    expect(section.workers[ASTRA]!.tools).toEqual(editNet as SeatConfigV1['tools']);
    const saved = await post(harness, { expected_revision: revision, seats: { ...section, reviewer: { ...section.reviewer, effort: 'xhigh' } } }, 'seats');
    expect(saved.status).toBe(200);
    expect((await seats(harness)).config.workers[ASTRA]!.tools).toEqual(section.workers[ASTRA]!.tools);
  });

  test('retired roles cannot be edited or exposed by current settings', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const original = readFileSync(harness.configPath, 'utf8');
    for (const id of ['orchestrator', 'council'] as const) {
      expect(await post(harness, { expected_revision: revision, seats: { ...section, [id]: DEFAULT_SEATS_CONFIG[id] } }, 'seats')).toMatchObject({ status: 400 });
    }
    expect(readFileSync(harness.configPath, 'utf8')).toBe(original);
  });

  test('active settings and override edits preserve uninterpreted retired control records', async () => {
    const legacy = { orchestrator: { model: 'retired-model', custom: true }, council: { unknown: true }, planner: { model: 'old-plan' } };
    const oldOverrides = { orchestrator: { runtime: 'custom', instruction: 'private legacy' }, council: { custom: true } };
    const harness = await startHarness({ agents: ALL_PANE_AGENTS, seats: { ...DEFAULT_SEATS_CONFIG, ...legacy }, seat_overrides: oldOverrides });
    const { revision, ...section } = (await seats(harness)).config;
    expect(section).not.toHaveProperty('orchestrator');
    expect(section).not.toHaveProperty('planner');
    expect(section).not.toHaveProperty('council');
    const saved = await post(harness, { expected_revision: revision, seats: { ...section, reviewer: { ...section.reviewer, effort: 'xhigh' } } }, 'seats');
    expect(saved.status).toBe(200);
    const send = (suffix: string, body: Record<string, unknown>) => fetch(`${harness.server.url}/api/v1/settings/seats/overrides${suffix}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), owner_approved: true, seat: 'gatekeeper', ...body }),
    });
    const set = await send('', { expected_revision: (await saved.json()).config_revision, runtime: 'pi', model: 'example-provider/custom-model', effort: 'high' });
    expect(set.status).toBe(200);
    const revoked = await send('/revoke', { expected_revision: (await set.json()).config_revision });
    expect(revoked.status).toBe(200);
    const persisted = JSON.parse(readFileSync(harness.configPath, 'utf8'));
    expect(persisted.seats).toMatchObject(legacy);
    expect(persisted.seat_overrides).toEqual(oldOverrides);
  });

  test('owner seat override API sets, exposes, enforces invariants, and revokes an out-of-catalog route (#3641)', async () => {
    const codexFallback = { ...DEFAULT_SEATS_CONFIG.gatekeeper, effort: 'medium' };
    const rawConfig = `${JSON.stringify({ agents: ALL_PANE_AGENTS, seats: { ...DEFAULT_SEATS_CONFIG, 'gatekeeper-fallback': codexFallback } }, null, 2)}\n`
      .replace('"codex_credit_floor": 0,', '"codex_credit_floor": 0.00,');
    expect(rawConfig).toContain('"codex_credit_floor": 0.00,');
    const harness = await startHarness(rawConfig);
    const env = { HOME: harness.home };
    const overrideModel = 'example-provider/custom-model';
    const sendOverride = (path: '/api/v1/settings/seats/overrides' | '/api/v1/settings/seats/overrides/revoke', body: Record<string, unknown>) =>
      fetch(`${harness.server.url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
        body: JSON.stringify({ request_id: randomUUID(), ...body }),
      });

    const { revision: baseRev, ...baseSection } = (await seats(harness)).config;

    // GET /api/v1/settings/seats/overrides starts empty.
    const emptyGet = await fetch(`${harness.server.url}/api/v1/settings/seats/overrides`);
    expect(emptyGet.status).toBe(200);
    expect(decodeSeatOverridesResponse(await emptyGet.json())).toEqual({
      protocol: 1, kind: 'operator_seat_overrides', config_revision: baseRev, overrides: {},
    });

    // Authorize an override through the operator write channel; POST response and audit omit submitted free text (I1).
    const setRes = await sendOverride('/api/v1/settings/seats/overrides', {
      expected_revision: baseRev,
      seat: 'gatekeeper',
      runtime: 'pi',
      model: overrideModel,
      effort: 'high',
      owner_approved: true,
    });
    expect(setRes.status).toBe(200);
    const setText = await setRes.text();
    expect(setText).not.toContain(overrideModel);
    expect(readFileSync(operatorAuditPath({ REPO_HARNESS_HOME: harness.harnessHome }), 'utf8')).not.toContain(overrideModel);
    const setBody = JSON.parse(setText) as { config_revision: string; seat: string; active: boolean; authorized_at: string; changed_keys: string[] };
    expect(setBody).toMatchObject({ seat: 'gatekeeper', active: true, changed_keys: ['seat_overrides.gatekeeper'] });
    expect(readFileSync(harness.configPath, 'utf8')).toContain('"codex_credit_floor": 0.00,');

    // GET overrides shows the record; GET /api/v1/settings/seats preserves the valid base catalog route; resolver overlays the override.
    const activeOverrides = decodeSeatOverridesResponse(await (await fetch(`${harness.server.url}/api/v1/settings/seats/overrides`)).json());
    expect(activeOverrides.overrides.gatekeeper).toEqual({
      runtime: 'pi', model: overrideModel, effort: 'high', authorized_at: setBody.authorized_at,
    });
    expect((await seats(harness)).config.gatekeeper).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra' });
    const resolved = readSeatsConfiguration(env);
    expect(resolved.seats.gatekeeper).toMatchObject({ runtime: 'pi', model: overrideModel, effort: 'high', advisor_model: null });
    expect(resolved.base_seats.gatekeeper).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra' });

    // Disabling a host runtime used only by an active override is refused.
    const agentsBefore = await settings(harness);
    const disablePi = await post(harness, {
      expected_revision: agentsBefore.config.revision,
      changes: [{ runtime: 'pi', enabled: false, uses: [] }],
    });
    expect([disablePi.status, (await disablePi.json()).error.code]).toEqual([422, 'runtime_in_use']);

    // Turning off an optional seat with an active override is refused until revoked.
    const lightSet = await sendOverride('/api/v1/settings/seats/overrides', {
      expected_revision: setBody.config_revision,
      seat: 'gatekeeper-fallback',
      runtime: 'codex',
      model: 'custom-model',
      effort: 'medium',
      owner_approved: true,
    });
    expect(lightSet.status).toBe(200);
    const lightRev = (await lightSet.json()).config_revision as string;
    const disableSeat = await post(harness, {
      expected_revision: lightRev,
      seats: {
        ...baseSection,
        'gatekeeper-fallback': null,
      },
    }, 'seats');
    expect([disableSeat.status, (await disableSeat.json()).error.code]).toEqual([422, 'seat_override_active']);

    // Revoking both overrides removes top-level seat_overrides, preserves sibling bytes, and restores the catalog routes.
    const revokeLight = await sendOverride('/api/v1/settings/seats/overrides/revoke', {
      expected_revision: lightRev, seat: 'gatekeeper-fallback', owner_approved: true,
    });
    expect(revokeLight.status).toBe(200);
    expect(readFileSync(harness.configPath, 'utf8')).toContain('"codex_credit_floor": 0.00,');
    const revAfterLight = (await revokeLight.json()).config_revision as string;
    const revokeOpus = await sendOverride('/api/v1/settings/seats/overrides/revoke', {
      expected_revision: revAfterLight, seat: 'gatekeeper', owner_approved: true,
    });
    expect(revokeOpus.status).toBe(200);
    const revokeBody = await revokeOpus.json() as { config_revision: string; seat: string; active: boolean; authorized_at: null; changed_keys: string[] };
    expect(revokeBody).toMatchObject({ seat: 'gatekeeper', active: false, authorized_at: null, changed_keys: ['seat_overrides.gatekeeper'] });
    const afterRevokeRaw = readFileSync(harness.configPath, 'utf8');
    expect(afterRevokeRaw).toContain('"codex_credit_floor": 0.00,');
    expect(JSON.parse(afterRevokeRaw).seat_overrides).toBeUndefined();
    expect(readSeatsConfiguration(env).seats.gatekeeper).toMatchObject({ runtime: 'codex', model: 'gpt-6.3-astra' });

    // Revoking a seat without an active override returns 404.
    const missing = await sendOverride('/api/v1/settings/seats/overrides/revoke', {
      expected_revision: revokeBody.config_revision, seat: 'gatekeeper', owner_approved: true,
    });
    expect([missing.status, (await missing.json()).error.code]).toEqual([404, 'seat_override_not_found']);
  });

  test('owner seat override API and resolver fail closed on invalid authorization, ranges, and stored records (#3641)', async () => {
    const harness = await startHarness({ agents: PANE_AGENTS });
    const env = { HOME: harness.home };
    const { revision } = (await seats(harness)).config;
    const sendSet = (body: Record<string, unknown>) => fetch(`${harness.server.url}/api/v1/settings/seats/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), expected_revision: revision, ...body }),
    });
    const base = { seat: 'gatekeeper', runtime: 'pi', model: 'example-provider/custom-model', effort: 'high', owner_approved: true };

    const cases: readonly (readonly [string, Record<string, unknown>, number, string])[] = [
      ['owner_approved false', { ...base, owner_approved: false }, 422, 'owner_approval_required'],
      ['disabled runtime', { ...base, runtime: 'agy', model: 'custom-model', effort: null }, 422, 'seat_runtime_not_enabled'],
      ['bad pi model shape', { ...base, model: 'no-slash' }, 422, 'seat_model_invalid'],
      ['retired native Terra', { ...base, runtime: 'codex', model: 'gpt-6.1-terra' }, 422, 'seat_model_retired'],
      ['retired Pi Terra', { ...base, model: 'magpie/codex/gpt-6.1-terra' }, 422, 'seat_model_retired'],
      ['retired native Sol', { ...base, runtime: 'codex', model: 'gpt-6.2-sol' }, 422, 'seat_model_retired'],
      ['retired Pi Sol', { ...base, model: 'magpie/codex/gpt-6.2-sol' }, 422, 'seat_model_retired'],
      ['invalid effort', { ...base, effort: 'extreme' }, 422, 'seat_effort_invalid'],
      ['unconfigured optional seat', { ...base, seat: 'gatekeeper-fallback' }, 422, 'seat_not_configured'],
      ['stale revision', { ...base, expected_revision: 'absent' }, 409, 'revision_conflict'],
    ];
    for (const [label, payload, status, code] of cases) {
      const response = await sendSet(payload);
      expect([label, response.status, (await response.json()).error.code]).toEqual([label, status, code]);
    }
    expect(sha256(harness.configPath)).toBe(revision);

    // Owner approval lifts the #3970 native-route rule for the override route; an unapproved seats write keeps it.
    const lifted = await sendSet({ ...base, model: 'magpie/google/gemini-4-neon' });
    expect(lifted.status).toBe(200);
    expect(readSeatsConfiguration(env).seats.gatekeeper).toMatchObject({ runtime: 'pi', model: 'magpie/google/gemini-4-neon' });
    await expect(setSeat('gatekeeper-light', { runtime: 'pi', model: 'magpie/google/gemini-4-neon', effort: 'high' }, env)).rejects.toMatchObject({ code: 'seat_model_invalid' });

    // Tampered stored seat_overrides fails closed in readSeatsConfiguration.
    writeFileSync(harness.configPath, JSON.stringify({
      agents: PANE_AGENTS,
      seat_overrides: { gatekeeper: { runtime: 'pi', model: 'example-provider/custom-model', effort: 'high' } },
    }));
    expect(() => readSeatsConfiguration(env)).toThrow('at seat_overrides.gatekeeper.');
  });

  test('rejected override values never appear in error bodies or the operator audit log (I1, #3641)', async () => {
    const harness = await startHarness({ agents: PANE_AGENTS });
    const { revision } = (await seats(harness)).config;
    const sendSet = (body: Record<string, unknown>) => fetch(`${harness.server.url}/api/v1/settings/seats/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), expected_revision: revision, ...body }),
    });
    const base = { seat: 'gatekeeper', runtime: 'codex', model: 'custom-model', effort: 'high', owner_approved: true };
    const hexEffortToken = 'deadbeefdeadbeefdeadbeefdeadbeef';
    const rawEffortToken = 'sk-secret-effort-token!';
    const rawModelToken = 'sk-secret-model-token';

    const effortHexRes = await sendSet({ ...base, effort: hexEffortToken });
    const effortHexText = await effortHexRes.text();
    expect(effortHexRes.status).toBe(422);
    expect(JSON.parse(effortHexText).error).toMatchObject({
      code: 'seat_effort_invalid',
      message: 'The effort at seat_overrides.gatekeeper.effort is not valid for codex. Allowed values: low, medium, high, xhigh, max.',
    });

    const effortRawRes = await sendSet({ ...base, effort: rawEffortToken });
    const effortRawText = await effortRawRes.text();
    expect([effortRawRes.status, JSON.parse(effortRawText).error.code]).toEqual([422, 'seat_effort_invalid']);

    const modelRes = await sendSet({ ...base, runtime: 'pi', model: rawModelToken });
    const modelText = await modelRes.text();
    expect([modelRes.status, JSON.parse(modelText).error.code]).toEqual([422, 'seat_model_invalid']);

    const auditText = readFileSync(operatorAuditPath({ REPO_HARNESS_HOME: harness.harnessHome }), 'utf8');
    const combined = [effortHexText, effortRawText, modelText, auditText].join('\n');
    for (const secret of [hexEffortToken, rawEffortToken, rawModelToken]) {
      expect(combined).not.toContain(secret);
    }
    expect(sha256(harness.configPath)).toBe(revision);
  });

  test('owner seat overrides never widen grants or weaken enforced base restrictions (#3641)', async () => {
    const baseSeats = {
      ...DEFAULT_SEATS_CONFIG,
      reviewer: {...DEFAULT_SEATS_CONFIG.reviewer, tools: ['read'] as const},
      council: {
        runtime: 'claude' as const,
        model: 'fable',
        advisor_model: null,
        effort: null,
        tools: ['net', 'read', 'shell'] as const,
      },
    };
    const harness = await startHarness({
      agents: { ...PANE_AGENTS, enabled: ['antigravity', ...PANE_AGENTS.enabled] },
      seats: baseSeats,
    });
    const env = { HOME: harness.home };
    const sendSet = (expectedRevision: string, body: Record<string, unknown>) => fetch(`${harness.server.url}/api/v1/settings/seats/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
      body: JSON.stringify({ request_id: randomUUID(), expected_revision: expectedRevision, owner_approved: true, ...body }),
    });

    // Rejected branches: target runtime cannot enforce base restrictions (422 with next_action, nothing written).
    const rev0 = (await seats(harness)).config.revision;
    const rejectedCases: readonly (readonly [string, Record<string, unknown>, string])[] = [
      ['claude shell off -> codex', { seat: 'reviewer', runtime: 'codex', model: 'custom-model', effort: 'high' }, 'seat_tool_not_allowed'],
      ['claude shell off -> pi', { seat: 'reviewer', runtime: 'pi', model: 'example-provider/custom-model', effort: 'high' }, 'seat_tool_not_allowed'],
    ];
    for (const [label, body, code] of rejectedCases) {
      const response = await sendSet(rev0, body);
      const parsed = (await response.json()) as { error: { code: string; next_action: string } };
      expect([label, response.status, parsed.error.code, parsed.error.next_action.length > 0]).toEqual([label, 422, code, true]);
    }
    expect(sha256(harness.configPath)).toBe(rev0);

    // Historical control routes cannot be modified through the active settings writer.
    for (const seat of ['orchestrator', 'council']) {
      const response = await sendSet(rev0, { seat, runtime: 'codex', model: 'custom-model', effort: 'high' });
      expect(response.status).toBe(400);
    }
    expect(sha256(harness.configPath)).toBe(rev0);

    const stored = (seatId: string) => JSON.stringify({
      agents: PANE_AGENTS,
      seats: baseSeats,
      seat_overrides: { [seatId]: { runtime: 'pi', model: 'example-provider/custom-model', effort: 'high', authorized_at: '2026-11-27T15:30:00.000Z' } },
    });
    writeFileSync(harness.configPath, stored('reviewer'));
    expect(() => readSeatsConfiguration(env)).toThrow();
    writeFileSync(harness.configPath, stored('orchestrator'));
    expect(readSeatsConfiguration(env).seats.orchestrator).toEqual(baseSeats.orchestrator);
    expect(readFileSync(harness.configPath, 'utf8')).toBe(stored('orchestrator'));

  });

  test('a stale revision and a reused request_id with another body get 409', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const send = (requestId: string, effort: string) => fetch(`${harness.server.url}/api/v1/settings/seats`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': harness.writeToken },
      body: JSON.stringify({ request_id: requestId, expected_revision: revision, seats: { ...section, reviewer: { ...section.reviewer, effort } } }),
    });
    const requestId = randomUUID();
    expect((await send(requestId, 'xhigh')).status).toBe(200);
    const saved = readFileSync(harness.configPath, 'utf8');
    const mismatch = await send(requestId, 'low');
    expect([mismatch.status, (await mismatch.json()).error.code]).toEqual([409, 'request_mismatch']);
    const stale = await send(randomUUID(), 'low');
    expect([stale.status, (await stale.json()).error.code]).toEqual([409, 'revision_conflict']);
    expect(readFileSync(harness.configPath, 'utf8')).toBe(saved);
  });

  test('worker seats save through the shared Settings writer, project ranges, block disabling their host, and reject invalid ids', async () => {
    const harness = await startHarness({ agents: ALL_PANE_AGENTS });
    const { revision, ...section } = (await seats(harness)).config;
    const workerClaude = {
      runtime: 'agy' as const,
      model: 'claude-opus-5-5-high',
      advisor_model: null,
      effort: null,
      tools: ['edit', 'gh', 'net', 'read', 'shell'] as const,
    };
    const id = workerSeatId(workerClaude);
    const saved = await post(harness, {
      expected_revision: revision,
      seats: {
        ...section,
        workers: only(workerClaude),
        routing: { ...section.routing, deep: routeList(id), frontend: routeList(id) },
      },
    }, 'seats');
    expect(saved.status).toBe(200);
    expect((await saved.json()).changed_keys).toEqual([
      `seats.workers.${id}`,
      'seats.routing.deep',
      'seats.routing.frontend',
    ]);

    const after = await seats(harness);
    expect(after.config.workers[id]).toEqual(workerClaude);
    expect(after.ranges.worker.models).toContainEqual({ runtime: 'agy', model: 'claude-opus-5-5-high' });

    // Disabling Antigravity under Hosts is refused while a worker seat uses it.
    const { config: { revision: agentsRev } } = await settings(harness);
    const disableAgy = await post(harness, {
      expected_revision: agentsRev,
      changes: [{ runtime: 'antigravity', enabled: false, uses: [] }],
    });
    expect([disableAgy.status, (await disableAgy.json()).error.code]).toEqual([422, 'runtime_in_use']);

    // Shared writer enforces live-terminal removal guard without CLI-only flags and refuses invalid agy effort cleanly.
    const { revision: _afterRev, ...afterSection } = after.config;
    await expect(applySeatsSettings(
      { expected_revision: after.config.revision, seats: { ...afterSection, workers: {}, routing: section.routing } },
      { HOME: harness.home },
      { live_seat_terminals: seat => (seat === id ? ['t9'] : []) },
    )).rejects.toMatchObject({ code: 'seat_in_use' });
    await expect(applySeatsSettings(
      { expected_revision: after.config.revision, seats: { ...section, workers: only({ ...workerClaude, effort: 'low' }) } },
      { HOME: harness.home },
    )).rejects.toMatchObject({ code: 'seat_effort_invalid' });

    // An id that the seat does not state, an id outside the worker pattern and an unknown routing reference fail closed.
    const route = seatsSettingsWriteRoute({ HOME: harness.home });
    expect(() => route.decode({ expected_revision: after.config.revision, seats: { ...section, workers: { 'worker-opus-high': workerClaude } } }, []))
      .toThrow('seats_settings_request_invalid: seats.workers.worker-opus-high');
    expect(() => route.decode({ expected_revision: after.config.revision, seats: { ...section, workers: { 'bad-seat': workerClaude } } }, []))
      .toThrow('seats_settings_request_invalid: seats.workers');
    expect(() => route.decode({ expected_revision: after.config.revision, seats: { ...section, routing: { ...section.routing, deep: routeList('worker-ghost-high') } } }, []))
      .toThrow('seats_settings_request_invalid');
    expect(sha256(harness.configPath)).toBe(after.config.revision);
  });
});

describe('agents config decoder', () => {
  test('requires sorted distinct ids and enabled review runtimes', () => {
    expect(decodeAgentsConfig({ enabled: ['claude', 'codex'], uses: { review: ['claude'] } }))
      .toEqual({ enabled: ['claude', 'codex'], uses: { review: ['claude'] } });
    for (const value of [
      { enabled: ['codex', 'claude'], uses: { review: [] } },
      { enabled: ['codex', 'codex'], uses: { review: [] } },
      { enabled: [], uses: { review: ['codex'] } },
      { enabled: ['codex'], uses: { review: [] }, default_docs: 'codex' },
      { enabled: ['Codex'], uses: { review: [] } },
      { enabled: [], uses: { review: [] }, extra: 1 },
    ]) expect(() => decodeAgentsConfig(value)).toThrow('agents_config_invalid');
  });
});

describe('agent runtime probe', () => {
  const probeEnv = (root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
    const home = join(root, 'home');
    const pathDir = join(root, 'path');
    mkdirSync(home, { recursive: true });
    mkdirSync(pathDir, { recursive: true });
    return {
      HOME: home, USERPROFILE: home, PATH: pathDir, PATHEXT: '.EXE;.CMD;.BAT;.COM',
      OAR_ANTIGRAVITY_BIN: '', ...extra,
    };
  };
  const writeRuntimeScript = (file: string, body: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const probeRuntime = async (id: string, env: NodeJS.ProcessEnv) => {
    const runtime = registryRuntimes().find(entry => entry.id === id);
    expect(runtime?.installation).toBeDefined();
    return probeAgentRuntimes({
      runtimes: [{ id: runtime!.id, group: runtime!.group, installation: options => runtime!.installation!({ ...options, env }) }],
      timeout_ms: 5_000,
      now: () => Date.parse('2026-10-27T00:00:00.000Z'),
    });
  };

  test('derives the runtime list from SEAT_RUNTIMES', () => {
    expect(registryRuntimes().map(runtime => [runtime.id, runtime.group])).toEqual([
      ['claude', 'default'], ['codex', 'default'], ['pi', 'default'], ['antigravity', 'default'],
    ]);
  });

  test('resolves a seat runtime executable from PATH and reads only its version', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-probe-path-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = probeEnv(root);
    const log = join(root, 'args.log');
    writeRuntimeScript(join(String(env.PATH), 'claude'), `
      require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + String.fromCharCode(10));
      if (process.argv.slice(2).join(' ') === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
      process.exit(2);
    `);
    const probe = await probeRuntime('claude', env);
    expect(probe.entries).toEqual([{ id: 'claude', group: 'default',
      installation: { kind: 'available', via: 'executable', version: '2.1.0 (Claude Code)' } }]);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['--version']);
  });

  test('reports a missing executable as not_found and a failed version read as null', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-probe-version-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = probeEnv(root);
    expect((await probeRuntime('codex', env)).entries).toEqual([
      { id: 'codex', group: 'default', installation: { kind: 'not_found' } },
    ]);
    writeRuntimeScript(join(String(env.PATH), 'codex'), 'process.exit(3);');
    expect((await probeRuntime('codex', env)).entries).toEqual([
      { id: 'codex', group: 'default', installation: { kind: 'available', via: 'executable', version: null } },
    ]);
  });

  test('resolves Pi through piExecutable and reports its version', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-probe-pi-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const env = probeEnv(root);
    writeRuntimeScript(join(String(env.PATH), 'pi'), `
      if (process.argv.slice(2).join(' ') === '--version') { console.log('1.10.0'); process.exit(0); }
      process.exit(2);
    `);
    const probe = await probeRuntime('pi', env);
    expect(probe.entries).toEqual([{ id: 'pi', group: 'default',
      installation: { kind: 'available', via: 'executable', version: '1.10.0' } }]);
  });

  test('publishes no command path, redacts reasons and bounds every probe', async () => {
    const probe = await probeAgentRuntimes({
      runtimes: [
        { id: 'claude', group: 'default', installation: async () => ({ kind: 'available', via: 'executable', command: '/Users/someone/.local/bin/claude', version: '2.1.0', shadowed: ['/usr/local/bin/claude'] }) },
        { id: 'codex', group: 'default', installation: async () => ({ kind: 'unsupported', reason: 'needs /Users/someone/.codex/config' }) },
        { id: 'pi', group: 'default', installation: async () => { throw new Error('/Users/someone/secret'); } },
        { id: 'antigravity', group: 'default', installation: () => new Promise(() => {}) },
        { id: 'gone', group: 'default' },
      ],
      timeout_ms: 20,
      now: () => Date.parse('2026-10-27T00:00:00.000Z'),
    });
    expect(probe.entries).toEqual([
      { id: 'claude', group: 'default', installation: { kind: 'available', via: 'executable', version: '2.1.0' } },
      { id: 'codex', group: 'default', installation: { kind: 'unsupported', reason: 'needs [private path]' } },
      { id: 'pi', group: 'default', installation: { kind: 'probe_failed' } },
      { id: 'antigravity', group: 'default', installation: { kind: 'probe_failed' } },
      { id: 'gone', group: 'default', installation: { kind: 'probe_failed' } },
    ]);
    expect(JSON.stringify(probe)).not.toContain('/Users/');
  });
});
