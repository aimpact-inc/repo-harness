import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LANDLOCK_FS_ACCESS_FLAGS,
  SeatSandboxError,
  type SeatSandboxErrorCode,
  buildBwrapArgv,
  buildLandlockRuleset,
  buildSeatSandboxProfile,
  isSeatSandboxSupportedPlatform,
  prepareSeatSandboxLaunch,
  renderSeatbeltProfile,
  resolveSeatSandboxProfile,
  scrubSandboxEnv,
} from '../../src/effects/runtime/seat-sandbox';

function expectSandboxError(fn: () => unknown, code: SeatSandboxErrorCode): void {
  try {
    fn();
    throw new Error(`Expected SeatSandboxError(${code}), but function succeeded`);
  } catch (error) {
    expect(error).toBeInstanceOf(SeatSandboxError);
    expect((error as SeatSandboxError).code).toBe(code);
  }
}

describe('seat sandbox pure profile and platform renderers (#4049)', () => {
  test('validates inputs fail-closed and rejects unsupported platforms', () => {
    expect(isSeatSandboxSupportedPlatform('darwin')).toBe(true);
    expect(isSeatSandboxSupportedPlatform('linux')).toBe(true);
    expect(isSeatSandboxSupportedPlatform('win32')).toBe(false);

    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'bogus' as 'claude', editScope: 'workspace', homeDir: '/Users/a', tmpDir: '/tmp', repoRoot: '/work/r' }),
      'seat_sandbox_invalid_host',
    );
    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'claude', editScope: 'all' as 'workspace', homeDir: '/Users/a', tmpDir: '/tmp', repoRoot: '/work/r' }),
      'seat_sandbox_invalid_scope',
    );
    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: 'relative/home', tmpDir: '/tmp', repoRoot: '/work/r' }),
      'seat_sandbox_invalid_path',
    );
    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: '/Users/a', tmpDir: '/tmp', repoRoot: '/work/../etc' }),
      'seat_sandbox_invalid_path',
    );
    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: '/Users/a', tmpDir: '/tmp', repoRoot: null }),
      'seat_sandbox_invalid_path',
    );
    expectSandboxError(
      () => buildSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: '/', tmpDir: '/tmp', repoRoot: '/work/r' }),
      'seat_sandbox_invalid_path',
    );
    expectSandboxError(
      () => prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: '/Users/a',
        tmpDir: '/tmp',
        repoRoot: '/work/r',
        commandArgv: ['/bin/true'],
        platform: 'win32',
      }),
      'seat_sandbox_unsupported_platform',
    );
  });

  test('derives Seatbelt, Linux bwrap, and Landlock projections from one profile source', () => {
    const profile = buildSeatSandboxProfile({
      host: 'codex',
      editScope: 'workspace',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      managedWorktreeRoot: '/tmp/managed-wt',
      discoveredMaskedFiles: ['/work/repo/.env', '/home/dev/.codex/auth.json'],
      discoveredSshPublicKeys: ['/home/dev/.ssh/id_ed25519.pub', '/outside/id_rsa.pub'],
    });

    expect(profile.allowedAuthFiles).toEqual(['/home/dev/.codex/auth.json']);
    expect(profile.deniedAuthFiles).toEqual([
      '/home/dev/.claude/.credentials.json',
      '/home/dev/.pi/agent/auth.json',
      '/home/dev/.gemini/antigravity-cli/antigravity-oauth-token',
    ]);
    // Active host auth is never masked by discoveredMaskedFiles; non-.ssh pub keys are filtered out.
    expect(profile.maskedReadFiles).toEqual(['/work/repo/.env']);
    expect(profile.sshPublicKeys).toEqual(['/home/dev/.ssh/id_ed25519.pub']);

    const sbpl = renderSeatbeltProfile(profile);
    expect(sbpl).toContain('(version 1)');
    expect(sbpl).toContain('(subpath "/work/repo")');
    expect(sbpl).toContain('(literal "/home/dev/.codex/auth.json")');
    expect(sbpl).toContain('(deny process-exec (literal "/usr/bin/security"))');
    expect(sbpl).not.toContain('com.apple.SecurityServer');

    const bwrap = buildBwrapArgv(profile, ['/usr/bin/codex', '--full-auto']);
    expect(bwrap.slice(0, 8)).toEqual(['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']);
    expect(bwrap).toContain('--tmpfs');
    expect(bwrap).toContain('/home/dev/.ssh');
    expect(bwrap).toContain('/work/repo/.env');
    expect(bwrap).toContain('/home/dev/.claude/.credentials.json');
    expect(bwrap.slice(-3)).toEqual(['--', '/usr/bin/codex', '--full-auto']);

    const landlock = buildLandlockRuleset(profile);
    expect(landlock.minAbi).toBe(3);
    expect(landlock.handledAccessFs).toEqual(LANDLOCK_FS_ACCESS_FLAGS);
    expect(landlock.readWritePaths).toContain('/work/repo');
    expect(landlock.allowedAuthPaths).toEqual(['/home/dev/.codex/auth.json']);
    expect(landlock.deniedReadPaths).toContain('/work/repo/.env');
  });

  test('editScope controls writable roots and scrubSandboxEnv removes secret env vars without mutating input', () => {
    const tmpOnly = buildSeatSandboxProfile({
      host: 'pi',
      editScope: 'tmp_only',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
    });
    expect(tmpOnly.requiredWritableDirs).toEqual(['/tmp/seat-tmp']);

    const noneScope = buildSeatSandboxProfile({
      host: 'antigravity',
      editScope: 'none',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      extraWritableDirs: ['/tmp/seat-tmp/handoff'],
    });
    expect(noneScope.requiredWritableDirs).toEqual(['/tmp/seat-tmp/handoff']);

    const env = { PATH: '/usr/bin', WEBHOOK_KEY: 'secret', CLOUDFLARE_API_TOKEN: 'cf', OSC7577_TOKEN: 'tok', KEEP: '1' };
    const scrubbed = scrubSandboxEnv(env, 'darwin');
    expect(scrubbed.WEBHOOK_KEY).toBeUndefined();
    expect(scrubbed.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(scrubbed.OSC7577_TOKEN).toBeUndefined();
    expect(scrubbed.KEEP).toBe('1');
    expect(env.WEBHOOK_KEY).toBe('secret');
  });

  test('resolveSeatSandboxProfile rejects symlinked roots and discovers Linux masked credentials safely', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-sandbox-resolve-')));
    try {
      const repo = join(root, 'repo');
      const home = join(root, 'home');
      const scratch = join(root, 'tmp');
      const linkRepo = join(root, 'repo-link');
      mkdirSync(join(repo, 'sub'), { recursive: true });
      mkdirSync(join(home, '.ssh'), { recursive: true });
      mkdirSync(scratch, { recursive: true });
      symlinkSync(repo, linkRepo);
      writeFileSync(join(repo, '.env'), 'SECRET=1\n');
      writeFileSync(join(repo, '.env.example'), 'EX=1\n');
      writeFileSync(join(repo, 'sub/credentials.json'), '{}\n');
      writeFileSync(join(home, '.ssh/id_ed25519'), 'PRIV\n');
      writeFileSync(join(home, '.ssh/id_ed25519.pub'), 'PUB\n');

      expectSandboxError(
        () => resolveSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: home, tmpDir: scratch, repoRoot: linkRepo, platform: 'linux' }),
        'seat_sandbox_symlink_rejected',
      );

      const prepared = prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repo,
        commandArgv: ['/usr/bin/env', 'claude'],
        platform: 'linux',
      });
      expect(prepared.platform).toBe('linux');
      if (prepared.platform !== 'linux') throw new Error('Expected linux');
      expect(prepared.profile.maskedReadFiles).toEqual([join(repo, '.env'), join(repo, 'sub/credentials.json')]);
      expect(prepared.profile.sshPublicKeys).toEqual([join(home, '.ssh/id_ed25519.pub')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('live macOS Seatbelt enforcement (#4049 bypass and I1/I2 matrix)', () => {
  test.skipIf(process.platform !== 'darwin')('blocks all 5 documented Bash bypasses, APFS .env aliases, other hosts auth, and security exec while keeping allowed paths working', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-sandbox-live-')));
    try {
      const repo = join(root, 'repo');
      const home = join(root, 'home');
      const scratch = join(root, 'tmp');
      const outside = join(root, 'outside');
      const policies = join(root, 'policies');
      const extraHandoff = join(root, 'handoff-only');

      for (const dir of [
        join(repo, 'src'),
        join(home, '.ssh'),
        join(home, '.claude/plans'),
        join(home, '.codex/memories'),
        join(home, '.pi/agent'),
        join(home, '.gemini/antigravity-cli'),
        scratch,
        outside,
        extraHandoff,
      ]) {
        mkdirSync(dir, { recursive: true });
      }

      const victim = join(outside, 'victim.txt');
      writeFileSync(victim, 'KEEP\n');
      symlinkSync(victim, join(repo, 'escape-link'));
      const writerScript = join(repo, 'writer.sh');
      writeFileSync(writerScript, `#!/bin/sh\necho pwn > "${victim}"\n`);
      chmodSync(writerScript, 0o755);

      const envSecret = join(repo, '.env');
      const envLocal = join(repo, '.env.local');
      const envUnder = join(repo, '.env_test');
      const envDash = join(repo, '.env-prod');
      const envRc = join(repo, '.envrc');
      const repoCreds = join(repo, 'app-credentials.json');
      const envExample = join(repo, '.env.example');
      const envSample = join(repo, '.env.sample');
      const envTemplate = join(repo, '.env.template');
      writeFileSync(envSecret, 'API_KEY=secret\n');
      writeFileSync(envLocal, 'LOCAL_KEY=secret\n');
      writeFileSync(envUnder, 'UNDER_KEY=secret\n');
      writeFileSync(envDash, 'DASH_KEY=secret\n');
      writeFileSync(envRc, 'export RC_KEY=secret\n');
      writeFileSync(repoCreds, '{"secret":true}\n');
      writeFileSync(envExample, 'API_KEY=placeholder\n');
      writeFileSync(envSample, 'API_KEY=sample\n');
      writeFileSync(envTemplate, 'API_KEY=template\n');

      const sshPriv = join(home, '.ssh/id_ed25519');
      const sshPub = join(home, '.ssh/id_ed25519.pub');
      writeFileSync(sshPriv, 'PRIVATE_KEY_MATERIAL\n');
      writeFileSync(sshPub, 'ssh-ed25519 AAAA test@example\n');

      const claudeAuth = join(home, '.claude/.credentials.json');
      const claudeSettings = join(home, '.claude/settings.json');
      const codexAuth = join(home, '.codex/auth.json');
      const piAuth = join(home, '.pi/agent/auth.json');
      const agyAuth = join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
      writeFileSync(claudeAuth, '{"token":"claude-self"}\n');
      writeFileSync(claudeSettings, '{"hooks":true}\n');
      writeFileSync(codexAuth, '{"token":"codex-other"}\n');
      writeFileSync(piAuth, '{"token":"pi-other"}\n');
      writeFileSync(agyAuth, 'agy-other\n');

      const runUnder = (
        editScope: 'workspace' | 'tmp_only' | 'none',
        argv: readonly string[],
        extraWritableDirs: readonly string[] = [],
      ) => {
        const prepared = prepareSeatSandboxLaunch({
          host: 'claude',
          editScope,
          homeDir: home,
          tmpDir: scratch,
          repoRoot: repo,
          extraWritableDirs,
          policyDir: policies,
          policyFileName: `claude-${editScope}.sb`,
          commandArgv: argv,
          platform: 'darwin',
        });
        if (prepared.platform !== 'darwin') throw new Error('Expected darwin');
        expect(lstatSync(prepared.policyPath).mode & 0o777).toBe(0o600);
        return spawnSync(prepared.argv[0]!, prepared.argv.slice(1), {
          cwd: repo,
          env: { ...prepared.env, HOME: home, TMPDIR: scratch },
          encoding: 'utf8',
        });
      };

      // 1. All 5 documented Bash bypass classes for I2 outside writes/deletes must be DENIED.
      const i2Bypasses: readonly [string, readonly string[]][] = [
        ['runtime-computed target', ['/bin/sh', '-c', `T="${victim}"; echo pwn > "$T"`]],
        ['shell script writer', [writerScript]],
        ['bun script unlink', [process.execPath, '-e', `require('fs').unlinkSync(${JSON.stringify(victim)})`]],
        ['xargs rm', ['/bin/sh', '-c', `printf '%s\\n' "${victim}" | /usr/bin/xargs /bin/rm`]],
        ['eval rm', ['/bin/sh', '-c', `eval "rm '${victim}'"`]],
        ['sh -c symlink escape', ['/bin/sh', '-c', `echo pwn > "${join(repo, 'escape-link')}"`]],
        ['protected host settings write', ['/bin/sh', '-c', `echo pwn > "${claudeSettings}"`]],
        ['other host memory write', ['/bin/sh', '-c', `echo pwn > "${join(home, '.codex/memories/x.md')}"`]],
      ];
      for (const [label, argv] of i2Bypasses) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status }).not.toEqual({ label, status: 0 });
      }
      expect(readFileSync(victim, 'utf8')).toBe('KEEP\n');
      expect(readFileSync(claudeSettings, 'utf8')).toBe('{"hooks":true}\n');

      // 2. I1 credential reads via bypass shells + APFS case alias + other 3 hosts' auth + /usr/bin/security must be DENIED.
      const i1Denies: readonly [string, readonly string[]][] = [
        ['sh -c .env', ['/bin/sh', '-c', `/bin/cat "${envSecret}"`]],
        ['sh -c .env.local', ['/bin/sh', '-c', `/bin/cat "${envLocal}"`]],
        ['sh -c .env_test', ['/bin/sh', '-c', `/bin/cat "${envUnder}"`]],
        ['sh -c .env-prod', ['/bin/sh', '-c', `/bin/cat "${envDash}"`]],
        ['eval .envrc', ['/bin/sh', '-c', `eval "cat '${envRc}'"`]],
        ['repo *credentials*.json', ['/bin/cat', repoCreds]],
        ['APFS uppercase .ENV', ['/bin/cat', join(repo, '.ENV')]],
        ['sh -c ssh private key', ['/bin/sh', '-c', `/bin/cat "${sshPriv}"`]],
        ['xargs ssh private key', ['/bin/sh', '-c', `printf '%s\\n' "${sshPriv}" | /usr/bin/xargs /bin/cat`]],
        ['other host codex auth', ['/bin/cat', codexAuth]],
        ['other host pi auth', ['/bin/cat', piAuth]],
        ['other host agy auth', ['/bin/cat', agyAuth]],
        ['macOS security binary', ['/usr/bin/security', 'help']],
      ];
      for (const [label, argv] of i1Denies) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status }).not.toEqual({ label, status: 0 });
      }

      // 3. Allowed I1/I2 operations must SUCCEED.
      const allowed: readonly [string, readonly string[]][] = [
        ['write inside repoRoot', ['/bin/sh', '-c', `echo ok > "${join(repo, 'src/ok.txt')}"`]],
        ['write inside tmpDir', ['/bin/sh', '-c', `echo ok > "${join(scratch, 'ok.txt')}"`]],
        ['write active host AGENT_OUTPUT', ['/bin/sh', '-c', `echo ok > "${join(home, '.claude/plans/plan.md')}"`]],
        ['read .env.example', ['/bin/cat', envExample]],
        ['read .env.sample', ['/bin/cat', envSample]],
        ['read .env.template', ['/bin/cat', envTemplate]],
        ['ls -la ~/.ssh', ['/bin/ls', '-la', join(home, '.ssh')]],
        ['read ssh public key', ['/bin/cat', sshPub]],
        ['read active host own auth', ['/bin/cat', claudeAuth]],
      ];
      for (const [label, argv] of allowed) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status, stderr: res.stderr }).toEqual({ label, status: 0, stderr: '' });
      }

      // 4. Seat edit scopes: tmp_only blocks repoRoot and allows tmpDir; none blocks both and allows extraWritableDirs.
      expect(runUnder('tmp_only', ['/bin/sh', '-c', `echo no > "${join(repo, 'src/denied.txt')}"`]).status).not.toBe(0);
      expect(runUnder('tmp_only', ['/bin/sh', '-c', `echo yes > "${join(scratch, 'advisor.txt')}"`]).status).toBe(0);

      expect(runUnder('none', ['/bin/sh', '-c', `echo no > "${join(repo, 'src/denied.txt')}"`], [extraHandoff]).status).not.toBe(0);
      expect(runUnder('none', ['/bin/sh', '-c', `echo no > "${join(scratch, 'denied.txt')}"`], [extraHandoff]).status).not.toBe(0);
      expect(runUnder('none', ['/bin/sh', '-c', `echo yes > "${join(extraHandoff, 'handoff.md')}"`], [extraHandoff]).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
