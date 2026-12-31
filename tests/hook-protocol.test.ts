import { describe, test, expect, setDefaultTimeout } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpWorkspace } from './helpers/repo-fixture';
import { join } from "path";
import { spawnSync } from "child_process";
import { renderAntigravityHookCommand } from "../src/cli/hook/host-adapter";
import type { HookEvent, RouteId } from "../src/cli/hook/route-registry";

// Some fixtures resolve full effective state and can exceed the default under
// parallel session load.
setDefaultTimeout(20000);

function initGitRepo(cwd: string) {
  spawnSync("git", ["init"], { cwd, encoding: "utf-8" });
  spawnSync("git", ["config", "user.name", "Hook Test"], { cwd, encoding: "utf-8" });
  spawnSync("git", ["config", "user.email", "hook@test.local"], { cwd, encoding: "utf-8" });
  writeFileSync(join(cwd, "tracked.txt"), "base\n");
  spawnSync("git", ["add", "tracked.txt"], { cwd, encoding: "utf-8" });
  spawnSync("git", ["commit", "-m", "init"], { cwd, encoding: "utf-8" });
}

const HOOK_ENTRY = join(import.meta.dir, '../src/cli/hook-entry.ts');

function withAntigravityFixture(testCase: (fixture: ReturnType<typeof antigravityFixture>) => void) {
  const root = tmpWorkspace('rh-agy-protocol');
  try { testCase(antigravityFixture(root)); } finally { rmSync(root, { recursive: true, force: true }); }
}

function antigravityFixture(root: string) {
  const config = join(root, "hook config's cwd");
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const bunInstall = join(root, 'bun-install');
  const repo = join(root, 'repo');
  const cwd = join(repo, 'nested');
  for (const dir of [config, home, bin, bunInstall, cwd]) mkdirSync(dir, { recursive: true });
  const env = [`HOME=${home}`, `PATH=${bin}`, `BUN_INSTALL=${bunInstall}`, `TMPDIR=${root}`];
  const git = Bun.which('git');
  if (!git) throw new Error('git is required for the Antigravity fixture');
  const init = spawnSync('/usr/bin/env', ['-i', ...env, git, 'init', '-q', repo], { cwd: root, env: {}, encoding: 'utf8' });
  expect(init.status, init.stderr).toBe(0);
  mkdirSync(join(repo, '.ai/harness'), { recursive: true });
  writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
  function run(event: HookEvent, route: RouteId, input: unknown, extraEnv: string[] = [], entry = HOOK_ENTRY) {
    const command = renderAntigravityHookCommand(process.execPath, entry, event, route);
    return spawnSync('/usr/bin/env', ['-i', ...env, ...extraEnv, '/bin/sh', '-c', command], {
      cwd: config, env: {}, input: JSON.stringify(input), encoding: 'utf8',
    });
  }
  return { root, config, repo, cwd, run };
}

function expectWorkspace(result: { status: number | null; stdout: string; stderr: string }, found: boolean) {
  expect(result.status).toBe(0);
  if (found) expect(result.stdout).toContain('[RepoHarness]');
  else expect(result.stdout).toBe('');
}

describe.skipIf(process.platform === 'win32')('Antigravity hook protocol', () => {
  test('canonicalizes a symlink cwd, ignores a forged root, and passes only on confirmed absence', () => withAntigravityFixture(f => {
    const link = join(f.root, 'nested-link');
    symlinkSync(f.cwd, link);
    const toolCall = { name: 'schedule', args: {} };
    expectWorkspace(f.run('SessionStart', 'default', { cwd: link, toolCall }, ['REPO_HARNESS_SEAT=orchestrator', `HOOK_REPO_ROOT=${f.config}`]), true);

    const broken = join(f.root, 'broken-cwd');
    symlinkSync(join(f.root, 'missing'), broken);
    for (const cwd of [broken, join(f.root, 'missing'), join(f.repo, '.git/HEAD')]) {
      expectWorkspace(f.run('SessionStart', 'default', { cwd, toolCall }), false);
    }
    const noGit = f.run('SessionStart', 'default', { cwd: f.config, toolCall }, ['REPO_HARNESS_SEAT=orchestrator', `HOOK_REPO_ROOT=${f.repo}`]);
    expect([noGit.status, noGit.stdout, noGit.stderr]).toEqual([0, '', '']);
    rmSync(join(f.repo, '.ai/harness/policy.json'));
    const noMarker = f.run('SessionStart', 'default', { cwd: link, toolCall });
    expect([noMarker.status, noMarker.stdout, noMarker.stderr]).toEqual([0, '', '']);
    rmSync(join(f.repo, '.ai/harness'), { recursive: true });
    writeFileSync(join(f.repo, '.ai/harness'), 'not a directory');
    expectWorkspace(f.run('SessionStart', 'default', { cwd: link, toolCall }), false);
  }));

  test('a repository with only the former marker is refused by name from cwd and from a second workspace folder', () => withAntigravityFixture(f => {
    rmSync(join(f.repo, '.ai/harness/policy.json'));
    writeFileSync(join(f.repo, '.ai/harness/workflow-contract.json'), '{}\n');
    const plain = join(f.root, 'plain');
    mkdirSync(plain);
    initGitRepo(plain);
    const toolCall = { name: 'invoke_subagent', args: { TypeName: 'research' } };
    const optedIn = join(f.root, 'opted-in');
    mkdirSync(join(optedIn, '.ai/harness'), { recursive: true });
    initGitRepo(optedIn);
    writeFileSync(join(optedIn, '.ai/harness/policy.json'), '{}\n');
    for (const input of [{ cwd: f.cwd, toolCall }, { cwd: plain, workspacePaths: [plain, f.repo], toolCall }, { cwd: optedIn, workspacePaths: [optedIn, f.repo], toolCall }]) {
      const refused = f.run('SessionStart', 'default', input);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('Run: rh init --repo ');
      expect(refused.stderr).toContain(realpathSync(f.repo));
    }
    const stop = f.run('Stop', 'default', { cwd: f.cwd, executionNum: 0 });
    expect([stop.status, stop.stdout]).toEqual([1, '']);
  }));

  test('rendered command isolates Bun startup and ambient environment before bootstrap', () => withAntigravityFixture(f => {
    const startup = 'BUN-STARTUP-MARKER-3251';
    const ambient = 'AMBIENT-SECRET-MARKER-3251';
    writeFileSync(join(f.config, '.env'), `REPO_HARNESS_SEAT_STARTUP=${startup}\n`);
    const preload = join(f.config, 'preload.ts');
    writeFileSync(preload, `console.error(${JSON.stringify(startup)});\n`);
    writeFileSync(join(f.config, 'bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`);
    const toolCall = { name: 'schedule', args: {} };
    const extraEnv = ['REPO_HARNESS_SEAT=orchestrator', `AMBIENT_SECRET=${ambient}`, 'REPO_HARNESS_WORKTREE_ROOT=/etc'];
    const result = f.run('SessionStart', 'default', { cwd: f.cwd, toolCall }, extraEnv);
    expectWorkspace(result, true);
    // An allowlisted seat variable would survive bootstrap if Bun loaded .env.
    const auditEntry = join(f.config, 'audit-entry.ts');
    writeFileSync(auditEntry, `
import { runHookCli } from ${JSON.stringify(HOOK_ENTRY)};
for (const key of ['REPO_HARNESS_SEAT_STARTUP', 'AMBIENT_SECRET']) {
  if (process.env[key]) console.error(process.env[key]);
}
process.exit(runHookCli(process.argv.slice(2)));
`);
    const audit = f.run('SessionStart', 'default', { cwd: f.cwd, toolCall }, extraEnv, auditEntry);
    expectWorkspace(audit, true);
    const output = [result, audit].map(({ stdout, stderr }) => stdout + stderr).join('');
    for (const marker of [startup, ambient]) expect(output).not.toContain(marker);
  }));

  test('resolves an opted-in checkout from workspacePaths when cwd is an agent dir, and sends no context on ambiguity or invalid entries', () => withAntigravityFixture(f => {
    const agentDir = join(f.root, '.repo-harness', 'seats', 'agy', 'fa283333');
    const otherRepo = join(f.root, 'other-repo');
    const repoLink = join(f.root, 'repo-link');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(otherRepo, { recursive: true });
    symlinkSync(f.repo, repoLink);
    const git = Bun.which('git')!;
    const init = spawnSync(git, ['init', '-q', otherRepo], { encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);

    // Captured agy 1.5.16 multi-workspace shape: cwd is the non-git agent dir, workspacePaths includes the opted-in checkout.
    const multi = { cwd: agentDir, workspacePaths: [agentDir, f.repo], conversationId: 'conv-3473', transcriptPath: '' };
    const start = f.run('SessionStart', 'default', { ...multi, hookEventName: 'SessionStart' });
    expect([start.status, start.stderr]).toEqual([0, '']);
    expect(JSON.parse(start.stdout)).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining('[RepoHarness]') } }],
    });

    expectWorkspace(
      f.run('SessionStart', 'default', { ...multi, toolCall: { name: 'schedule', args: {} } }, ['REPO_HARNESS_SEAT=orchestrator']),
      true,
    );

    // PreInvocation and Stop resolve the opted-in checkout too instead of skipping as not-in-git-repo.
    const inbox = f.run('UserPromptSubmit', 'inbox', { ...multi, hookEventName: 'PreInvocation', invocationNum: 0 }, ['REPO_HARNESS_SEAT=worker-astra-medium']);
    expect([inbox.status, inbox.stderr]).toEqual([0, '']);
    const stop = f.run('Stop', 'default', { ...multi, hookEventName: 'Stop', executionNum: 0 });
    expect([stop.status, stop.stderr]).toEqual([0, '']);
    const events = readFileSync(join(f.repo, '.ai/harness/runs/hook-events.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as { host: string; event: string; session_id: string });
    expect(events.map(entry => entry.event)).toEqual(expect.arrayContaining(['SessionStart', 'UserPromptSubmit', 'Stop']));
    expect(events.every(entry => entry.host === 'antigravity')).toBe(true);

    // Same opted-in repository repeated via subdir/root/symlink is unambiguous.
    const okTool = { name: 'invoke_subagent', args: { TypeName: 'research' } };
    const dedup = f.run('SessionStart', 'default', { cwd: f.cwd, workspacePaths: [f.cwd, f.repo, repoLink], toolCall: okTool });
    expectWorkspace(dedup, true);

    // One opted-in repo alongside a non-opt-in git repo shows context for the opted-in repo.
    const mixed = f.run('SessionStart', 'default', {
      cwd: otherRepo, workspacePaths: [otherRepo, f.repo], toolCall: { name: 'schedule', args: {} },
    });
    expectWorkspace(mixed, true);

    // Two distinct opted-in repos are ambiguous and must fail closed on the seat-tools route.
    mkdirSync(join(otherRepo, '.ai/harness'), { recursive: true });
    writeFileSync(join(otherRepo, '.ai/harness/policy.json'), '{}\n');
    for (const cwd of [agentDir, f.repo]) {
      expectWorkspace(
        f.run('SessionStart', 'default', { cwd, workspacePaths: [agentDir, f.repo, otherRepo], toolCall: okTool }),
        false,
      );
    }
    expectWorkspace(
      f.run('SessionStart', 'default', { cwd: f.repo, workspacePaths: [f.repo, otherRepo], toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } }),
      false,
    );

    // Corrupted marker in a sibling workspace fails closed rather than silently skipping.
    rmSync(join(otherRepo, '.ai/harness'), { recursive: true });
    writeFileSync(join(otherRepo, '.ai/harness'), 'not a directory');
    expectWorkspace(
      f.run('SessionStart', 'default', { cwd: agentDir, workspacePaths: [agentDir, f.repo, otherRepo], toolCall: okTool }),
      false,
    );
    rmSync(join(otherRepo, '.ai/harness'));

    // A deleted workspace folder holds no files: it is skipped, and the session hooks still run for the opted-in checkout.
    const deleted = join(f.root, 'missing-workspace');
    const brokenLink = join(f.root, 'broken-workspace-link');
    symlinkSync(join(f.root, 'gone'), brokenLink);
    for (const missing of [deleted, brokenLink]) {
      const skipped = f.run('SessionStart', 'default', { cwd: f.repo, workspacePaths: [f.repo, missing], toolCall: okTool });
      expectWorkspace(skipped, true);
      expectWorkspace(
        f.run('SessionStart', 'default', { cwd: agentDir, workspacePaths: [agentDir, missing, f.repo], toolCall: { name: 'schedule', args: {} } }),
        true,
      );
    }

    // Malformed or unresolvable workspacePaths entries suppress context.
    for (const workspacePaths of ['not-an-array', null, ['relative/path'], [f.repo, join(f.repo, '.git/HEAD')], [f.repo, join(f.repo, '.git/HEAD/below')]]) {
      expectWorkspace(
        f.run('SessionStart', 'default', { cwd: f.repo, workspacePaths, toolCall: okTool }),
        false,
      );
    }

    // agy sends an empty cwd when the conversation has no workspace: no repository, so the call passes like any non-repo cwd.
    for (const noWorkspace of [{ cwd: '' }, { cwd: '', workspacePaths: [] }]) {
      const unbound = f.run('SessionStart', 'default', { ...noWorkspace, toolCall: okTool });
      expect([unbound.status, unbound.stdout, unbound.stderr]).toEqual([0, '', '']);
    }
    // An empty cwd beside workspace entries is not the no-workspace shape and still supplies no context.
    expectWorkspace(
      f.run('SessionStart', 'default', { cwd: '', workspacePaths: [f.repo], toolCall: okTool }),
      false,
    );

    // Confirmed absence of any opted-in repo across cwd and workspacePaths passes silently.
    const noOptIn = f.run('SessionStart', 'default', {
      cwd: agentDir, workspacePaths: [agentDir, otherRepo], toolCall: { name: 'schedule', args: {} },
    });
    expect([noOptIn.status, noOptIn.stdout, noOptIn.stderr]).toEqual([0, '', '']);
  }));
});
