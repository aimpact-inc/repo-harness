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
import { ANTIGRAVITY_SEAT_TOOL_DENIAL, ANTIGRAVITY_SEND_MESSAGE_DENIAL } from "../src/cli/hook/handler-registry";
import { renderAntigravityHookCommand } from "../src/cli/hook/host-adapter";
import { ORCHESTRATOR_QUESTION_DENIAL } from "../src/cli/hook/question-guard";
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
  function run(event: HookEvent, route: RouteId, input: unknown, extraEnv: string[] = route === 'seat-tools' ? ['REPO_HARNESS_SEAT=orchestrator'] : [], entry = HOOK_ENTRY) {
    const command = renderAntigravityHookCommand(process.execPath, entry, event, route);
    return spawnSync('/usr/bin/env', ['-i', ...env, ...extraEnv, '/bin/sh', '-c', command], {
      cwd: config, env: {}, input: JSON.stringify(input), encoding: 'utf8',
    });
  }
  return { root, config, repo, cwd, run };
}

function expectAntigravityDeny(result: { status: number | null; stdout: string; stderr: string }, reason: string) {
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe(`${JSON.stringify({ decision: 'deny', reason })}\n`);
  expect(result.stderr).toBe('');
}

describe.skipIf(process.platform === 'win32')('Antigravity hook protocol', () => {
  test('canonicalizes a symlink cwd, ignores a forged root, and passes only on confirmed absence', () => withAntigravityFixture(f => {
    const link = join(f.root, 'nested-link');
    symlinkSync(f.cwd, link);
    const toolCall = { name: 'schedule', args: {} };
    expectAntigravityDeny(f.run('PreToolUse', 'seat-tools', { cwd: link, toolCall }, ['REPO_HARNESS_SEAT=orchestrator', `HOOK_REPO_ROOT=${f.config}`]), ANTIGRAVITY_SEAT_TOOL_DENIAL);

    const broken = join(f.root, 'broken-cwd');
    symlinkSync(join(f.root, 'missing'), broken);
    for (const cwd of [broken, join(f.root, 'missing'), join(f.repo, '.git/HEAD')]) {
      expectAntigravityDeny(f.run('PreToolUse', 'seat-tools', { cwd, toolCall }), 'rh hook failed: seat-tools (repo-lookup-failed); the call is refused');
    }
    const noGit = f.run('PreToolUse', 'seat-tools', { cwd: f.config, toolCall }, ['REPO_HARNESS_SEAT=orchestrator', `HOOK_REPO_ROOT=${f.repo}`]);
    expect([noGit.status, noGit.stdout, noGit.stderr]).toEqual([0, '', '']);
    rmSync(join(f.repo, '.ai/harness/policy.json'));
    const noMarker = f.run('PreToolUse', 'seat-tools', { cwd: link, toolCall });
    expect([noMarker.status, noMarker.stdout, noMarker.stderr]).toEqual([0, '', '']);
    rmSync(join(f.repo, '.ai/harness'), { recursive: true });
    writeFileSync(join(f.repo, '.ai/harness'), 'not a directory');
    expectAntigravityDeny(f.run('PreToolUse', 'seat-tools', { cwd: link, toolCall }), 'rh hook failed: seat-tools (repo-lookup-failed); the call is refused');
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
      const refused = JSON.parse(f.run('PreToolUse', 'seat-tools', input).stdout);
      expect(refused.decision).toBe('deny');
      expect(refused.reason).toContain('Run: rh init --repo ');
      expect(refused.reason).toContain(realpathSync(f.repo));
    }
    const stop = f.run('Stop', 'default', { cwd: f.cwd, executionNum: 0 });
    expect([stop.status, stop.stdout]).toEqual([0, '']);
  }));

  test('Antigravity question modals are denied only for the orchestrator seat', () => withAntigravityFixture(f => {
    const input = { cwd: f.cwd, toolCall: { name: 'ask_question', args: {} } };
    const run = (seat?: string) => f.run('PreToolUse', 'question', input, seat ? [`REPO_HARNESS_SEAT=${seat}`] : []);
    expectAntigravityDeny(run('orchestrator'), ORCHESTRATOR_QUESTION_DENIAL);
    for (const seat of [undefined, 'worker-astra-medium']) {
      const allowed = run(seat);
      expect([allowed.status, allowed.stdout, allowed.stderr]).toEqual([0, '', '']);
    }
  }));

  test('Antigravity seat tool scope denies schedule and native delegation while allowing research subagent', () => withAntigravityFixture(f => {
    const run = (name: string, args: Record<string, unknown>, ...env: string[]) => f.run('PreToolUse', 'seat-tools', {
      cwd: f.cwd, toolCall: { name, args },
    }, env);
    const denial = ANTIGRAVITY_SEAT_TOOL_DENIAL;
    for (const name of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'run_workflow', 'swarm']) {
      expectAntigravityDeny(run(name, { prompt: 'opaque-payload' }, 'REPO_HARNESS_SEAT=worker-astra-medium', 'REPO_HARNESS_SEAT_TOOLS=read,schedule'), denial);
    }
    expectAntigravityDeny(
      run('send_message', { prompt: 'opaque-payload' }, 'REPO_HARNESS_SEAT=worker-astra-medium', 'REPO_HARNESS_SEAT_TOOLS=read,schedule'),
      ANTIGRAVITY_SEND_MESSAGE_DENIAL,
    );
    expectAntigravityDeny(run('invoke_subagent', { TypeName: 'research' }, 'REPO_HARNESS_SEAT='), denial);
    for (const tools of [[], ['REPO_HARNESS_SEAT_TOOLS='], ['REPO_HARNESS_SEAT_TOOLS=read,schedule,opaque-invalid'], ['REPO_HARNESS_SEAT_TOOLS=read,shell'], ['REPO_HARNESS_SEAT_TOOLS=read,schedule']]) {
      expectAntigravityDeny(run('schedule', {}, 'REPO_HARNESS_SEAT=orchestrator', ...tools), denial);
    }
    for (const args of [{ TypeName: 'self' }, { TypeName: 'browser' }, { TypeName: 'research', Workspace: 'branch' }, { TypeName: 'research', Workspace: 'share' }]) {
      expectAntigravityDeny(run('invoke_subagent', args, 'REPO_HARNESS_SEAT=orchestrator'), denial);
    }
    expectAntigravityDeny(run('invoke_subagent', { TypeName: 'research' }, 'REPO_HARNESS_SEAT=worker-helium-xhigh', 'REPO_HARNESS_SEAT_ROUTE=fast'), denial);
    for (const allowed of [
      run('run_workflow', {}),
      run('send_message', {}),
      run('schedule', {}),
      run('invoke_subagent', { TypeName: 'research' }, 'REPO_HARNESS_SEAT=orchestrator'),
      run('invoke_subagent', { TypeName: 'research', Workspace: 'inherit' }, 'REPO_HARNESS_SEAT=orchestrator'),
      run('invoke_subagent', { TypeName: 'research', Workspace: 'inherit' }, 'REPO_HARNESS_SEAT=worker-astra-xhigh', 'REPO_HARNESS_SEAT_ROUTE=deep'),
    ]) {
      expect([allowed.status, allowed.stdout, allowed.stderr]).toEqual([0, '', '']);
    }
  }));

  test('guard exceptions deny tool calls with fixed text', () => withAntigravityFixture(f => {
    const entry = join(f.config, 'throwing-guard.ts');
    const hook = join(import.meta.dir, '../src/cli/hook');
    // Inject a fault at the actual handler call in a separate process.
    writeFileSync(entry, `
import { runHookCli } from ${JSON.stringify(HOOK_ENTRY)};
import { getHandlerForRoute } from ${JSON.stringify(join(hook, 'handler-registry.ts'))};
import { getRoute } from ${JSON.stringify(join(hook, 'route-registry.ts'))};
const tuple = getRoute(process.argv[2], process.argv[4]);
Object.defineProperty(getHandlerForRoute(tuple), 'run', { value() { throw new Error('OPAQUE-CRASH-MARKER-3251'); } });
process.exit(runHookCli(process.argv.slice(2)));
`);
    expectAntigravityDeny(f.run('PreToolUse', 'seat-tools', { cwd: f.cwd, toolCall: { name: 'schedule', args: {} } }, ['REPO_HARNESS_SEAT=orchestrator'], entry),
      'rh hook failed: seat-tools (handler-failed); the call is refused');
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
    const result = f.run('PreToolUse', 'seat-tools', { cwd: f.cwd, toolCall }, extraEnv);
    expectAntigravityDeny(result, ANTIGRAVITY_SEAT_TOOL_DENIAL);
    // An allowlisted seat variable would survive bootstrap if Bun loaded .env.
    const auditEntry = join(f.config, 'audit-entry.ts');
    writeFileSync(auditEntry, `
import { runHookCli } from ${JSON.stringify(HOOK_ENTRY)};
for (const key of ['REPO_HARNESS_SEAT_STARTUP', 'AMBIENT_SECRET']) {
  if (process.env[key]) console.error(process.env[key]);
}
process.exit(runHookCli(process.argv.slice(2)));
`);
    const audit = f.run('PreToolUse', 'seat-tools', { cwd: f.cwd, toolCall }, extraEnv, auditEntry);
    expectAntigravityDeny(audit, ANTIGRAVITY_SEAT_TOOL_DENIAL);
    const output = [result, audit].map(({ stdout, stderr }) => stdout + stderr).join('');
    for (const marker of [startup, ambient]) expect(output).not.toContain(marker);
  }));

  test('resolves an opted-in checkout from workspacePaths when cwd is an agent dir, and fails closed on ambiguity or invalid entries', () => withAntigravityFixture(f => {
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

    expectAntigravityDeny(
      f.run('PreToolUse', 'seat-tools', { ...multi, toolCall: { name: 'schedule', args: {} } }, ['REPO_HARNESS_SEAT=orchestrator']),
      ANTIGRAVITY_SEAT_TOOL_DENIAL,
    );

    // PreInvocation and Stop resolve the opted-in checkout too instead of skipping as not-in-git-repo.
    const inbox = f.run('UserPromptSubmit', 'inbox', { ...multi, hookEventName: 'PreInvocation', invocationNum: 0 }, ['REPO_HARNESS_SEAT=worker-astra-medium']);
    expect([inbox.status, inbox.stderr]).toEqual([0, '']);
    const stop = f.run('Stop', 'default', { ...multi, hookEventName: 'Stop', executionNum: 0 });
    expect([stop.status, stop.stderr]).toEqual([0, '']);
    const events = readFileSync(join(f.repo, '.ai/harness/runs/hook-events.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as { host: string; event: string; session_id: string });
    expect(events.map(entry => entry.event)).toEqual(expect.arrayContaining(['SessionStart', 'PreToolUse', 'UserPromptSubmit', 'Stop']));
    expect(events.every(entry => entry.host === 'antigravity')).toBe(true);

    // Same opted-in repository repeated via subdir/root/symlink is unambiguous.
    const okTool = { name: 'invoke_subagent', args: { TypeName: 'research' } };
    const dedup = f.run('PreToolUse', 'seat-tools', { cwd: f.cwd, workspacePaths: [f.cwd, f.repo, repoLink], toolCall: okTool });
    expect([dedup.status, dedup.stdout, dedup.stderr]).toEqual([0, '', '']);

    // One opted-in repo alongside a non-opt-in git repo runs guards for the opted-in repo.
    const mixed = f.run('PreToolUse', 'seat-tools', {
      cwd: otherRepo, workspacePaths: [otherRepo, f.repo], toolCall: { name: 'schedule', args: {} },
    });
    expectAntigravityDeny(mixed, ANTIGRAVITY_SEAT_TOOL_DENIAL);

    // Two distinct opted-in repos are ambiguous and must fail closed on the seat-tools route.
    mkdirSync(join(otherRepo, '.ai/harness'), { recursive: true });
    writeFileSync(join(otherRepo, '.ai/harness/policy.json'), '{}\n');
    for (const cwd of [agentDir, f.repo]) {
      expectAntigravityDeny(
        f.run('PreToolUse', 'seat-tools', { cwd, workspacePaths: [agentDir, f.repo, otherRepo], toolCall: okTool }),
        'rh hook failed: seat-tools (repo-lookup-failed); the call is refused',
      );
    }
    expectAntigravityDeny(
      f.run('PreToolUse', 'seat-tools', { cwd: f.repo, workspacePaths: [f.repo, otherRepo], toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } }),
      'rh hook failed: seat-tools (repo-lookup-failed); the call is refused',
    );

    // Corrupted marker in a sibling workspace fails closed rather than silently skipping.
    rmSync(join(otherRepo, '.ai/harness'), { recursive: true });
    writeFileSync(join(otherRepo, '.ai/harness'), 'not a directory');
    expectAntigravityDeny(
      f.run('PreToolUse', 'seat-tools', { cwd: agentDir, workspacePaths: [agentDir, f.repo, otherRepo], toolCall: okTool }),
      'rh hook failed: seat-tools (repo-lookup-failed); the call is refused',
    );
    rmSync(join(otherRepo, '.ai/harness'));

    // A deleted workspace folder holds no files: it is skipped, and the guards still run for the opted-in checkout.
    const deleted = join(f.root, 'missing-workspace');
    const brokenLink = join(f.root, 'broken-workspace-link');
    symlinkSync(join(f.root, 'gone'), brokenLink);
    for (const missing of [deleted, brokenLink]) {
      const skipped = f.run('PreToolUse', 'seat-tools', { cwd: f.repo, workspacePaths: [f.repo, missing], toolCall: okTool });
      expect([skipped.status, skipped.stdout, skipped.stderr]).toEqual([0, '', '']);
      expectAntigravityDeny(
        f.run('PreToolUse', 'seat-tools', { cwd: agentDir, workspacePaths: [agentDir, missing, f.repo], toolCall: { name: 'schedule', args: {} } }),
        ANTIGRAVITY_SEAT_TOOL_DENIAL,
      );
    }

    // Malformed or unresolvable workspacePaths entries fail closed.
    for (const workspacePaths of ['not-an-array', null, ['relative/path'], [f.repo, join(f.repo, '.git/HEAD')], [f.repo, join(f.repo, '.git/HEAD/below')]]) {
      expectAntigravityDeny(
        f.run('PreToolUse', 'seat-tools', { cwd: f.repo, workspacePaths, toolCall: okTool }),
        'rh hook failed: seat-tools (repo-lookup-failed); the call is refused',
      );
    }

    // agy sends an empty cwd when the conversation has no workspace: no repository, so the call passes like any non-repo cwd.
    for (const noWorkspace of [{ cwd: '' }, { cwd: '', workspacePaths: [] }]) {
      const unbound = f.run('PreToolUse', 'seat-tools', { ...noWorkspace, toolCall: okTool });
      expect([unbound.status, unbound.stdout, unbound.stderr]).toEqual([0, '', '']);
    }
    // An empty cwd beside workspace entries is not the no-workspace shape and still fails closed.
    expectAntigravityDeny(
      f.run('PreToolUse', 'seat-tools', { cwd: '', workspacePaths: [f.repo], toolCall: okTool }),
      'rh hook failed: seat-tools (repo-lookup-failed); the call is refused',
    );

    // Confirmed absence of any opted-in repo across cwd and workspacePaths passes silently.
    const noOptIn = f.run('PreToolUse', 'seat-tools', {
      cwd: agentDir, workspacePaths: [agentDir, otherRepo], toolCall: { name: 'schedule', args: {} },
    });
    expect([noOptIn.status, noOptIn.stdout, noOptIn.stderr]).toEqual([0, '', '']);
  }));
});
