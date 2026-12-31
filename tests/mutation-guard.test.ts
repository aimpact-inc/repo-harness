import { beforeAll, describe, expect, test } from 'bun:test';
import { recordInstallOwnership, seedGlobalPackageFixture } from './helpers/install-ownership';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve, sep } from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { ANTIGRAVITY_GUARD_DENIAL } from '../src/cli/hook/host-adapter';
import { runMutationGuard } from '../src/cli/hook/mutation-guard';
import { ledgerCreated, registerInstallLedger, underRoot } from '../src/cli/hook/safety-hook';
import { createdPaths } from '../src/effects/host-config/path-records';
import { hostConfigPaths } from '../src/effects/host-config/store';
import { getRoute } from '../src/cli/hook/route-registry';
import { buildHookCommand } from '../src/cli/installer/managed-entries';
import { hookIdentity } from './helpers/hook-identity';

const OUTSIDE = '/etc/hosts';
const posixOnly = test.skipIf(process.platform === 'win32');

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(result.stderr);
}

function initRepo(cwd: string): void {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.email', 'mutation-guard@example.com']);
  git(cwd, ['config', 'user.name', 'Mutation Guard Test']);
  mkdirSync(join(cwd, '.ai/harness'), { recursive: true });
  writeFileSync(join(cwd, '.ai/harness/policy.json'), '{}\n');
  writeFileSync(join(cwd, 'README.md'), '# fixture\n');
  git(cwd, ['add', '.']);
  git(cwd, ['commit', '-m', 'seed']);
}

function invoke(cwd: string, payload: Record<string, unknown>, runId: string | null = null) {
  return runMutationGuard({ repoRoot: cwd, payload, identity: hookIdentity({ runId }), env: process.env });
}

function edit(cwd: string, filePath: string) {
  return invoke(cwd, { tool_input: { file_path: filePath } });
}

function failureRecords(cwd: string): Array<Record<string, unknown>> {
  const path = join(cwd, '.ai/harness/failures/latest.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

const HOOK_ENTRY = join(import.meta.dir, '../src/cli/hook-entry.ts');
beforeAll(() => { seedGlobalPackageFixture(); });

describe('safety hook: file targets', () => {
  test('keeps canonical checkout components case-sensitive', () => {
    const checkout = resolve('Work', 'Repo');
    const root = checkout.split(sep);
    const sibling = join(dirname(checkout), 'REPO');
    expect(underRoot(root, checkout, true)).toBe(true);
    expect(underRoot(root, join(checkout, 'notes.txt'))).toBe(true);
    expect(underRoot(root, sibling, true)).toBe(false);
    expect(underRoot(root, join(sibling, 'notes.txt'))).toBe(false);
  });

  posixOnly('the host agent may change its own memory and plans; the rest of its home directory stays protected', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'edit-guard-agent-output-')));
    const cwd = join(root, 'repo');
    const home = join(root, 'home');
    try {
      for (const dir of [cwd, join(root, 'tmp'), join(root, 'managed'), join(home, '.claude/projects/p/memory'), join(home, '.claude/plans'), join(home, '.codex/memories')]) {
        mkdirSync(dir, { recursive: true });
      }
      initRepo(cwd);
      for (const file of ['.claude/projects/p/memory/MEMORY.md', '.claude/plans/plan.md', '.claude/settings.json', '.codex/memories/MEMORY.md']) {
        writeFileSync(join(home, file), 'x');
      }
      // The hook child's temp and managed worktree roots are fixture directories, so HOME is outside every other root.
      const hook = (host: 'claude' | 'codex', toolInput: Record<string, string>) => spawnSync(process.execPath,
        [HOOK_ENTRY, 'PreToolUse', '--route', 'edit'], {
          cwd, encoding: 'utf8',
          input: JSON.stringify({ tool_name: 'Write', cwd, tool_input: toolInput }),
          env: { PATH: process.env.PATH, HOME: home, HOOK_HOST: host, HOOK_REPO_ROOT: cwd, TMPDIR: join(root, 'tmp'), REPO_HARNESS_WORKTREE_ROOT: join(root, 'managed') },
        });
      expect(hook('claude', { file_path: join(home, '.claude/projects/p/memory/MEMORY.md') }).status).toBe(0);
      expect(hook('claude', { file_path: join(home, '.claude/plans/plan.md') }).status).toBe(0);
      expect(hook('codex', { file_path: join(home, '.codex/memories/MEMORY.md') }).status).toBe(0);
      // Another host's memory and the host's own settings are not its output.
      expect(hook('claude', { file_path: join(home, '.codex/memories/MEMORY.md') }).status).toBe(2);
      const settings = hook('claude', { file_path: join(home, '.claude/settings.json') });
      expect(settings.status).toBe(2);
      expect(settings.stderr).toContain(`${home}/.claude/projects/*/memory`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);

  test('the install ledger records rh-created files and trees; user files and an unreadable ledger record nothing', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'safety-ledger-')));
    const env: NodeJS.ProcessEnv = { HOME: home };
    try {
      const skill = join(home, '.claude/skills/repo-harness-cross-review');
      const cli = join(home, '.bun/bin/rh');
      mkdirSync(skill, { recursive: true }); mkdirSync(join(home, '.bun/bin'), { recursive: true });
      writeFileSync(join(skill, 'SKILL.md'), 'skill');
      writeFileSync(cli, 'cli');
      recordInstallOwnership([skill, cli], env);
      // hook-entry registers the installer's reader in the host process.
      registerInstallLedger(createdPaths);
      expect(ledgerCreated(join(skill, 'SKILL.md'), env)).toBe(true);
      expect(ledgerCreated(cli, env)).toBe(true);
      expect(ledgerCreated(join(home, '.claude/settings.json'), env)).toBe(false);
      expect(ledgerCreated(join(home, '.bun/bin/rh-other'), env)).toBe(false);
      const ledger = hostConfigPaths(env).ledger;
      const recorded = readFileSync(ledger);
      writeFileSync(ledger, '{');
      expect(ledgerCreated(cli, env)).toBe(false);
      writeFileSync(ledger, recorded);
      // #3266: a record proves rh's ownership only while the path is still the entry that rh wrote: a same-bytes copy, an edit
      // and a link are the user's.
      renameSync(cli, `${cli}.old`);
      writeFileSync(cli, 'cli');
      expect(ledgerCreated(cli, env)).toBe(false);
      writeFileSync(cli, 'cli\nuser line\n');
      expect(ledgerCreated(cli, env)).toBe(false);
      writeFileSync(join(skill, 'SKILL.md'), 'skill\nuser line\n');
      expect(ledgerCreated(join(skill, 'SKILL.md'), env)).toBe(false);
      writeFileSync(join(home, 'mine.txt'), 'user');
      rmSync(cli);
      symlinkSync(join(home, 'mine.txt'), cli);
      expect(ledgerCreated(cli, env)).toBe(false);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

/** The installed host path: `repo-harness-hook PreToolUse --route edit` in a child process with an isolated HOME. */
function hostEdit(cwd: string, home: string, toolInput: Record<string, string>, host: 'claude' | 'codex' = 'claude') {
  const result = spawnSync(process.execPath, [HOOK_ENTRY, 'PreToolUse', '--route', 'edit'], {
    cwd,
    encoding: 'utf-8',
    input: JSON.stringify({ tool_name: 'command' in toolInput ? 'apply_patch' : 'Edit', tool_input: toolInput }),
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, HOOK_HOST: host, HOOK_REPO_ROOT: cwd },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('safety hook: edit route', () => {
  test('an ordinary edit is allowed and ignores old markers', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-cutover-')));
    try {
      initRepo(cwd);
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      writeFileSync(join(cwd, '.claude/.require-worktree'), '');
      const result = edit(cwd, 'src/security/feature.ts');
      expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
      expect(failureRecords(cwd)).toEqual([]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  posixOnly('a denial writes one stderr reason with its fix and one failure record with the payload run id', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-denial-')));
    try {
      initRepo(cwd);
      const result = invoke(cwd, { tool_input: { file_path: OUTSIDE } }, 'run-from-payload');
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      const lines = result.stderr.trimEnd().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^\[UserFileGuard\] I2: the edit would overwrite \S*\/etc\/hosts, an existing file outside the allowed roots \(/);
      expect(lines[1]).toBe(`  Fix: Work on a copy inside an allowed root, or the user can edit ${OUTSIDE} themselves.`);
      const records = failureRecords(cwd);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        guard: 'UserFileGuard',
        action: 'block',
        failure_class: 'state_violation',
        run_id: 'run-from-payload',
      });
      expect(existsSync(join(cwd, '.ai/harness/state/circuit-breaker.json'))).toBe(false);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  posixOnly('the fix names the managed worktree root for a file in a linked worktree outside the roots', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-linked-worktree-')));
    const [cwd, home, managed, linked, clone] = ['repo', 'home', 'managed', 'projects/app-wt', 'projects/clone'].map(name => join(root, name));
    const savedTmp = process.env.TMPDIR;
    try {
      for (const dir of [cwd, home, managed, join(root, 'tmp'), join(linked, 'src'), join(clone, '.git'), join(clone, 'src')]) mkdirSync(dir, { recursive: true });
      initRepo(cwd);
      writeFileSync(join(linked, '.git'), `gitdir: ${cwd}/.git/worktrees/app-wt\n`);
      for (const dir of [linked, clone]) writeFileSync(join(dir, 'src/a.ts'), 'x');
      process.env.TMPDIR = join(root, 'tmp');
      const fix = (path: string) => runMutationGuard({
        repoRoot: cwd, payload: { tool_input: { file_path: path } }, identity: hookIdentity({}), env: { HOME: home, REPO_HARNESS_WORKTREE_ROOT: managed },
      }).stderr.split('\n')[1];
      expect(fix(join(linked, 'src/a.ts'))).toBe(`  Fix: ${linked} is a linked Git worktree outside the allowed roots: create the task worktree at `
        + `${managed}/<repo>-wt-<slug>, or the user can edit ${linked}/src/a.ts themselves.`);
      expect(fix(join(clone, 'src/a.ts'))).toBe(`  Fix: Work on a copy inside an allowed root, or the user can edit ${clone}/src/a.ts themselves.`);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
      rmSync(root, { recursive: true, force: true });
    }
  });
  posixOnly('Antigravity denies protected HOME writes with fixed text in every mode and leaves brain artifacts writable', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agy-guard-')));
    const [cwd, home, scratch] = ['repo', 'home', 'tmp'].map(name => join(root, name));
    const savedTmp = process.env.TMPDIR;
    try {
      for (const dir of [cwd, home, scratch]) mkdirSync(dir);
      initRepo(cwd);
      process.env.TMPDIR = scratch;
      const agyEnv = { HOME: home, REPO_HARNESS_WORKTREE_ROOT: scratch };
      const agyId = hookIdentity({ host: 'antigravity' });
      const edit = (file_path: string, extra: Record<string, unknown> = {}) => runMutationGuard({
        repoRoot: cwd, payload: { ...extra, tool_input: { file_path } }, identity: agyId, env: agyEnv,
      });
      const denied = (guard: 'UserFileGuard') => ({
        exitCode: 2,
        stdout: '',
        stderr: `[${guard}] ${ANTIGRAVITY_GUARD_DENIAL}\n  Fix: Ask the user to review the operation and run it locally.\n`,
      });
      const gemini = join(home, '.gemini');
      for (const file of ['antigravity/brain/s/notes.md', 'antigravity-cli/brain/s/notes.md', 'antigravity-ide/brain/s/notes.md',
        'config/AGENTS.md', 'antigravity-cli/antigravity-oauth-token']) {
        const path = join(gemini, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, 'synthetic fixture');
        expect(edit(path)).toEqual(file.includes('/brain/') ? { exitCode: 0, stdout: '', stderr: '' } : denied('UserFileGuard'));
      }
      // Even a payload carrying a prompting Claude permission_mode must still fail closed on Antigravity.
      expect(edit(join(gemini, 'config/AGENTS.md'), { permission_mode: 'default' })).toEqual(denied('UserFileGuard'));
      const brain = join(gemini, 'antigravity/brain');
      renameSync(brain, join(gemini, 'antigravity/parked'));
      symlinkSync(gemini, brain);
      expect(edit(join(brain, 'config/AGENTS.md'))).toEqual(denied('UserFileGuard'));
      const records = failureRecords(cwd);
      expect(records.map(record => ({ guard: record.guard, action: record.action, reason: record.reason }))).toEqual([
        { guard: 'UserFileGuard', action: 'block', reason: ANTIGRAVITY_GUARD_DENIAL },
        { guard: 'UserFileGuard', action: 'block', reason: ANTIGRAVITY_GUARD_DENIAL },
        { guard: 'UserFileGuard', action: 'block', reason: ANTIGRAVITY_GUARD_DENIAL },
        { guard: 'UserFileGuard', action: 'block', reason: ANTIGRAVITY_GUARD_DENIAL },
      ]);
      expect(JSON.stringify(records)).not.toContain('AGENTS.md');
      expect(JSON.stringify(records)).not.toContain('antigravity-oauth-token');
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
      rmSync(root, { recursive: true, force: true });
    }
  });

  posixOnly('REPO_HARNESS_SEAT_EDIT_SCOPE enforces none and invalid values across claude, pi, codex, and antigravity (#3795)', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-edit-scope-cross-host-')));
    const [cwd, home, scratchDir] = ['repo', 'home', 'scratch'].map(name => join(root, name)) as [string, string, string];
    try {
      for (const dir of [cwd, home, scratchDir]) mkdirSync(dir, { recursive: true });
      initRepo(cwd);
      const scratchFile = join(scratchDir, 'note.md');
      const repoFile = join(cwd, 'README.md');
      const check = (
        host: 'claude' | 'pi' | 'codex' | 'antigravity',
        scope: string | undefined,
        payload: Record<string, unknown>,
      ) => runMutationGuard({
        repoRoot: cwd,
        payload,
        identity: hookIdentity({ host }),
        env: { HOME: home, ...(scope === undefined ? {} : { REPO_HARNESS_SEAT_EDIT_SCOPE: scope }) },
      });

      const noneReason = 'rh hook: the seat edit scope forbids file edits';
      const invalidReason = 'rh hook: invalid REPO_HARNESS_SEAT_EDIT_SCOPE';

      for (const host of ['claude', 'pi', 'codex', 'antigravity'] as const) {
        const makePayload = (path: string) => host === 'codex'
          ? { tool_input: { command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-a\n+b\n*** End Patch` } }
          : { permission_mode: 'default', tool_input: { file_path: path } };

        // none denies even tmpdir scratch files.
        const deniedNone = check(host, 'none', makePayload(scratchFile));
        expect({ host, exitCode: deniedNone.exitCode, reason: deniedNone.reason, permission: deniedNone.permission }).toEqual({
          host, exitCode: 2, reason: 'seat-edit-scope', permission: { decision: 'deny', reason: noneReason },
        });

        // An invalid scope and the retired tmp_only scope fail closed.
        for (const scope of ['bogus', 'tmp_only']) {
          const deniedInvalid = check(host, scope, makePayload(scratchFile));
          expect({ host, scope, exitCode: deniedInvalid.exitCode, reason: deniedInvalid.reason, permission: deniedInvalid.permission }).toEqual({
            host, scope, exitCode: 2, reason: 'seat-edit-scope', permission: { decision: 'deny', reason: invalidReason },
          });
        }

        // workspace allows repo file edits.
        const allowedWorkspace = check(host, 'workspace', makePayload(repoFile));
        expect({ host, exitCode: allowedWorkspace.exitCode, stderr: allowedWorkspace.stderr }).toEqual({
          host, exitCode: 0, stderr: '',
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a missing edit target fails closed and legacy path aliases are not read', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-missing-path-')));
    try {
      initRepo(cwd);
      for (const payload of [
        {},
        { tool_input: {} },
        { file_path: 'src/x.ts' },
        { trigger_file_path: 'src/x.ts', parent_file_path: 'src/x.ts' },
      ]) {
        const result = invoke(cwd, payload);
        expect({ payload, exitCode: result.exitCode }).toEqual({ payload, exitCode: 2 });
        expect(result.stderr).toContain('[EditScopeGuard] Edit input did not expose a target path in tool_input.file_path.');
        expect(result.stderr).toContain('  Fix: ');
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  posixOnly('host edit route refuses an outside overwrite and allows an outside create and worktree writes on Claude and Codex', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-i2-')));
    const cwd = join(root, 'repo');
    const home = join(root, 'home');
    try {
      mkdirSync(cwd, { recursive: true }); mkdirSync(home, { recursive: true });
      initRepo(cwd);
      const patch = (body: string) => ({ command: `*** Begin Patch\n${body}\n*** End Patch` });
      symlinkSync(OUTSIDE, join(cwd, 'external-link'));
      expect(hostEdit(cwd, home, patch('*** Update File: external-link\n@@\n-a\n+b'), 'codex').status).toBe(2);
      expect(hostEdit(cwd, home, patch('*** Delete File: external-link'), 'codex').status).toBe(0);
      for (const host of ['claude', 'codex'] as const) {
        for (const toolInput of [
          { file_path: OUTSIDE }, patch(`*** Update File: ${OUTSIDE}\n@@\n-a\n+b`), patch(`*** Delete File: ${OUTSIDE}`),
          patch(`*** Add File: ${OUTSIDE}\n+x`), patch(`*** Update File: README.md\n*** Move to: ${OUTSIDE}\n@@\n-a\n+b`),
        ]) {
          const result = hostEdit(cwd, home, toolInput, host);
          expect({ host, toolInput, status: result.status }).toEqual({ host, toolInput, status: 2 });
          expect(`${result.stdout}${result.stderr}`).toContain('[UserFileGuard] I2:');
        }
        for (const toolInput of [
          { file_path: '/etc/repo-harness-safety-new' }, { file_path: `${cwd}/README.md` }, { file_path: `${root}/outside/notes.md` },
          patch('*** Add File: src/new.ts\n+x'), patch('*** Update File: README.md\n@@\n-a\n+b'), patch('*** Delete File: README.md'),
        ]) {
          expect({ host, toolInput, status: hostEdit(cwd, home, toolInput, host).status }).toEqual({ host, toolInput, status: 0 });
        }
      }
      // An interactive Claude session asks the user; a bypass session, the owner's included, gets the deny with the user step.
      const claudeWrite = (permissionMode: string) => spawnSync(process.execPath, [HOOK_ENTRY, 'PreToolUse', '--route', 'edit'], {
        cwd, encoding: 'utf-8',
        input: JSON.stringify({ tool_name: 'Write', permission_mode: permissionMode, tool_input: { file_path: OUTSIDE, content: 'x' } }),
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, HOOK_HOST: 'claude', HOOK_REPO_ROOT: cwd },
      });
      const asked = claudeWrite('default');
      expect(asked.status).toBe(0);
      expect(JSON.parse(asked.stdout).hookSpecificOutput).toMatchObject({ permissionDecision: 'ask' });
      expect(JSON.parse(asked.stdout).hookSpecificOutput.permissionDecisionReason).toContain('[UserFileGuard] I2:');
      const bypass = claudeWrite('bypassPermissions');
      expect(bypass.status).toBe(2);
      expect(bypass.stderr).toContain(`the user can edit ${OUTSIDE} themselves`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
  posixOnly('host edit route checks apply_patch headers that Codex accepts with surrounding whitespace', () => {
    // codex-cli 0.160.0 trims file hunk headers with Rust str::trim (Unicode
    // White_Space, including U+0085 that JS \s lacks) before it matches them.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-patch-indent-')));
    const cwd = join(root, 'repo');
    const home = join(root, 'home');
    try {
      mkdirSync(cwd, { recursive: true }); mkdirSync(home, { recursive: true });
      initRepo(cwd);
      for (const indent of ['  ', '\t', '\u0085', '\u3000']) {
        const command = `*** Begin Patch\n*** Add File: src/okay.ts\n+okay\n${indent}*** Delete File: ${OUTSIDE}\n*** End Patch`;
        for (const host of ['claude', 'codex'] as const) {
          const result = hostEdit(cwd, home, { command }, host);
          expect({ host, indent, status: result.status }).toEqual({ host, indent, status: 2 });
          expect(`${result.stdout}${result.stderr}`).toContain('[UserFileGuard]');
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
  posixOnly('host edit route keeps an I2 deny when diagnostic I/O fails', () => {
    const faults: Record<string, (cwd: string) => void> = {
      'read-only failure log directory': (cwd) => {
        mkdirSync(join(cwd, '.ai/harness/failures'), { recursive: true });
        chmodSync(join(cwd, '.ai/harness/failures'), 0o555);
      },
      'failure log path is a directory': (cwd) => mkdirSync(join(cwd, '.ai/harness/failures/latest.jsonl'), { recursive: true }),
    };
    for (const [fault, install] of Object.entries(faults)) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-diagnostic-fault-')));
      const cwd = join(root, 'repo');
      const home = join(root, 'home');
      try {
        mkdirSync(cwd, { recursive: true }); mkdirSync(home, { recursive: true });
        initRepo(cwd);
        install(cwd);
        const result = hostEdit(cwd, home, { file_path: OUTSIDE });
        expect({ fault, status: result.status }).toEqual({ fault, status: 2 });
        expect(result.stderr).toContain('[UserFileGuard] I2: the edit would overwrite');
        expect(result.stderr).toContain('  Fix: ');
        expect(result.stderr).not.toContain('mutation-guard failed');
        expect(result.stderr).toContain('[UserFileGuard] Failure log not written.\n');
      } finally {
        if (existsSync(join(cwd, '.ai/harness/failures'))) chmodSync(join(cwd, '.ai/harness/failures'), 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 60_000);
  posixOnly('denial refuses symlinked failure-log leaf and ancestor paths without touching outside files', () => {
    const sentinel = '{"keep":true}\n';
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly setup: (cwd: string, outside: string) => { readonly sentinelPath?: string; readonly absentPath?: string };
    }> = [
      {
        label: 'leaf symlink to outside file',
        setup: (cwd, outside) => {
          const sentinelPath = join(outside, 'settings.json');
          writeFileSync(sentinelPath, sentinel);
          mkdirSync(join(cwd, '.ai/harness/failures'), { recursive: true });
          symlinkSync(sentinelPath, join(cwd, '.ai/harness/failures/latest.jsonl'));
          return { sentinelPath };
        },
      },
      {
        label: 'dangling leaf symlink outside repository',
        setup: (cwd, outside) => {
          const absentPath = join(outside, 'created.jsonl');
          mkdirSync(join(cwd, '.ai/harness/failures'), { recursive: true });
          symlinkSync(absentPath, join(cwd, '.ai/harness/failures/latest.jsonl'));
          return { absentPath };
        },
      },
      {
        label: 'leaf symlink to stdout',
        setup: (cwd) => {
          mkdirSync(join(cwd, '.ai/harness/failures'), { recursive: true });
          symlinkSync('/dev/stdout', join(cwd, '.ai/harness/failures/latest.jsonl'));
          return {};
        },
      },
      {
        label: 'ancestor symlink at .ai/harness/failures',
        setup: (cwd, outside) => {
          const dir = join(outside, 'failures-dir');
          mkdirSync(dir, { recursive: true });
          const sentinelPath = join(dir, 'latest.jsonl');
          writeFileSync(sentinelPath, sentinel);
          symlinkSync(dir, join(cwd, '.ai/harness/failures'));
          return { sentinelPath };
        },
      },
      {
        label: 'ancestor symlink at .ai/harness',
        setup: (cwd, outside) => {
          const dir = join(outside, 'harness-dir');
          mkdirSync(join(dir, 'failures'), { recursive: true });
          writeFileSync(join(dir, 'policy.json'), '{}\n');
          const sentinelPath = join(dir, 'failures/latest.jsonl');
          writeFileSync(sentinelPath, sentinel);
          rmSync(join(cwd, '.ai/harness'), { recursive: true, force: true });
          symlinkSync(dir, join(cwd, '.ai/harness'));
          return { sentinelPath };
        },
      },
    ];
    for (const { label, setup } of cases) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-log-symlink-')));
      const [cwd, home, outside] = ['repo', 'home', 'outside'].map(name => join(root, name));
      try {
        for (const dir of [cwd, home, outside]) mkdirSync(dir, { recursive: true });
        initRepo(cwd);
        const { sentinelPath, absentPath } = setup(cwd, outside);
        const agyId = hookIdentity({ host: 'antigravity' });
        const agyEnv = { HOME: home, REPO_HARNESS_WORKTREE_ROOT: join(root, 'wt') };
        const expectedStderr = `[UserFileGuard] ${ANTIGRAVITY_GUARD_DENIAL}\n  Fix: Ask the user to review the operation and run it locally.\n[UserFileGuard] Failure log not written.\n`;
        expect({ label, edit: runMutationGuard({ repoRoot: cwd, payload: { tool_input: { file_path: OUTSIDE } }, identity: agyId, env: agyEnv }) })
          .toEqual({ label, edit: { exitCode: 2, stdout: '', stderr: expectedStderr } });
        const hook = spawnSync(process.execPath, [HOOK_ENTRY, 'PreToolUse', '--route', 'edit'], {
          cwd,
          encoding: 'utf-8',
          input: JSON.stringify({ cwd, toolCall: { name: 'write_file', args: { Path: OUTSIDE } } }),
          env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, HOOK_HOST: 'antigravity' },
        });
        expect({ label, status: hook.status, stdout: hook.stdout, stderr: hook.stderr }).toEqual({
          label,
          status: 0,
          stdout: `${JSON.stringify({ decision: 'deny', reason: ANTIGRAVITY_GUARD_DENIAL })}\n`,
          stderr: '',
        });
        if (sentinelPath) expect(readFileSync(sentinelPath, 'utf8')).toBe(sentinel);
        if (absentPath) expect(existsSync(absentPath)).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }, 60_000);
  posixOnly('unparseable patch fails closed and an outside target stops the batch', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-cutover-patch-')));
    try {
      initRepo(cwd);
      const unparseable = invoke(cwd, { tool_input: { command: 'unparseable' } });
      expect(unparseable.exitCode).toBe(2);
      expect(unparseable.stderr).toContain('[ApplyPatchScopeGuard]');
      const result = invoke(cwd, { tool_input: { command: `*** Begin Patch\n*** Delete File: ${OUTSIDE}\n*** Add File: src/okay.ts\n+okay\n*** End Patch` } });
      expect(result.exitCode).toBe(2); expect(result.stderr).toContain('UserFileGuard');
      expect(failureRecords(cwd)).toHaveLength(2);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
  test('one managed edit of an unowned path runs only the root lookup and writes no effective state', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-git-probe-')));
    const bin = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-git-probe-bin-')));
    try {
      initRepo(cwd);
      const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const gitLog = join(bin, 'git.log');
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_LOG"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, 'repo-harness-hook'), `#!/bin/sh\nexec "${process.execPath}" "${HOOK_ENTRY}" "$@"\n`, { mode: 0o755 });
      const route = getRoute('PreToolUse', 'edit');
      if (!route) throw new Error('missing PreToolUse.edit route');
      const hostEnv: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, GIT_LOG: gitLog };
      delete hostEnv.HOOK_REPO_ROOT;
      delete hostEnv.HOOK_HOST;
      const result = spawnSync('sh', ['-c', buildHookCommand(route, 'claude')], {
        cwd,
        env: hostEnv,
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'src/feature.ts', content: 'x' } }),
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(gitLog, 'utf8').trim().split('\n')).toEqual(['rev-parse --show-toplevel']);
    } finally { rmSync(cwd, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true }); }
  }, 30_000);

  test('allowed edits emit no CapabilityOwner stdout and skip ownership lookup', () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mutation-owner-skipped-')));
    try {
      initRepo(cwd);
      writeFileSync(join(cwd, '.ai/harness/policy.json'), `${JSON.stringify({ version: 1, context: { capability_source: 'archcontext' } })}\n`);
      mkdirSync(join(cwd, '.archcontext/model/nodes'), { recursive: true });
      writeFileSync(join(cwd, '.archcontext/model/nodes/capability.core.owned.yaml'), [
        'schemaVersion: archcontext.node/v2', 'id: capability.core.owned', 'kind: capability', 'name: owned', 'status: active',
        'summary: Owned core code', 'responsibilities:', '  - Own the core code', 'source:', '  include:', '    - src/owned/**',
        'extensions:', '  contractFiles:', '    agents: AGENTS.md', '    claude: CLAUDE.md', '  lspProfile: typescript-lsp', '  verification: []', '',
      ].join('\n'));
      mkdirSync(join(cwd, 'src/owned'), { recursive: true });
      writeFileSync(join(cwd, 'src/owned/a.ts'), 'export const a = 1;\n');
      writeFileSync(join(cwd, 'src/owned/b.ts'), 'export const b = 1;\n');
      git(cwd, ['add', '.']);
      git(cwd, ['commit', '-m', 'owned code']);

      const result = runMutationGuard({
        repoRoot: cwd,
        payload: { tool_input: { file_path: 'src/owned/b.ts' } },
        identity: hookIdentity({ host: 'codex' }),
        env: process.env,
      });
      expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }, 30_000);
});
