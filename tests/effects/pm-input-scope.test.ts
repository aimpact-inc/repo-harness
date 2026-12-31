import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifiedPmInputScope } from '../../src/effects/board/pm-input-scope';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { hostConfigRepositoryKey } from '../../src/effects/git/repository-identity';
import { resolveGitCommonDirectory } from '../../src/effects/git/common-directory';
import { registerRepoHarnessRepo, repoHarnessRepoIdFor, setRepoHarnessAccessMode } from '../../src/effects/repo-registry';
import { repoHarnessHome } from '../../src/effects/repo-harness-home';

test.skipIf(process.platform === 'win32')('verified project scope retains exact ordered Brain config; changed order or checkout revokes it', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-pm-scope-')));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.REPO_HARNESS_HOME;
  try {
    const path = join(home, 'project');
    mkdirSync(path);
    gitExecFileSync(['init', '-q', path], { env });
    gitExecFileSync(['-C', path, 'remote', 'add', 'origin', 'https://github.com/example/pm.git'], { env });
    mkdirSync(join(path, '.ai', 'harness'), { recursive: true });
    writeFileSync(join(path, '.ai', 'harness', 'policy.json'), JSON.stringify({ version: 1 }));
    expect(registerRepoHarnessRepo(path, 'manual', { env }).registered).toBe(true);
    expect(setRepoHarnessAccessMode(path, 'read_write', { env }).registered).toBe(true);
    const registration_id = repoHarnessRepoIdFor(path);
    const repoKey = hostConfigRepositoryKey(resolveGitCommonDirectory(path, undefined, undefined, env));
    const dir = join(repoHarnessHome(env), 'repos', repoKey);
    mkdirSync(dir, { recursive: true });
    const brains = [{ harness: 'pi', model: 'example/model' }, { harness: 'claude', model: 'test-model' }];
    const pm = { repository_database_id: 101, repository: 'example/pm', pm_id: 'pm', bot_id: null, brains };
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ pm }));
    env.REPO_HARNESS_GH_BIN = join(home, 'gh');
    writeFileSync(env.REPO_HARNESS_GH_BIN, `#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='api --hostname github.com repos/example/pm'||process.env.GH_REPO)process.exit(1); console.log(JSON.stringify({id:101,full_name:'example/pm',default_branch:'main'}));\n`, { mode: 0o755 });
    env.GH_REPO = 'example/foreign';
    const signal = new AbortController().signal;
    const accepted = await verifiedPmInputScope(registration_id, env, signal);
    expect(accepted).not.toBeNull();
    expect(accepted?.brains).toEqual(brains);
    expect(accepted?.registration_id).toBe(registration_id);
    expect(accepted?.checkout).toBe(path);
    expect(accepted?.github).toBe('example/pm');
    expect(accepted?.withCurrent(scope => scope.repo_key)).toBe(repoKey);
    writeFileSync(config, JSON.stringify({ pm: { ...pm, brains: [...brains].reverse() } }));
    expect(accepted?.withCurrent(() => 'old')).toBeNull();
    const changed = await verifiedPmInputScope(registration_id, env, signal);
    expect(changed?.brains).toEqual([...brains].reverse());
    expect(changed?.scope.config_revision).not.toBe(accepted?.scope.config_revision);
    gitExecFileSync(['-C', path, 'remote', 'set-url', 'origin', 'https://github.com/example/other.git'], { env });
    expect(changed?.withCurrent(() => 'old')).toBeNull();
    expect(await verifiedPmInputScope(registration_id, env, signal)).toBeNull();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
