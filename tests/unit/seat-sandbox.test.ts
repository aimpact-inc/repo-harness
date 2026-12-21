import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  LANDLOCK_FS_ACCESS_FLAGS,
  SEAT_SANDBOX_ENV,
  SEAT_SANDBOX_POLICY_ENV,
  SEAT_SANDBOX_SBPL_HEADER,
  SeatSandboxError,
  buildBwrapArgv,
  buildLandlockRuleset,
  buildSeatSandboxProfile,
  discoverLinuxGhConfigReadOnlyPath,
  discoverLinuxHerdrSocketPath,
  discoverLinuxHomeReadOnlyPaths,
  discoverOptionalHostWritableDirs,
  isSeatSandboxSupportedPlatform,
  prepareLinuxWritablePaths,
  prepareSeatSandboxLaunch,
  prepareSeatSandboxWrapper,
  renderSeatbeltProfile,
  repoHarnessSandboxWritableDirs,
  resolveHostConfigDirOverride,
  resolveSeatSandboxProfile,
  scrubSandboxEnv,
  type SeatSandboxErrorCode,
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
  test('denies the mailbox directory on macOS and binds the Linux socket after hiding that directory', () => {
    const macProfile = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'workspace',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      runtimeSocketPaths: ['/home/dev/.repo-harness/mailbox/m.sock'],
    });
    expect(macProfile.mailboxDirectory).toBe('/home/dev/.repo-harness/mailbox');
    const sbpl = renderSeatbeltProfile(macProfile);
    const denyStart = sbpl.indexOf('(deny file-read-data');
    const allowStart = sbpl.indexOf('(allow file-read-data');
    expect(denyStart).toBeGreaterThan(-1);
    expect(allowStart).toBeGreaterThan(denyStart);
    expect(sbpl.slice(denyStart, allowStart)).toContain('(subpath "/home/dev/.repo-harness/mailbox")');
    expect(sbpl.slice(sbpl.indexOf('(deny file-write*\n'), denyStart)).toContain('(subpath "/home/dev/.repo-harness/mailbox")');
    expect(sbpl.slice(0, denyStart)).not.toContain('/home/dev/.repo-harness/herdr/notify.env');
    expect(sbpl).not.toContain('network-outbound');
    expect(sbpl).not.toContain('/home/dev/.repo-harness/mailbox/m.sock');
    expect(macProfile.hostReadOnlyPaths).not.toContain('/home/dev/.repo-harness/mailbox');
    expect(macProfile.writableDirs).not.toContain('/home/dev/.repo-harness/mailbox');

    const linuxProfile = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'workspace',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      repoHarnessHomeDir: '/home/dev/.repo-harness/',
      runtimeSocketPaths: ['/home/dev/.repo-harness/mailbox/m.sock'],
    });
    expect(linuxProfile).toEqual(macProfile);
    const bwrap = buildBwrapArgv(linuxProfile, ['/bin/true']);
    const mailboxMounts = bwrap.flatMap((arg, index) => arg === '/home/dev/.repo-harness/mailbox' ? [bwrap[index - 1]] : []);
    expect(mailboxMounts).toEqual(['--tmpfs']);
    expect(bwrap.join(' ')).not.toContain('supervisor.key');
    expect(bwrap.join(' ')).not.toContain('mailbox.sqlite');
    expect(bwrap.slice(-5)).toEqual(['--bind', '/home/dev/.repo-harness/mailbox/m.sock', '/home/dev/.repo-harness/mailbox/m.sock', '--', '/bin/true']);
    const landlock = buildLandlockRuleset(linuxProfile);
    expect(landlock.deniedReadPaths).toContain('/home/dev/.repo-harness/mailbox');
    expect(landlock.protectedWritePaths).not.toContain('/home/dev/.repo-harness/herdr/notify.env');
    expect(landlock.readWritePaths).toContain('/home/dev/.repo-harness/mailbox/m.sock');
    expect(landlock.readOnlyPaths).not.toContain('/home/dev/.repo-harness/mailbox');
  });

  test('Linux preparation creates only the selected mailbox mount point and masks both existing notification files', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-mount-')));
    try {
      const home = join(root, 'home');
      const scratch = join(root, 'tmp');
      const rhHome = join(root, 'outside-rh-home');
      mkdirSync(home, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      const wrapper = prepareSeatSandboxWrapper({
        host: 'claude', editScope: 'tmp_only', homeDir: home, tmpDir: scratch, repoRoot: null,
        repoHarnessHomeDir: rhHome, platform: 'linux', dryRun: false,
      });
      expect(wrapper.platform).toBe('linux');
      expect(existsSync(join(rhHome, 'mailbox'))).toBe(true);
      expect(existsSync(join(home, '.repo-harness'))).toBe(false);
      const argv = wrapper.wrapArgv(['/bin/true']);
      expect(argv).toEqual(expect.arrayContaining(['--tmpfs', join(rhHome, 'mailbox')]));
      const inactiveMailbox = join(home, '.repo-harness/mailbox');
      expect(argv).not.toContain(inactiveMailbox);

      const files = [join(home, '.repo-harness/herdr/notify.env'), join(rhHome, 'herdr/notify.env')];
      for (const file of files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'fixture\n');
      }
      for (const editScope of ['none', 'workspace'] as const) {
        const profile = resolveSeatSandboxProfile({
          host: 'claude', editScope, homeDir: home, tmpDir: scratch, repoRoot: root,
          repoHarnessHomeDir: rhHome, platform: 'linux',
        });
        const args = buildBwrapArgv(profile, ['/bin/true']);
        expect(args[args.indexOf(root) - 1]).toBe(editScope === 'none' ? '--ro-bind-try' : '--bind');
        expect(args).not.toContain(inactiveMailbox);
        expect(buildLandlockRuleset(profile).deniedReadPaths).toContain(inactiveMailbox);
      }
      expect(existsSync(inactiveMailbox)).toBe(false);
      mkdirSync(inactiveMailbox);
      const profile = resolveSeatSandboxProfile({
        host: 'claude', editScope: 'tmp_only', homeDir: home, tmpDir: scratch,
        repoHarnessHomeDir: rhHome, extraWritableDirs: [rhHome], platform: 'linux',
      });
      expect(profile.maskedReadFiles).toEqual([...files].sort());
      const mounts = buildBwrapArgv(profile, ['/bin/true']);
      for (const dir of [inactiveMailbox, profile.mailboxDirectory]) {
        expect(mounts[mounts.indexOf(dir) - 1]).toBe('--tmpfs');
      }
      for (const file of files) {
        const mask = mounts.indexOf(file);
        expect(mounts.slice(mask - 2, mask + 1)).toEqual(['--ro-bind', '/dev/null', file]);
        expect(mounts.lastIndexOf(file)).toBe(mask);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects a runtime home in the other mailbox before selecting a socket', () => {
    const input = { host: 'claude', editScope: 'none', tmpDir: '/tmp', homeDir: '/home/dev' } as const;
    const mailbox = '/home/dev/.repo-harness/mailbox';
    for (const repoHarnessHomeDir of [mailbox, `${mailbox}/custom`]) {
      expectSandboxError(() => buildSeatSandboxProfile({ ...input, repoHarnessHomeDir }), 'seat_sandbox_invalid_path');
    }
    expectSandboxError(() => buildSeatSandboxProfile({
      ...input, homeDir: '/custom/mailbox/home', repoHarnessHomeDir: '/custom',
    }), 'seat_sandbox_invalid_path');
  });

  test('refuses a linked default runtime root or mailbox when a separate home is active', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mailbox-layout-')));
    try {
      const custom = join(root, 'custom');
      mkdirSync(custom);
      for (const link of ['.repo-harness', '.repo-harness/mailbox']) {
        const home = join(root, link === '.repo-harness' ? 'linked-home' : 'linked-mailbox');
        mkdirSync(dirname(join(home, link)), { recursive: true });
        symlinkSync(custom, join(home, link));
        expectSandboxError(() => resolveSeatSandboxProfile({
          host: 'claude', editScope: 'none', homeDir: home, tmpDir: root,
          repoHarnessHomeDir: custom, platform: 'darwin',
        }), 'seat_sandbox_symlink_rejected');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('protects both runtime homes under a writable root and binds only the selected mailbox socket', () => {
    const standard = '/work/repo/home/.repo-harness';
    const active = '/work/repo/rh-home';
    const inactiveSocket = `${standard}/mailbox/m.sock`;
    const selectedSocket = `${active}/mailbox/m.sock`;
    const profile = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'workspace',
      homeDir: '/work/repo/home',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      repoHarnessHomeDir: active,
      runtimeSocketPaths: [inactiveSocket, selectedSocket],
    });
    expect(profile.runtimeSocketPaths).toEqual([selectedSocket]);
    const sbpl = renderSeatbeltProfile(profile);
    expect(sbpl.split('\n').filter(line => line.includes('network-'))).toEqual([
      `(deny network-outbound (subpath "${standard}/mailbox"))`,
    ]);
    const denyRead = sbpl.slice(sbpl.indexOf('(deny file-read-data'), sbpl.indexOf('(allow file-read-data'));
    const denyWrite = sbpl.slice(sbpl.lastIndexOf('(deny file-write*\n'), sbpl.indexOf('(deny network-outbound'));
    const bwrap = buildBwrapArgv(profile, ['/bin/true']);
    const repoBind = bwrap.findIndex((arg, index) => arg === '--bind' && bwrap[index + 1] === '/work/repo');
    const socketBind = bwrap.findIndex((arg, index) => arg === '--bind' && bwrap[index + 1] === selectedSocket);
    expect(repoBind).toBeGreaterThan(0);
    expect(bwrap).not.toContain(inactiveSocket);
    const landlock = buildLandlockRuleset(profile);
    expect(landlock.readWritePaths).toContain(selectedSocket);
    expect(landlock.readWritePaths).not.toContain(inactiveSocket);
    for (const root of [standard, active]) {
      const mailbox = `${root}/mailbox`;
      const notify = `${root}/herdr/notify.env`;
      expect(denyRead).toContain(`(subpath "${mailbox}")`);
      expect(denyWrite).toContain(`(subpath "${mailbox}")`);
      expect(denyRead).toContain(`(literal "${notify}")`);
      expect(denyWrite).toContain(`(literal "${notify}")`);
      const mailboxTmpfs = bwrap.findIndex((arg, index) => arg === '--tmpfs' && bwrap[index + 1] === mailbox);
      expect(mailboxTmpfs).toBeGreaterThan(repoBind);
      expect(socketBind).toBeGreaterThan(mailboxTmpfs);
      const mask = bwrap.indexOf(notify);
      expect(bwrap.slice(mask - 2, mask + 1)).toEqual(['--ro-bind-try', '/dev/null', notify]);
      expect(landlock.deniedReadPaths).toEqual(expect.arrayContaining([mailbox, notify]));
      expect(landlock.protectedWritePaths).toEqual(expect.arrayContaining([mailbox, notify]));
    }
  });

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

  test('derives Seatbelt, Linux bwrap (--tmpfs HOME + strict --bind), and Landlock projections from one profile source', () => {
    const profile = buildSeatSandboxProfile({
      host: 'codex',
      editScope: 'workspace',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
      managedWorktreeRoot: '/tmp/managed-wt',
      extraReadOnlyPaths: ['/home/dev/.bun', '/home/dev/.local/bin'],
      discoveredMaskedFiles: ['/work/repo/.env', '/home/dev/.codex/auth.json'],
      discoveredSshPublicKeys: ['/home/dev/.ssh/id_ed25519.pub', '/outside/id_rsa.pub'],
    });

    expect(profile.allowedAuthFiles).toEqual(['/home/dev/.codex/auth.json']);
    expect(profile.deniedAuthFiles).toEqual([
      '/home/dev/.claude/.credentials.json',
      '/home/dev/.pi/agent/auth.json',
      '/home/dev/.gemini/antigravity-cli/antigravity-oauth-token',
    ]);
    expect(profile.deniedNotifyEnvFiles).toEqual(['/home/dev/.repo-harness/herdr/notify.env']);
    expect(profile.hostReadOnlyPaths).toEqual(expect.arrayContaining([
      '/home/dev/.repo-harness/config.json',
      '/home/dev/.repo-harness/registered-repos.json',
      '/home/dev/.repo-harness/bots',
    ]));
    expect(profile.hostReadOnlyPaths).not.toContain('/home/dev/.repo-harness/herdr/notify.env');
    expect(profile.protectedWriteFiles).toEqual(expect.arrayContaining([
      '/home/dev/.repo-harness/config.json',
      '/home/dev/.repo-harness/registered-repos.json',
    ]));
    expect(profile.protectedWriteDirs).toContain('/home/dev/.repo-harness/bots');
    expect(profile.deniedKeychainDirs).toEqual([]);
    expect(profile.deniedKeychainFiles).toEqual(['/Library/Keychains/System.keychain']);
    expect(profile.allowMacOsKeychainRead).toBe(true);
    expect(profile.extraReadOnlyPaths).toEqual(['/home/dev/.bun', '/home/dev/.local/bin']);
    expect(profile.maskedReadFiles).toEqual(['/work/repo/.env']);
    expect(profile.sshPublicKeys).toEqual(['/home/dev/.ssh/id_ed25519.pub']);

    const sbpl = renderSeatbeltProfile(profile);
    expect(sbpl.startsWith(`${SEAT_SANDBOX_SBPL_HEADER}\n(version 1)\n`)).toBe(true);
    expect(sbpl).toContain('(subpath "/work/repo")');
    expect(sbpl).toContain('(literal "/home/dev/.codex/auth.json")');
    expect(sbpl).toContain('(literal "/home/dev/.repo-harness/herdr/notify.env")');
    expect(sbpl).toContain('(literal "/Library/Keychains/System.keychain")');
    expect(sbpl).not.toContain('(deny process-exec (literal "/usr/bin/security"))');
    expect(sbpl).not.toContain('com.apple.SecurityServer');

    const bwrap = buildBwrapArgv(profile, ['/usr/bin/codex', '--full-auto']);
    expect(bwrap.slice(0, 11)).toEqual([
      'bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--die-with-parent', '--tmpfs', '/home/dev',
    ]);
    expect(bwrap).not.toContain('--bind-try');
    expect(bwrap).toContain('--bind');
    expect(bwrap).toContain('/home/dev/.bun');
    expect(bwrap).toContain('/home/dev/.local/bin');
    expect(bwrap).toContain('/home/dev/.codex');
    expect(bwrap).toContain('/home/dev/.repo-harness/config.json');
    expect(bwrap).toContain('/home/dev/.repo-harness/registered-repos.json');
    expect(bwrap.indexOf('/home/dev/.repo-harness/config.json')).toBeGreaterThan(bwrap.indexOf('--tmpfs'));
    expect(bwrap[bwrap.indexOf('/home/dev/.repo-harness/config.json') - 1]).toBe('--ro-bind-try');
    expect(bwrap[bwrap.indexOf('/home/dev/.repo-harness/registered-repos.json') - 1]).toBe('--ro-bind-try');
    expect(bwrap).toContain('/work/repo/.env');
    expect(bwrap.slice(-3)).toEqual(['--', '/usr/bin/codex', '--full-auto']);

    const landlock = buildLandlockRuleset(profile);
    expect(landlock.minAbi).toBe(3);
    expect(landlock.handledAccessFs).toEqual(LANDLOCK_FS_ACCESS_FLAGS);
    expect(landlock.readOnlyPaths).not.toContain('/');
    expect(landlock.readOnlyPaths).toContain('/home/dev/.codex/auth.json');
    expect(landlock.readOnlyPaths).toContain('/home/dev/.bun');
    expect(landlock.readOnlyPaths).toContain('/home/dev/.repo-harness/config.json');
    expect(landlock.readOnlyPaths).toContain('/home/dev/.repo-harness/registered-repos.json');
    expect(landlock.readOnlyPaths).toContain('/home/dev/.repo-harness/bots');
    expect(landlock.protectedWritePaths).toContain('/home/dev/.repo-harness/config.json');
    expect(landlock.protectedWritePaths).toContain('/home/dev/.repo-harness/registered-repos.json');
    expect(landlock.readWritePaths).toContain('/work/repo');
    expect(landlock.deniedReadPaths).toContain('/home/dev');
    expect(landlock.deniedReadPaths).toContain('/home/dev/.repo-harness/herdr/notify.env');
    expect(landlock.deniedReadPaths).toContain('/work/repo/.env');

    // Custom repoHarnessHomeDir preserves both ~/.repo-harness/config.json and custom registry authority read-only while keeping notify.env denied.
    const customRhProfile = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'tmp_only',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoHarnessHomeDir: '/home/dev/.custom-rh',
    });
    expect(customRhProfile.hostReadOnlyPaths).toEqual(expect.arrayContaining([
      '/home/dev/.repo-harness/config.json',
      '/home/dev/.custom-rh/config.json',
      '/home/dev/.custom-rh/registered-repos.json',
      '/home/dev/.custom-rh/bots',
    ]));
    expect(customRhProfile.deniedNotifyEnvFiles).toEqual([
      '/home/dev/.custom-rh/herdr/notify.env',
      '/home/dev/.repo-harness/herdr/notify.env',
    ]);

    // Host runtime state directories include live-verified macOS/Linux runtime dirs while keeping fleet/hooks/auth/config read-only and write-protected.
    const claudeProfile = buildSeatSandboxProfile({ host: 'claude', editScope: 'tmp_only', homeDir: '/home/dev', tmpDir: '/tmp/seat-tmp' });
    expect(claudeProfile.hostWritableDirs).toContain('/home/dev/.claude/sessions');
    expect(claudeProfile.hostWritableDirs).toContain('/home/dev/.claude/plugins/cache');
    expect(claudeProfile.hostWritableDirs).toContain('/home/dev/.claude/plugins/store');
    expect(claudeProfile.hostReadOnlyPaths).toEqual(expect.arrayContaining([
      '/home/dev/.claude/agents',
      '/home/dev/.claude/CLAUDE.md',
      '/home/dev/.claude/rules',
      '/home/dev/.claude/plugins/installed_plugins.json',
    ]));
    expect(claudeProfile.protectedWriteDirs).toEqual(expect.arrayContaining(['/home/dev/.claude/agents', '/home/dev/.claude/rules']));
    expect(claudeProfile.protectedWriteFiles).toEqual(expect.arrayContaining(['/home/dev/.claude/CLAUDE.md', '/home/dev/.claude/plugins/installed_plugins.json']));
    expect(profile.hostReadOnlyPaths).toEqual(expect.arrayContaining(['/home/dev/.codex/agents', '/home/dev/.codex/hooks.json', '/home/dev/.codex/AGENTS.md']));
    expect(profile.protectedWriteDirs).toContain('/home/dev/.codex/agents');
    expect(profile.protectedWriteFiles).toEqual(expect.arrayContaining(['/home/dev/.codex/hooks.json', '/home/dev/.codex/AGENTS.md']));
    const piProfile = buildSeatSandboxProfile({ host: 'pi', editScope: 'tmp_only', homeDir: '/home/dev', tmpDir: '/tmp/seat-tmp' });
    expect(piProfile.hostWritableDirs).toContain('/home/dev/.pi/agent');
    expect(piProfile.hostReadOnlyPaths).toEqual(expect.arrayContaining(['/home/dev/.pi/packages', '/home/dev/.pi/agent/extensions']));
    expect(piProfile.protectedWriteDirs).toEqual(expect.arrayContaining(['/home/dev/.pi/packages', '/home/dev/.pi/agent/extensions']));
    expect(piProfile.protectedWriteFiles).toContain('/home/dev/.pi/agent/settings.json');
    const agyProfile = buildSeatSandboxProfile({ host: 'antigravity', editScope: 'tmp_only', homeDir: '/home/dev', tmpDir: '/tmp/seat-tmp' });
    expect(agyProfile.hostWritableDirs).toContain('/home/dev/.gemini/antigravity-cli');
    expect(agyProfile.protectedWriteFiles).toContain('/home/dev/.gemini/antigravity-cli/antigravity-oauth-token');
    expect(agyProfile.protectedWriteDirs).toContain('/home/dev/.gemini/config');
  });

  test('binds an authorized native Pi extensions directory read-only at both paths after the writable roots (#4403)', () => {
    const agent = '/home/dev/.repo-harness/pi-seats/rh-pi-seat-1-abcdef/agent';
    const source = '/work/repo/pi-extensions';
    const input = {
      host: 'pi', editScope: 'workspace', homeDir: '/home/dev', tmpDir: '/tmp/seat-tmp', repoRoot: '/work/repo',
      hostConfigDir: agent, extraReadOnlyPaths: [source], discoveredMaskedFiles: [`${source}/demo/.env`, `${source}-other/.env`],
    } as const;
    const piCredentials = { bearerDirectory: `${agent.slice(0, -'agent'.length)}bearer`, nativeAuthFiles: ['/home/dev/.pi/agent/auth.json'] };
    const profile = buildSeatSandboxProfile({ ...input, piCredentials: { ...piCredentials, nativeExtensionsDirectory: source } });
    const argv = buildBwrapArgv(profile, ['/usr/bin/pi']);
    const mounts = argv.flatMap((arg, index) => /^--(?:ro-)?bind/u.test(arg) ? [argv.slice(index, index + 3).join(' ')] : []);
    const lastWritableRoot = Math.max(mounts.indexOf('--bind /work/repo /work/repo'), mounts.indexOf(`--bind ${agent} ${agent}`));
    expect(lastWritableRoot).toBeGreaterThan(-1);
    for (const path of [source, `${agent}/extensions`]) {
      const toPath = mounts.filter(mount => mount.endsWith(` ${path}`));
      expect(toPath.at(-1)).toBe(`--ro-bind ${source} ${path}`);
      expect(mounts.lastIndexOf(toPath.at(-1)!)).toBeGreaterThan(lastWritableRoot);
      expect(mounts.indexOf(`--ro-bind /dev/null ${path}/demo/.env`)).toBeGreaterThan(mounts.lastIndexOf(toPath.at(-1)!));
    }
    expect(profile.maskedReadFiles).not.toContain(`${agent}/extensions-other/.env`);
    expect(buildLandlockRuleset(profile).protectedWritePaths).toEqual(expect.arrayContaining([source, `${agent}/extensions`]));

    for (const invalid of [
      { ...input, extraReadOnlyPaths: [], piCredentials: { ...piCredentials, nativeExtensionsDirectory: source } },
      { ...input, extraReadOnlyPaths: ['/home/dev/.pi'], piCredentials: { ...piCredentials, nativeExtensionsDirectory: '/home/dev/.pi' } },
      { ...input, host: 'codex' as const, piCredentials: { ...piCredentials, nativeExtensionsDirectory: source } },
    ]) expectSandboxError(() => buildSeatSandboxProfile(invalid), 'seat_sandbox_invalid_path');
  });

  test('Claude Seatbelt profile allows ~/.claude.json and atomic .tmp.* siblings without widening $HOME writes (#4238)', () => {
    const home = '/home/dev.user+1';
    const claudeWorkspace = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'workspace',
      homeDir: home,
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/work/repo',
    });
    const sbpl = renderSeatbeltProfile(claudeWorkspace);
    const allowWriteBlock = sbpl.slice(sbpl.indexOf('(allow file-write*\n'), sbpl.indexOf('(deny file-write*\n'));
    const literalPaths = [...allowWriteBlock.matchAll(/\(literal "((?:\\.|[^"\\])*)"\)/gu)].map(match => JSON.parse(`"${match[1]!}"`) as string);
    const subpathRoots = [...allowWriteBlock.matchAll(/\(subpath "((?:\\.|[^"\\])*)"\)/gu)].map(match => JSON.parse(`"${match[1]!}"`) as string);
    const regexPatterns = [...allowWriteBlock.matchAll(/\(regex #"((?:\\"|[^"])*)"\)/gu)].map(
      match => new RegExp(match[1]!.replace(/\\"/gu, '"'), 'u'),
    );
    const isWriteAllowed = (candidate: string): boolean => (
      literalPaths.includes(candidate)
      || subpathRoots.some(root => candidate === root || candidate.startsWith(`${root}/`))
      || regexPatterns.some(pattern => pattern.test(candidate))
    );

    expect(literalPaths).toContain(`${home}/.claude.json`);
    for (const allowedPath of [
      `${home}/.claude.json`,
      `${home}/.claude.json.tmp`,
      `${home}/.claude.json.tmp.probe`,
      `${home}/.claude.json.tmp.12345.1700000000000`,
    ]) {
      expect(isWriteAllowed(allowedPath), allowedPath).toBe(true);
    }
    for (const deniedPath of [
      `${home}/.ssh`,
      `${home}/.ssh/id_ed25519`,
      `${home}/.bashrc`,
      `${home}/.claude-other`,
      `${home}/.claude.json/subpath`,
      `${home}/.claude.json.tmp/subpath`,
      `${home}/.claude.json.tmp.123/subpath`,
      `${home}/.claude.json.other`,
      `${home}/.claude.jsonx`,
      '/home/devXuser+1/.claude.json.tmp.probe',
      `${home}/sub/.claude.json`,
    ]) {
      expect(isWriteAllowed(deniedPath), deniedPath).toBe(false);
    }

    const codexProfile = buildSeatSandboxProfile({ host: 'codex', editScope: 'workspace', homeDir: home, tmpDir: '/tmp/seat-tmp', repoRoot: '/work/repo' });
    expect(renderSeatbeltProfile(codexProfile)).not.toContain('.claude.json');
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

    // Read-only seats isolate host /tmp via --tmpfs /tmp on Linux (never binding host /tmp) while Seatbelt denies repoRoot and extraProtectedWriteDirs.
    const roUnderTmp = buildSeatSandboxProfile({
      host: 'codex',
      editScope: 'tmp_only',
      homeDir: '/home/dev',
      tmpDir: '/tmp',
      repoRoot: '/tmp/repo-wt-1',
      extraReadOnlyPaths: ['/tmp/repo/.git'],
      extraProtectedWriteDirs: ['/tmp/repo/.git'],
    });
    expect(roUnderTmp.sharedHostTmp).toBe(false);
    expect(roUnderTmp.protectedWriteDirs).toContain('/tmp/repo-wt-1');
    expect(roUnderTmp.protectedWriteDirs).toContain('/tmp/repo/.git');
    const roSbpl = renderSeatbeltProfile(roUnderTmp);
    expect(roSbpl.indexOf('(deny file-write*\n')).toBeGreaterThan(roSbpl.indexOf('(allow file-write*\n'));
    expect(roSbpl.slice(roSbpl.indexOf('(deny file-write*\n'))).toContain('(subpath "/tmp/repo-wt-1")');
    expect(roSbpl.slice(roSbpl.indexOf('(deny file-write*\n'))).toContain('(subpath "/tmp/repo/.git")');
    const roBwrap = buildBwrapArgv(roUnderTmp, ['/usr/bin/codex']);
    const roTmpfsTmpIdx = roBwrap.indexOf('/tmp');
    expect(roTmpfsTmpIdx).toBeGreaterThan(0);
    expect(roBwrap[roTmpfsTmpIdx - 1]).toBe('--tmpfs');
    expect(roBwrap.some((arg, i) => arg === '--bind' && roBwrap[i + 1] === '/tmp')).toBe(false);
    expect(roBwrap.indexOf('/tmp/repo-wt-1')).toBeGreaterThan(roTmpfsTmpIdx);
    expect(roBwrap[roBwrap.indexOf('/tmp/repo-wt-1') - 1]).toBe('--ro-bind-try');

    // When a read-only checkout sits under a bound writable ancestor (e.g. dedicated tmpDir), bwrap re-binds repoRoot read-only after --bind and re-allows <repoRoot>/.git.
    const orchUnderTmp = buildSeatSandboxProfile({
      host: 'claude',
      editScope: 'tmp_only',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/tmp/seat-tmp/repo-main',
      extraWritableDirs: ['/tmp/seat-tmp/repo-main/.git'],
    });
    const orchSbpl = renderSeatbeltProfile(orchUnderTmp);
    const orchDenyIdx = orchSbpl.indexOf('(deny file-write*\n');
    const orchReallowIdx = orchSbpl.indexOf('(allow file-write*\n', orchDenyIdx);
    expect(orchReallowIdx).toBeGreaterThan(orchDenyIdx);
    expect(orchSbpl.slice(orchReallowIdx, orchSbpl.indexOf('(deny file-read-data'))).toContain('(subpath "/tmp/seat-tmp/repo-main/.git")');
    const orchBwrap = buildBwrapArgv(orchUnderTmp, ['/usr/bin/claude']);
    const orchBindTmpIdx = orchBwrap.indexOf('/tmp/seat-tmp');
    const orchRoRepoIdx = orchBwrap.lastIndexOf('/tmp/seat-tmp/repo-main');
    const orchRwGitIdx = orchBwrap.lastIndexOf('/tmp/seat-tmp/repo-main/.git');
    expect(orchRoRepoIdx).toBeGreaterThan(orchBindTmpIdx);
    expect(orchBwrap[orchRoRepoIdx - 2]).toBe('--ro-bind-try');
    expect(orchRwGitIdx).toBeGreaterThan(orchRoRepoIdx);
    expect(orchBwrap[orchRwGitIdx - 2]).toBe('--bind');

    // Linux read-only checkouts under $HOME are mounted read-only after --tmpfs $HOME and included in Landlock readOnlyPaths.
    const homeRo = buildSeatSandboxProfile({
      host: 'codex',
      editScope: 'tmp_only',
      homeDir: '/home/dev',
      tmpDir: '/tmp/seat-tmp',
      repoRoot: '/home/dev/projects/repo',
      extraReadOnlyPaths: ['/home/dev/projects/repo/.git'],
      extraProtectedWriteDirs: ['/home/dev/projects/repo/.git'],
      discoveredMaskedFiles: ['/home/dev/projects/repo/.env'],
    });
    const homeRoBwrap = buildBwrapArgv(homeRo, ['/usr/bin/codex']);
    const tmpfsHomeIdx = homeRoBwrap.indexOf('--tmpfs');
    const roHomeRepoIdx = homeRoBwrap.indexOf('/home/dev/projects/repo');
    const roHomeGitIdx = homeRoBwrap.indexOf('/home/dev/projects/repo/.git');
    const maskEnvIdx = homeRoBwrap.indexOf('/home/dev/projects/repo/.env');
    expect(roHomeRepoIdx).toBeGreaterThan(tmpfsHomeIdx);
    expect(homeRoBwrap[roHomeRepoIdx - 1]).toBe('--ro-bind-try');
    expect(roHomeGitIdx).toBeGreaterThan(tmpfsHomeIdx);
    expect(homeRoBwrap[roHomeGitIdx - 1]).toBe('--ro-bind-try');
    expect(maskEnvIdx).toBeGreaterThan(roHomeRepoIdx);
    expect(homeRoBwrap[maskEnvIdx - 2]).toBe('--ro-bind');
    expect(homeRoBwrap[maskEnvIdx - 1]).toBe('/dev/null');
    const homeRoLandlock = buildLandlockRuleset(homeRo);
    expect(homeRoLandlock.readOnlyPaths).toContain('/home/dev/projects/repo');
    expect(homeRoLandlock.readOnlyPaths).toContain('/home/dev/projects/repo/.git');
    expect(homeRoLandlock.protectedWritePaths).toContain('/home/dev/projects/repo');
    expect(homeRoLandlock.protectedWritePaths).toContain('/home/dev/projects/repo/.git');

    const env = { PATH: '/usr/bin', WEBHOOK_KEY: 'secret', CLOUDFLARE_API_TOKEN: 'cf', OSC7577_TOKEN: 'tok', KEEP: '1' };
    const scrubbed = scrubSandboxEnv(env, 'darwin');
    expect(scrubbed.WEBHOOK_KEY).toBeUndefined();
    expect(scrubbed.CLOUDFLARE_API_TOKEN).toBeUndefined();
    expect(scrubbed.OSC7577_TOKEN).toBeUndefined();
    expect(scrubbed.KEEP).toBe('1');
    expect(env.WEBHOOK_KEY).toBe('secret');
  });

  test('Linux prepare scans arbitrarily deep credentials, fails closed on incomplete scans/escaping symlinks, and initializes absent host state paths before strict --bind', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-sandbox-linux-')));
    try {
      const repo = join(root, 'repo');
      const home = join(root, 'home');
      const scratch = join(root, 'tmp');
      const outside = join(root, 'outside');
      const linkRepo = join(root, 'repo-link');
      mkdirSync(join(repo, 'a/b/c/d'), { recursive: true });
      mkdirSync(join(home, '.ssh'), { recursive: true });
      mkdirSync(scratch, { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(repo, linkRepo);

      writeFileSync(join(home, '.env'), 'HOME_SECRET=1\n');
      writeFileSync(join(repo, '.env'), 'ROOT_SECRET=1\n');
      writeFileSync(join(repo, 'a/b/c/d/.env'), 'DEEP_SECRET=1\n');
      writeFileSync(join(repo, '.env.example'), 'EX=1\n');
      writeFileSync(join(home, '.ssh/id_ed25519'), 'PRIV\n');
      writeFileSync(join(home, '.ssh/id_ed25519.pub'), 'PUB\n');

      // Symlinked repo root is rejected fail-closed.
      expectSandboxError(
        () => resolveSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: home, tmpDir: scratch, repoRoot: linkRepo, platform: 'linux' }),
        'seat_sandbox_symlink_rejected',
      );

      // Truncated scan fails closed rather than returning an incomplete mask.
      expectSandboxError(
        () => prepareSeatSandboxLaunch({
          host: 'claude',
          editScope: 'workspace',
          homeDir: home,
          tmpDir: scratch,
          repoRoot: repo,
          commandArgv: ['/usr/bin/env', 'claude'],
          platform: 'linux',
          maxScanEntries: 2,
        }),
        'seat_sandbox_linux_scan_incomplete',
      );

      // Full scan discovers deep repo/a/b/c/d/.env; ~/.env is hidden by --tmpfs homeDir; absent host state paths are created before strict --bind.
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
      expect(prepared.profile.maskedReadFiles).toEqual([join(repo, '.env'), join(repo, 'a/b/c/d/.env')]);
      expect(prepared.profile.sshPublicKeys).toEqual([join(home, '.ssh/id_ed25519.pub')]);

      // Shared OS /tmp hides foreign worktrees via --tmpfs overlays while scanning matching-repo worktrees and skipping .git.
      const fakeGitDir = join(root, '.git');
      mkdirSync(fakeGitDir, { recursive: true });
      writeFileSync(join(fakeGitDir, '.env'), 'IGNORED_IN_GIT\n');
      const systemTmp = realpathSync('/tmp');
      const matchingTmpWt = join(systemTmp, `repo-wt-sandbox-test-${process.pid}-${Date.now()}`);
      const foreignTmpWt = join(systemTmp, `other-repo-wt-sandbox-test-${process.pid}-${Date.now()}`);
      mkdirSync(matchingTmpWt, { recursive: true });
      mkdirSync(foreignTmpWt, { recursive: true });
      writeFileSync(join(matchingTmpWt, '.env'), 'MATCHING_WT_SECRET=1\n');
      writeFileSync(join(foreignTmpWt, '.env'), 'FOREIGN_WT_SECRET=1\n');
      try {
        const withSharedTmp = resolveSeatSandboxProfile({
          host: 'claude',
          editScope: 'workspace',
          homeDir: home,
          tmpDir: scratch,
          repoRoot: repo,
          managedWorktreeRoot: systemTmp,
          extraWritableDirs: [fakeGitDir],
          platform: 'linux',
        });
        expect(withSharedTmp.sharedHostTmp).toBe(true);
        expect(withSharedTmp.maskedReadFiles).toEqual([
          join(repo, '.env'),
          join(repo, 'a/b/c/d/.env'),
          join(matchingTmpWt, '.env'),
        ].sort());
        expect(withSharedTmp.hiddenOverlayDirs).toContain(foreignTmpWt);
        const sharedBwrap = buildBwrapArgv(withSharedTmp, ['/usr/bin/env', 'claude']);
        const bindSysTmpIdx = sharedBwrap.findIndex((arg, i) => arg === '--bind' && sharedBwrap[i + 1] === systemTmp);
        const hideForeignIdx = sharedBwrap.findIndex((arg, i) => arg === '--tmpfs' && sharedBwrap[i + 1] === foreignTmpWt);
        expect(bindSysTmpIdx).toBeGreaterThan(-1);
        expect(hideForeignIdx).toBeGreaterThan(bindSysTmpIdx);
        expect(buildLandlockRuleset(withSharedTmp).deniedReadPaths).toContain(foreignTmpWt);

        // A read-only grant keeps its foreign /tmp directory visible, so the whole directory is scanned.
        mkdirSync(join(foreignTmpWt, 'pkg'));
        const withTmpGrant = resolveSeatSandboxProfile({
          host: 'claude',
          editScope: 'workspace',
          homeDir: home,
          tmpDir: scratch,
          repoRoot: repo,
          managedWorktreeRoot: systemTmp,
          extraReadOnlyPaths: [join(foreignTmpWt, 'pkg')],
          platform: 'linux',
        });
        expect(withTmpGrant.hiddenOverlayDirs).not.toContain(foreignTmpWt);
        expect(withTmpGrant.maskedReadFiles).toContain(join(foreignTmpWt, '.env'));

        // Without shared /tmp, host /tmp is isolated by --tmpfs and never bound.
        expect(prepared.profile.sharedHostTmp).toBe(false);
        expect(prepared.argv.some((arg, i) => arg === '--tmpfs' && prepared.argv[i + 1] === systemTmp)).toBe(true);
        expect(prepared.argv.some((arg, i) => arg === '--bind' && prepared.argv[i + 1] === systemTmp)).toBe(false);
      } finally {
        rmSync(matchingTmpWt, { recursive: true, force: true });
        rmSync(foreignTmpWt, { recursive: true, force: true });
      }

      // Linux tmp_only seats still scan read-only checkouts under $HOME so .env files stay masked while the checkout is mounted read-only.
      const homeRoRepo = join(home, 'projects/ro-repo');
      mkdirSync(homeRoRepo, { recursive: true });
      writeFileSync(join(homeRoRepo, '.env'), 'RO_SECRET=1\n');
      const homeRoPrepared = prepareSeatSandboxLaunch({
        host: 'codex',
        editScope: 'tmp_only',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: homeRoRepo,
        commandArgv: ['/usr/bin/env', 'codex'],
        platform: 'linux',
        dryRun: true,
      });
      if (homeRoPrepared.platform !== 'linux') throw new Error('Expected linux');
      expect(homeRoPrepared.profile.maskedReadFiles).toEqual([join(homeRoRepo, '.env')]);
      expect(homeRoPrepared.landlock.readOnlyPaths).toContain(homeRoRepo);
      expect(homeRoPrepared.argv).toContain(homeRoRepo);
      expect(homeRoPrepared.argv).toContain(join(homeRoRepo, '.env'));

      expect(prepared.argv).toContain('--tmpfs');
      expect(prepared.argv).toContain(home);
      expect(prepared.argv).not.toContain('--bind-try');
      expect(existsSync(join(home, '.claude/plans'))).toBe(true);
      expect(readFileSync(join(home, '.claude.json'), 'utf8')).toBe('{}\n');
      expect(lstatSync(join(home, '.claude.json')).mode & 0o777).toBe(0o600);

      // Fresh codex home initializes ~/.codex and ~/.codex/sessions, and rejects a symlinked state path.
      const codexPrepared = prepareSeatSandboxLaunch({
        host: 'codex',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repo,
        commandArgv: ['/usr/bin/env', 'codex'],
        platform: 'linux',
      });
      expect(codexPrepared.platform).toBe('linux');
      expect(existsSync(join(home, '.codex/sessions'))).toBe(true);

      const badHome = join(root, 'bad-home');
      mkdirSync(join(badHome, '.codex'), { recursive: true });
      symlinkSync(outside, join(badHome, '.codex/sessions'));
      expectSandboxError(
        () => prepareSeatSandboxLaunch({
          host: 'codex',
          editScope: 'workspace',
          homeDir: badHome,
          tmpDir: scratch,
          repoRoot: repo,
          commandArgv: ['/usr/bin/env', 'codex'],
          platform: 'linux',
        }),
        'seat_sandbox_symlink_rejected',
      );

      // Every read-only mount gets the same scan: directory and single-file grants, and the host's own config
      // directories, also through a symlink. An escaping directory symlink there does not stop the seat.
      const roHome = join(root, 'ro-home');
      const roPkg = join(roHome, 'pkg');
      for (const dir of [join(roPkg, 'a/b'), join(roHome, '.claude'), join(roHome, 'dotfiles/demo')]) mkdirSync(dir, { recursive: true });
      for (const file of ['pkg/a/b/.env', 'pkg/.env.example', 'pkg/dev-values', 'token.json', 'AGENTS.md', 'dotfiles/demo/.env']) {
        writeFileSync(join(roHome, file), 'SYNTHETIC=1\n');
      }
      symlinkSync(join(roPkg, 'dev-values'), join(roPkg, '.env.local'));
      symlinkSync(outside, join(roPkg, 'linked-dir'));
      symlinkSync(join(roHome, 'dotfiles'), join(roHome, '.claude/skills'));
      const roInput = {
        host: 'claude', editScope: 'tmp_only', homeDir: roHome, tmpDir: scratch, platform: 'linux',
        extraReadOnlyPaths: [roPkg, join(roPkg, 'a'), join(roHome, 'token.json'), join(roHome, 'AGENTS.md')],
      } as const;
      expect(resolveSeatSandboxProfile(roInput).maskedReadFiles).toEqual([
        join(roHome, '.claude/skills/demo/.env'),
        join(roPkg, 'a/b/.env'),
        join(roPkg, 'dev-values'),
        join(roHome, 'token.json'),
      ].sort());
      expectSandboxError(() => resolveSeatSandboxProfile({ ...roInput, maxScanEntries: 2 }), 'seat_sandbox_linux_scan_incomplete');

      // Escaping directory symlink inside repo fails closed.
      symlinkSync(outside, join(repo, 'escape-dir'));
      expectSandboxError(
        () => resolveSeatSandboxProfile({ host: 'claude', editScope: 'workspace', homeDir: home, tmpDir: scratch, repoRoot: repo, platform: 'linux' }),
        'seat_sandbox_linux_scan_incomplete',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid === undefined)('macOS Claude none scope grants only its launcher-owned temp root', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-claude-temp-')));
    try {
      const home = join(root, 'home');
      const repo = join(root, 'Repo ._é😀');
      const tmp = join(root, 'tmp');
      const policyDir = join(tmp, 'policies');
      for (const dir of [home, repo, tmp]) mkdirSync(dir);
      const input = {
        host: 'claude', editScope: 'none', platform: 'darwin', homeDir: home, tmpDir: tmp, repoRoot: repo, policyDir,
        env: { CLAUDE_CODE_TMPDIR: tmp },
      } as const;
      const preview = prepareSeatSandboxWrapper({ ...input, dryRun: true });
      const seatTemp = preview.profile.claudeTempDir!;
      expect(dirname(seatTemp)).toBe(policyDir);
      expect(existsSync(policyDir)).toBe(false);
      const launch = prepareSeatSandboxWrapper(input);
      if (launch.platform !== 'darwin' || preview.platform !== 'darwin') throw new Error('Expected darwin');
      expect(launch.policyText).toBe(preview.policyText);
      expect(launch.sandboxEnv).toEqual(preview.sandboxEnv);
      expect(launch.sandboxEnv).toContain(`CLAUDE_CODE_TMPDIR=${seatTemp}`);
      expect(launch.env.CLAUDE_CODE_TMPDIR).toBe(seatTemp);
      const stat = lstatSync(seatTemp);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
      expect(stat.uid).toBe(process.getuid!());

      const baseline = buildSeatSandboxProfile({ host: 'claude', editScope: 'none', homeDir: home, tmpDir: tmp, repoRoot: repo });
      expect(launch.profile.writableDirs).toEqual([...baseline.writableDirs, seatTemp]);
      const projectGrant = `\n  (subpath ${JSON.stringify(seatTemp)})`;
      expect(launch.policyText).toContain(projectGrant);
      expect(launch.policyText.replace(projectGrant, '')).toBe(renderSeatbeltProfile(baseline));
      expect(launch.profile.deniedAuthFiles).toEqual(baseline.deniedAuthFiles);
      expect(launch.profile.protectedWriteFiles).toEqual(baseline.protectedWriteFiles);
      expectSandboxError(() => prepareSeatSandboxWrapper({ ...input, policyDir: join(repo, 'policies'), dryRun: true }), 'seat_sandbox_invalid_path');
      chmodSync(seatTemp, 0o755);
      expectSandboxError(() => prepareSeatSandboxWrapper(input), 'seat_sandbox_invalid_path');
      rmSync(seatTemp, { recursive: true });
      symlinkSync(home, seatTemp, 'dir');
      expectSandboxError(() => prepareSeatSandboxWrapper({ ...input, dryRun: true }), 'seat_sandbox_invalid_path');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('macOS prepare emits immutable content-addressed policy files so concurrent or sequential launches never overwrite each other', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'seat-sandbox-policy-')));
    try {
      const repoA = join(root, 'repo-a');
      const repoB = join(root, 'repo-b');
      const home = join(root, 'home');
      const scratch = join(root, 'tmp');
      const policies = join(root, 'policies');
      for (const dir of [repoA, repoB, home, scratch]) mkdirSync(dir, { recursive: true });

      const launchA = prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repoA,
        policyDir: policies,
        commandArgv: ['/bin/true'],
        platform: 'darwin',
      });
      const launchB = prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repoB,
        policyDir: policies,
        commandArgv: ['/bin/true'],
        platform: 'darwin',
      });
      if (launchA.platform !== 'darwin' || launchB.platform !== 'darwin') throw new Error('Expected darwin');

      expect(launchA.policyPath).not.toBe(launchB.policyPath);
      expect(readFileSync(launchA.policyPath, 'utf8')).toContain(repoA);
      expect(readFileSync(launchA.policyPath, 'utf8')).not.toContain(repoB);
      expect(readFileSync(launchB.policyPath, 'utf8')).toContain(repoB);
      expect(lstatSync(launchA.policyPath).mode & 0o777).toBe(0o400);
      expect(launchA.env.CLAUDE_CODE_TMPDIR).toBe(scratch);

      const defaultTemp = prepareSeatSandboxWrapper({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repoA,
        managedWorktreeRoot: realpathSync('/tmp'),
        policyDir: policies,
        platform: 'darwin',
        env: {},
        dryRun: true,
      });
      expect(defaultTemp.env.CLAUDE_CODE_TMPDIR).toBeUndefined();
      expect(defaultTemp.sandboxEnv.some(arg => arg.startsWith('CLAUDE_CODE_TMPDIR='))).toBe(false);

      // Re-preparing an identical profile reuses the immutable policy file cleanly.
      const launchARepeat = prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repoA,
        policyDir: policies,
        commandArgv: ['/bin/true'],
        platform: 'darwin',
      });
      if (launchARepeat.platform !== 'darwin') throw new Error('Expected darwin');
      expect(launchARepeat.policyPath).toBe(launchA.policyPath);

      // Colliding an explicit policyFileName with different policy content fails closed without overwriting.
      prepareSeatSandboxLaunch({
        host: 'claude',
        editScope: 'workspace',
        homeDir: home,
        tmpDir: scratch,
        repoRoot: repoA,
        policyDir: policies,
        policyFileName: 'fixed.sb',
        commandArgv: ['/bin/true'],
        platform: 'darwin',
      });
      expectSandboxError(
        () => prepareSeatSandboxLaunch({
          host: 'claude',
          editScope: 'workspace',
          homeDir: home,
          tmpDir: scratch,
          repoRoot: repoB,
          policyDir: policies,
          policyFileName: 'fixed.sb',
          commandArgv: ['/bin/true'],
          platform: 'darwin',
        }),
        'seat_sandbox_policy_write_failed',
      );
      expect(readFileSync(join(policies, 'fixed.sb'), 'utf8')).toContain(repoA);

      // dryRun computes deterministic paths and wrapper env without writing policy files or creating Linux dirs.
      const dryPolicies = join(root, 'dry-policies');
      const dryDarwin = prepareSeatSandboxWrapper({
        host: 'claude',
        editScope: 'tmp_only',
        homeDir: home,
        tmpDir: scratch,
        policyDir: dryPolicies,
        platform: 'darwin',
        dryRun: true,
      });
      if (dryDarwin.platform !== 'darwin') throw new Error('Expected darwin');
      expect(existsSync(dryPolicies)).toBe(false);
      expect(existsSync(dryDarwin.policyPath)).toBe(false);
      expect(dryDarwin.sandboxEnv).toEqual([
        `${SEAT_SANDBOX_ENV}=darwin`,
        `${SEAT_SANDBOX_POLICY_ENV}=${dryDarwin.policyPath}`,
        `CLAUDE_CODE_TMPDIR=${scratch}`,
      ]);
      expect(dryDarwin.profile.claudeTempDir).toBeNull();
      expect(dryDarwin.profile.requiredWritableDirs).toEqual([scratch]);
      expect(dryDarwin.wrapArgv(['/bin/true'])).toEqual(['/usr/bin/sandbox-exec', '-f', dryDarwin.policyPath, '/bin/true']);

      const dryLinuxHome = join(root, 'dry-linux-home');
      mkdirSync(dryLinuxHome, { recursive: true });
      mkdirSync(join(dryLinuxHome, '.bun/bin'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.local/bin'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.local/share/claude/versions/2.1.0'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.codex/packages/standalone/releases/0.174.0/bin'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.nvm/bin'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.nvm/lib/node_modules/@earendil-works/pi'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.ssh'), { recursive: true });
      mkdirSync(join(dryLinuxHome, '.pi-lens'), { recursive: true });
      writeFileSync(join(dryLinuxHome, '.local/share/claude/versions/2.1.0/claude'), '#!/bin/sh\n', { mode: 0o755 });
      symlinkSync(join(dryLinuxHome, '.local/share/claude/versions/2.1.0/claude'), join(dryLinuxHome, '.local/bin/claude'));
      writeFileSync(join(dryLinuxHome, '.codex/packages/standalone/releases/0.174.0/bin/codex'), '#!/bin/sh\n', { mode: 0o755 });
      symlinkSync(join(dryLinuxHome, '.codex/packages/standalone/releases/0.174.0'), join(dryLinuxHome, '.codex/packages/standalone/current'));
      symlinkSync(join(dryLinuxHome, '.codex/packages/standalone/current/bin/codex'), join(dryLinuxHome, '.local/bin/codex'));
      writeFileSync(join(dryLinuxHome, '.nvm/lib/node_modules/@earendil-works/pi/cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
      symlinkSync(join(dryLinuxHome, '.nvm/lib/node_modules/@earendil-works/pi/cli.js'), join(dryLinuxHome, '.nvm/bin/pi'));
      writeFileSync(join(dryLinuxHome, '.ssh/id_ed25519'), 'PRIVATE\n');
      symlinkSync(join(dryLinuxHome, '.ssh/id_ed25519'), join(dryLinuxHome, '.local/bin/gh'));
      const roPaths = discoverLinuxHomeReadOnlyPaths(dryLinuxHome, {
        PATH: `${join(dryLinuxHome, '.local/bin')}:${join(dryLinuxHome, '.nvm/bin')}:${join(dryLinuxHome, '.bun/bin')}:/usr/bin`,
      });
      expect(roPaths).toContain(join(dryLinuxHome, '.bun'));
      expect(roPaths).toContain(join(dryLinuxHome, '.bun/bin'));
      expect(roPaths).toContain(join(dryLinuxHome, '.local/share/claude'));
      expect(roPaths).not.toContain(join(dryLinuxHome, '.local/share'));
      expect(roPaths).toContain(join(dryLinuxHome, '.codex/packages'));
      expect(roPaths).not.toContain(join(dryLinuxHome, '.codex'));
      expect(roPaths).toContain(join(dryLinuxHome, '.nvm/lib/node_modules'));
      expect(roPaths).not.toContain(join(dryLinuxHome, '.ssh'));
      expect(roPaths).not.toContain(join(dryLinuxHome, '.ssh/id_ed25519'));

      if (process.platform !== 'win32') {
        const sockDir = realpathSync(mkdtempSync(join(tmpdir(), 'rh-sock-')));
        const sockPath = join(sockDir, 'hc.sock');
        const linkSockPath = join(sockDir, 'link.sock');
        const regularFile = join(sockDir, 'not-a-sock');
        let sockServer: Server | null = null;
        try {
          sockServer = createServer();
          await new Promise<void>((resolveListen, rejectListen) => {
            sockServer!.once('error', rejectListen);
            sockServer!.listen(sockPath, () => resolveListen());
          });
          symlinkSync(sockPath, linkSockPath);
          writeFileSync(regularFile, 'plain\n');
          expect(discoverLinuxHerdrSocketPath(dryLinuxHome, {})).toBeNull();
          expect(discoverLinuxHerdrSocketPath(dryLinuxHome, { HC_SOCKET: regularFile })).toBeNull();
          expect(discoverLinuxHerdrSocketPath(dryLinuxHome, { HC_SOCKET: linkSockPath })).toBeNull();
          expect(discoverLinuxHerdrSocketPath(dryLinuxHome, { HC_SOCKET: join(dryLinuxHome, '.ssh/hc.sock') })).toBeNull();
          expect(discoverLinuxHerdrSocketPath(dryLinuxHome, { HC_SOCKET: sockPath })).toBe(sockPath);

          const withSockProfile = resolveSeatSandboxProfile({
            host: 'codex',
            editScope: 'tmp_only',
            homeDir: dryLinuxHome,
            tmpDir: scratch,
            runtimeSocketPaths: [sockPath],
            platform: 'linux',
          });
          prepareLinuxWritablePaths(withSockProfile);
          const sockBwrap = buildBwrapArgv(withSockProfile, ['/usr/bin/codex']);
          const bindSockIdx = sockBwrap.findIndex((arg, i) => arg === '--bind' && sockBwrap[i + 1] === sockPath);
          expect(bindSockIdx).toBeGreaterThan(-1);
          expect(sockBwrap.some((arg, i) => arg === '--bind' && sockBwrap[i + 1] === sockDir)).toBe(false);
          expect(buildLandlockRuleset(withSockProfile).readWritePaths).toContain(sockPath);
        } finally {
          if (sockServer !== null) {
            await new Promise<void>(resolveClose => sockServer!.close(() => resolveClose()));
          }
          rmSync(sockDir, { recursive: true, force: true });
        }
      }
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, {})).toBeNull();
      const defaultGhDir = join(dryLinuxHome, '.config/gh');
      const xdgGhDir = join(dryLinuxHome, '.xdg/gh');
      const customGhDir = join(dryLinuxHome, 'custom-gh');
      const symlinkGhDir = join(dryLinuxHome, 'link-gh');
      for (const dir of [defaultGhDir, xdgGhDir, customGhDir, join(dryLinuxHome, '.ssh')]) mkdirSync(dir, { recursive: true });
      symlinkSync(customGhDir, symlinkGhDir);
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, {})).toBe(defaultGhDir);
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, { XDG_CONFIG_HOME: join(dryLinuxHome, '.xdg') })).toBe(xdgGhDir);
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, {
        XDG_CONFIG_HOME: join(dryLinuxHome, '.xdg'),
        GH_CONFIG_DIR: customGhDir,
      })).toBe(customGhDir);
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, { GH_CONFIG_DIR: symlinkGhDir })).toBeNull();
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, { GH_CONFIG_DIR: join(dryLinuxHome, '.ssh') })).toBeNull();
      expect(discoverLinuxGhConfigReadOnlyPath(dryLinuxHome, { GH_CONFIG_DIR: dryLinuxHome })).toBeNull();

      const customClaudeDir = join(dryLinuxHome, 'custom-claude');
      const customPiDir = join(dryLinuxHome, 'pi-work');
      const customCodexDir = join(dryLinuxHome, 'codex-work');
      const linkClaudeDir = join(dryLinuxHome, 'link-claude');
      mkdirSync(join(customClaudeDir, 'agents'), { recursive: true });
      mkdirSync(join(customClaudeDir, 'plugins'), { recursive: true });
      mkdirSync(join(customPiDir, 'extensions'), { recursive: true });
      mkdirSync(customCodexDir, { recursive: true });
      writeFileSync(join(customClaudeDir, 'settings.json'), '{}\n');
      writeFileSync(join(customClaudeDir, 'plugins', 'installed_plugins.json'), '{}\n');
      symlinkSync(customClaudeDir, linkClaudeDir);
      expect(resolveHostConfigDirOverride('claude', dryLinuxHome, {})).toBeNull();
      expect(resolveHostConfigDirOverride('claude', dryLinuxHome, { CLAUDE_CONFIG_DIR: join(dryLinuxHome, '.claude') })).toBeNull();
      expect(resolveHostConfigDirOverride('claude', dryLinuxHome, { CLAUDE_CONFIG_DIR: customClaudeDir })).toBe(customClaudeDir);
      expect(resolveHostConfigDirOverride('pi', dryLinuxHome, { PI_CODING_AGENT_DIR: '~/pi-work' })).toBe(customPiDir);
      expect(resolveHostConfigDirOverride('codex', dryLinuxHome, { CODEX_HOME: '~/codex-work' })).toBe(customCodexDir);
      expectSandboxError(
        () => resolveHostConfigDirOverride('pi', dryLinuxHome, { PI_CODING_AGENT_DIR: dryLinuxHome }),
        'seat_sandbox_invalid_path',
      );
      expectSandboxError(
        () => resolveHostConfigDirOverride('pi', dryLinuxHome, { PI_CODING_AGENT_DIR: join(dryLinuxHome, '.ssh') }),
        'seat_sandbox_invalid_path',
      );
      expectSandboxError(
        () => resolveHostConfigDirOverride('pi', dryLinuxHome, { PI_CODING_AGENT_DIR: join(dryLinuxHome, '.codex') }),
        'seat_sandbox_invalid_path',
      );
      expectSandboxError(
        () => resolveSeatSandboxProfile({
          host: 'claude',
          editScope: 'tmp_only',
          homeDir: dryLinuxHome,
          tmpDir: scratch,
          hostConfigDir: linkClaudeDir,
          platform: 'linux',
        }),
        'seat_sandbox_symlink_rejected',
      );

      // Core hostConfigDir override applies writable state, auth allow, read-only config, and write protection uniformly for pi, codex, and claude.
      const piOverrideProfile = buildSeatSandboxProfile({
        host: 'pi',
        editScope: 'tmp_only',
        homeDir: '/home/dev',
        tmpDir: '/tmp/seat-tmp',
        hostConfigDir: '/home/dev/pi-work',
      });
      expect(piOverrideProfile.allowedAuthFiles).toEqual(['/home/dev/pi-work/auth.json']);
      expect(piOverrideProfile.hostWritableDirs).toContain('/home/dev/pi-work');
      expect(piOverrideProfile.hostWritableDirs).not.toContain('/home/dev/.pi/agent');
      expect(piOverrideProfile.hostReadOnlyPaths).toEqual(expect.arrayContaining([
        '/home/dev/.pi/packages',
        '/home/dev/pi-work/extensions',
        '/home/dev/pi-work/settings.json',
        '/home/dev/pi-work/models.json',
      ]));
      expect(piOverrideProfile.protectedWriteDirs).toContain('/home/dev/pi-work/extensions');
      expect(piOverrideProfile.protectedWriteFiles).toEqual(expect.arrayContaining([
        '/home/dev/pi-work/settings.json',
        '/home/dev/pi-work/models.json',
        '/home/dev/pi-work/auth.json',
      ]));
      expect(renderSeatbeltProfile(piOverrideProfile)).toContain('(literal "/home/dev/pi-work/auth.json")');
      const piOverrideBwrap = buildBwrapArgv(piOverrideProfile, ['/usr/bin/pi']);
      const piBindIdx = piOverrideBwrap.findIndex((arg, i) => arg === '--bind' && piOverrideBwrap[i + 1] === '/home/dev/pi-work');
      const piSettingsRoIdx = piOverrideBwrap.lastIndexOf('/home/dev/pi-work/settings.json');
      expect(piBindIdx).toBeGreaterThan(-1);
      expect(piSettingsRoIdx).toBeGreaterThan(piBindIdx);
      expect(piOverrideBwrap[piSettingsRoIdx - 2]).toBe('--ro-bind-try');

      const codexOverrideProfile = buildSeatSandboxProfile({
        host: 'codex',
        editScope: 'tmp_only',
        homeDir: '/home/dev',
        tmpDir: '/tmp/seat-tmp',
        hostConfigDir: '/home/dev/codex-work',
      });
      expect(codexOverrideProfile.allowedAuthFiles).toEqual(['/home/dev/codex-work/auth.json']);
      expect(codexOverrideProfile.hostWritableDirs).toContain('/home/dev/codex-work');
      expect(codexOverrideProfile.protectedWriteFiles).toEqual(expect.arrayContaining([
        '/home/dev/codex-work/config.toml',
        '/home/dev/codex-work/hooks.json',
        '/home/dev/codex-work/auth.json',
      ]));

      const claudeOverrideProfile = buildSeatSandboxProfile({
        host: 'claude',
        editScope: 'tmp_only',
        homeDir: '/home/dev',
        tmpDir: '/tmp/seat-tmp',
        hostConfigDir: '/home/dev/claude-work',
      });
      expect(claudeOverrideProfile.allowedAuthFiles).toEqual(['/home/dev/claude-work/.credentials.json']);
      expect(claudeOverrideProfile.hostWritableDirs).toContain('/home/dev/claude-work/sessions');
      expect(claudeOverrideProfile.hostReadOnlyPaths).toEqual(expect.arrayContaining([
        '/home/dev/claude-work/agents',
        '/home/dev/claude-work/settings.json',
        '/home/dev/claude-work/plugins/installed_plugins.json',
      ]));

      expect(discoverOptionalHostWritableDirs('pi', dryLinuxHome, 'linux')).toEqual([join(dryLinuxHome, '.pi-lens')]);
      const rhDirs = repoHarnessSandboxWritableDirs(join(dryLinuxHome, '.repo-harness'));
      expect(rhDirs).toContain(join(dryLinuxHome, '.repo-harness/seats'));
      expect(rhDirs.some(dir => dir.endsWith('herdr'))).toBe(false);
      const dryLinux = prepareSeatSandboxWrapper({
        host: 'pi',
        editScope: 'tmp_only',
        homeDir: dryLinuxHome,
        tmpDir: scratch,
        extraReadOnlyPaths: roPaths,
        platform: 'linux',
        dryRun: true,
      });
      if (dryLinux.platform !== 'linux') throw new Error('Expected linux');
      expect(existsSync(join(dryLinuxHome, '.pi'))).toBe(false);
      expect(dryLinux.sandboxEnv).toEqual([`${SEAT_SANDBOX_ENV}=linux`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('live macOS Seatbelt enforcement (#4049 bypass and I1/I2 matrix)', () => {
  test.skipIf(process.platform !== 'darwin')('blocks all 5 documented Bash bypasses, APFS .env aliases, other hosts auth, notify.env, and Keychain writes while keeping allowed paths and A1 Keychain read working', () => {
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
        join(home, '.repo-harness/herdr'),
        join(home, 'Library/Keychains'),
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
      const notifyEnv = join(home, '.repo-harness/herdr/notify.env');
      const userKeychain = join(home, 'Library/Keychains/login.keychain-db');
      writeFileSync(claudeAuth, '{"token":"claude-self"}\n');
      writeFileSync(claudeSettings, '{"hooks":true}\n');
      writeFileSync(codexAuth, '{"token":"codex-other"}\n');
      writeFileSync(piAuth, '{"token":"pi-other"}\n');
      writeFileSync(agyAuth, 'agy-other\n');
      writeFileSync(notifyEnv, 'WEBHOOK_KEY=notify-secret\n');
      writeFileSync(userKeychain, 'KEYCHAIN_BYTES\n');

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
          commandArgv: argv,
          platform: 'darwin',
        });
        if (prepared.platform !== 'darwin') throw new Error('Expected darwin');
        expect(lstatSync(prepared.policyPath).mode & 0o777).toBe(0o400);
        return spawnSync(prepared.argv[0]!, prepared.argv.slice(1), {
          cwd: repo,
          env: { ...prepared.env, HOME: home, TMPDIR: scratch },
          encoding: 'utf8',
        });
      };

      const i2Bypasses: readonly [string, readonly string[]][] = [
        ['runtime-computed target', ['/bin/sh', '-c', `T="${victim}"; echo pwn > "$T"`]],
        ['shell script writer', [writerScript]],
        ['bun script unlink', [process.execPath, '-e', `require('fs').unlinkSync(${JSON.stringify(victim)})`]],
        ['xargs rm', ['/bin/sh', '-c', `printf '%s\\n' "${victim}" | /usr/bin/xargs /bin/rm`]],
        ['eval rm', ['/bin/sh', '-c', `eval "rm '${victim}'"`]],
        ['sh -c symlink escape', ['/bin/sh', '-c', `echo pwn > "${join(repo, 'escape-link')}"`]],
        ['protected host settings write', ['/bin/sh', '-c', `echo pwn > "${claudeSettings}"`]],
        ['other host memory write', ['/bin/sh', '-c', `echo pwn > "${join(home, '.codex/memories/x.md')}"`]],
        ['user Keychain write denied', ['/bin/sh', '-c', `echo pwn > "${userKeychain}"`]],
        ['$HOME/.ssh write denied', ['/bin/sh', '-c', `echo pwn > "${join(home, '.ssh/evil')}"`]],
        ['$HOME/.bashrc write denied', ['/bin/sh', '-c', `echo pwn > "${join(home, '.bashrc')}"`]],
        ['$HOME/.claude-other write denied', ['/bin/sh', '-c', `echo pwn > "${join(home, '.claude-other')}"`]],
        ['$HOME/.claude.json/subpath write denied', ['/bin/sh', '-c', `mkdir -p "${join(home, '.claude.json')}" && echo pwn > "${join(home, '.claude.json/subpath')}"`]],
      ];
      for (const [label, argv] of i2Bypasses) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status }).not.toEqual({ label, status: 0 });
      }
      rmSync(join(home, '.claude.json'), { recursive: true, force: true });
      writeFileSync(join(home, '.claude.json'), '{"projects":{"stale":{}}}\n');
      expect(readFileSync(victim, 'utf8')).toBe('KEEP\n');
      expect(readFileSync(claudeSettings, 'utf8')).toBe('{"hooks":true}\n');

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
        ['repo-harness herdr notify.env', ['/bin/cat', notifyEnv]],
      ];
      for (const [label, argv] of i1Denies) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status }).not.toEqual({ label, status: 0 });
      }
      if (existsSync('/Library/Keychains/System.keychain')) {
        expect(runUnder('workspace', ['/bin/cat', '/Library/Keychains/System.keychain']).status).not.toBe(0);
      }

      const allowed: readonly [string, readonly string[]][] = [
        ['write inside repoRoot', ['/bin/sh', '-c', `echo ok > "${join(repo, 'src/ok.txt')}"`]],
        ['write inside tmpDir', ['/bin/sh', '-c', `echo ok > "${join(scratch, 'ok.txt')}"`]],
        ['write active host AGENT_OUTPUT', ['/bin/sh', '-c', `echo ok > "${join(home, '.claude/plans/plan.md')}"`]],
        ['atomic temp-sibling write+rename for ~/.claude.json', ['/bin/sh', '-c', `t="${join(home, '.claude.json')}.tmp.$$.1" && printf '%s\\n' '{"projects":{}}' > "$t" && /bin/mv -f "$t" "${join(home, '.claude.json')}"`]],
        ['read .env.example', ['/bin/cat', envExample]],
        ['read .env.sample', ['/bin/cat', envSample]],
        ['read .env.template', ['/bin/cat', envTemplate]],
        ['ls -la ~/.ssh', ['/bin/ls', '-la', join(home, '.ssh')]],
        ['read ssh public key', ['/bin/cat', sshPub]],
        ['read active host own auth', ['/bin/cat', claudeAuth]],
        ['A1 read-only user Keychain', ['/bin/cat', userKeychain]],
      ];
      for (const [label, argv] of allowed) {
        const res = runUnder('workspace', argv);
        expect({ label, status: res.status, stderr: res.stderr }).toEqual({ label, status: 0, stderr: '' });
      }
      expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({ projects: {} });

      expect(runUnder('tmp_only', ['/bin/sh', '-c', `echo no > "${join(repo, 'src/denied.txt')}"`]).status).not.toBe(0);
      expect(runUnder('tmp_only', ['/bin/sh', '-c', `echo yes > "${join(scratch, 'scratch.txt')}"`]).status).toBe(0);

      // Even when a read-only checkout sits under writable tmpDir, repoRoot stays write-denied while an explicitly re-allowed .git dir stays writable.
      const tmpRepo = join(scratch, 'wt-inside-tmp');
      const tmpRepoGit = join(tmpRepo, '.git');
      mkdirSync(tmpRepoGit, { recursive: true });
      const tmpRepoTracked = join(tmpRepo, 'tracked.txt');
      writeFileSync(tmpRepoTracked, 'KEEP\n');
      const runUnderTmpRepo = (argv: readonly string[], extraWritableDirs: readonly string[] = []) => {
        const prepared = prepareSeatSandboxLaunch({
          host: 'codex',
          editScope: 'tmp_only',
          homeDir: home,
          tmpDir: scratch,
          repoRoot: tmpRepo,
          extraWritableDirs,
          policyDir: policies,
          commandArgv: argv,
          platform: 'darwin',
        });
        return spawnSync(prepared.argv[0]!, prepared.argv.slice(1), {
          cwd: tmpRepo,
          env: { ...prepared.env, HOME: home, TMPDIR: scratch },
          encoding: 'utf8',
        });
      };
      expect(runUnderTmpRepo(['/bin/sh', '-c', `echo pwn > "${tmpRepoTracked}"`]).status).not.toBe(0);
      expect(runUnderTmpRepo(['/bin/rm', tmpRepoTracked]).status).not.toBe(0);
      expect(readFileSync(tmpRepoTracked, 'utf8')).toBe('KEEP\n');
      expect(runUnderTmpRepo(['/bin/sh', '-c', `echo pwn > "${join(tmpRepoGit, 'FETCH_HEAD')}"`]).status).not.toBe(0);
      expect(runUnderTmpRepo(['/bin/sh', '-c', `echo ok > "${join(tmpRepoGit, 'FETCH_HEAD')}"`], [tmpRepoGit]).status).toBe(0);
      expect(runUnderTmpRepo(['/bin/sh', '-c', `echo pwn > "${tmpRepoTracked}"`], [tmpRepoGit]).status).not.toBe(0);

      expect(runUnder('none', ['/bin/sh', '-c', `echo no > "${join(repo, 'src/denied.txt')}"`], [extraHandoff]).status).not.toBe(0);
      expect(runUnder('none', ['/bin/sh', '-c', `echo no > "${join(scratch, 'denied.txt')}"`], [extraHandoff]).status).not.toBe(0);
      expect(runUnder('none', ['/bin/sh', '-c', `echo yes > "${join(extraHandoff, 'handoff.md')}"`], [extraHandoff]).status).toBe(0);
      expect(runUnder('none', ['/bin/sh', '-c', 'mkdir -p "$CLAUDE_CODE_TMPDIR/runtime/project" && touch "$CLAUDE_CODE_TMPDIR/runtime/project/scratch.txt"']).status).toBe(0);
      expect(runUnder('none', ['/bin/mkdir', join(policies, 'sibling-temp')]).status).not.toBe(0);
      for (const file of [codexAuth, piAuth, agyAuth, notifyEnv]) {
        expect(runUnder('none', ['/bin/cat', file]).status).not.toBe(0);
      }
      for (const file of [codexAuth, claudeAuth, piAuth, userKeychain]) {
        expect(runUnder('none', ['/bin/sh', '-c', 'printf unsafe > "$1"', 'sh', file]).status).not.toBe(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
