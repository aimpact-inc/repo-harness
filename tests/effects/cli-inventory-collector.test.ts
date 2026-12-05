import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { HOOK_EVENT_TELEMETRY_PATH } from '../../src/cli/hook/event-telemetry';
import { CLI_SEED, decodeCliInventory } from '../../src/core/setup/cli-inventory';
import { appendSegmentedLog } from '../../src/effects/segmented-log';
import {
  collectCliInventory,
  createCliInventoryCache,
  createCliProbe,
  scanPath,
  startCliInventoryCollector,
  type CliProbe,
} from '../../src/effects/setup/cli-inventory';

const NOW = Date.parse('2026-10-26T00:00:00.000Z');
const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

function executable(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, 0o755);
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

function windowsFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-inventory-win-')));
  scratch.push(root);
  return { root, home: join(root, 'Home'), platform: 'win32' as const, now: () => NOW };
}

function packageShim(bin: string, packageName: string, command: string, entry: string): string {
  const relativePackage = `node_modules/${packageName}`;
  const pkg = join(bin, relativePackage);
  const script = join(pkg, entry);
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, 'console.log("[]");\n');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: packageName, version: '1.2.3', bin: { [command]: entry } }));
  writeFileSync(join(bin, `${command}.cmd`), `@"${process.execPath}" "%~dp0${relativePackage}/${entry}" %*\r\n`);
  return pkg;
}

/** A HOME with one npm global package and one Homebrew formula, and canned manager output. */
function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-inventory-')));
  scratch.push(root);
  const home = join(root, 'home');
  const brew = join(root, 'brew');
  const codex = join(home, '.nvm/lib/node_modules/@openai/codex');
  executable(join(codex, 'bin/codex.js'));
  writeFileSync(join(codex, 'package.json'), JSON.stringify({ version: '0.150.0', repository: { url: 'git+https://github.com/openai/codex.git' } }));
  link(join(codex, 'bin/codex.js'), join(home, '.nvm/bin/codex'));
  executable(join(brew, 'Cellar/gh/2.60.0/bin/gh'));
  link(join(brew, 'Cellar/gh/2.60.0/bin/gh'), join(brew, 'bin/gh'));
  executable(join(brew, 'Cellar/openssl/3.0/bin/openssl'));
  link(join(brew, 'Cellar/openssl/3.0/bin/openssl'), join(brew, 'bin/openssl'));
  writeFileSync(join(home, '.nvm/bin/notes.txt'), 'not executable');

  const outputs = new Map<string, string>([
    ['brew --prefix', `${brew}\n`],
    ['brew info --json=v2 --installed', JSON.stringify({
      formulae: [
        { name: 'gh', full_name: 'gh', homepage: 'https://cli.github.com/', urls: { stable: { url: 'https://github.com/cli/cli/archive/v2.60.0.tar.gz' } },
          installed: [{ version: '2.60.0', installed_on_request: true }], deprecated: false, disabled: false },
        { name: 'openssl', full_name: 'openssl@3', homepage: 'https://openssl.org', installed: [{ version: '3.0', installed_on_request: false }] },
      ],
      casks: [],
    })],
    ['npm root -g', `${join(home, '.nvm/lib/node_modules')}\n`],
    ['npm ls -g --json --depth=0', JSON.stringify({ dependencies: { '@openai/codex': { version: '0.150.0' } } })],
    ['gh api repos/cli/cli --jq {full_name: .full_name, stars: .stargazers_count, archived: .archived}', '{"archived":false,"full_name":"cli/cli","stars":46700}\n'],
    ['gh api repos/openai/codex --jq {full_name: .full_name, stars: .stargazers_count, archived: .archived}', '{"archived":false,"full_name":"openai/codex","stars":128100}\n'],
    ['npm view @openai/codex deprecated --json', '"Use the standalone installer."\n'],
    // Empty listings, so a manager the host has on PATH reads as present with nothing installed.
    ['pnpm ls -g --json --depth=0', '[]\n'],
    ['pipx list --json', '{"venvs":{}}\n'],
    ['cargo install --list', ''],
    ['mise ls --installed --json', '{}\n'],
  ]);
  const calls: string[] = [];
  const probe: CliProbe = async (argv) => {
    calls.push(argv.join(' '));
    return outputs.get(argv.join(' ')) ?? null;
  };
  const env = { HOME: home, PATH: [join(home, '.nvm/bin'), join(brew, 'bin'), '/usr/bin'].join(':') };
  return { root, home, env, probe, calls };
}

describe('cli inventory collector', () => {
  test.skipIf(process.platform === 'win32')('lists PATH tools from read-only manager output, with stars and deprecation, and no local path', async () => {
    const { root, env, probe, calls } = machine();
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const usageSources = () => [{ repo_root: repo, telemetry_path: HOOK_EVENT_TELEMETRY_PATH }];
    appendSegmentedLog(join(repo, HOOK_EVENT_TELEMETRY_PATH), `${JSON.stringify({ started_at: '2026-10-25T00:00:00.000Z', command_names: ['gh'] })}\n`, repo);
    // Records that start inside the 90-day window prove no disuse.
    const recent = decodeCliInventory(await collectCliInventory({ env, probe, now: () => NOW, usage_sources: usageSources }));
    expect(recent.entries.map(entry => [entry.id, entry.unused])).toEqual([['npm:@openai/codex', null], ['brew:gh', false]]);
    appendSegmentedLog(join(repo, HOOK_EVENT_TELEMETRY_PATH), `${JSON.stringify({ started_at: '2026-06-01T00:00:00.000Z', command_names: ['ls'] })}\n`, repo);
    const snapshot = decodeCliInventory(await collectCliInventory({ env, probe, now: () => NOW, usage_sources: usageSources }));
    const entries = new Map(snapshot.entries.map(entry => [entry.id, entry]));
    expect([...entries.keys()]).toEqual(['npm:@openai/codex', 'brew:gh']);
    expect(entries.get('brew:gh')).toMatchObject({
      version: '2.60.0', unused: false, last_used_at: '2026-10-25T00:00:00.000Z', location: '[private path]',
      github: { repo: 'cli/cli', stars: 46_700 }, uninstall: { steps: ['brew uninstall gh'] },
    });
    expect(entries.get('npm:@openai/codex')).toMatchObject({
      version: '0.150.0', unused: true, deprecated: true, location: '~/.nvm/bin', size_bytes: expect.any(Number),
      github: { repo: 'openai/codex', stars: 128_100 }, uninstall: { steps: ['npm rm -g @openai/codex'], config: 'rm -rf ~/.codex' },
    });
    expect(JSON.stringify(snapshot)).not.toContain(root);
    // Only read-only listings and lookups; no uninstall and no shell history.
    expect(calls.every(call => /^(brew (--prefix|info)|npm (root|ls|view)|pnpm ls|pipx list|uv tool (dir|list)|cargo install --list|mise ls|go env|gh api)(?: |$)/u.test(call))).toBe(true);
    expect(calls.some(call => call.includes('history'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('a present manager whose listing fails fails the cycle, so the collector never shows a partial list as ready', async () => {
    const { env, probe: base } = machine();
    let brewInfo: 'ok' | 'fail' = 'fail';
    const probe: CliProbe = async (argv) => (argv.join(' ') === 'brew info --json=v2 --installed' && brewInfo === 'fail' ? null : base(argv));
    await expect(collectCliInventory({ env, probe, now: () => NOW })).rejects.toThrow('cli_listing_failed: brew');

    const collector = startCliInventoryCollector({ env, probe, now: () => NOW, interval_ms: 20 });
    try {
      await collector.settled();
      expect(collector.read()).toMatchObject({ status: 'unavailable', reason: 'collection_failed', entries: [] });
      brewInfo = 'ok';
      for (let attempt = 0; attempt < 200 && collector.read().status !== 'ready'; attempt++) await Bun.sleep(10);
      expect(collector.read().entries.map(entry => entry.id)).toEqual(['npm:@openai/codex', 'brew:gh']);
      brewInfo = 'fail';
      for (let attempt = 0; attempt < 200 && collector.read().status === 'ready'; attempt++) await Bun.sleep(10);
      // The last good list stays, marked stale; it is never replaced by a list without brew.
      expect(collector.read()).toMatchObject({ status: 'stale', reason: 'collection_failed' });
      expect(collector.read().entries.map(entry => entry.id)).toEqual(['npm:@openai/codex', 'brew:gh']);
    } finally { await collector.close(); }

    // A manager found on PATH whose listing returns nothing is the same failure; one absent from PATH is not.
    const pnpmBin = join(dirname(env.HOME), 'pnpm-bin');
    executable(join(pnpmBin, 'pnpm'));
    const silent: CliProbe = async (argv) => (argv[0] === 'pnpm' ? null : base(argv));
    await expect(collectCliInventory({ env: { ...env, PATH: `${env.PATH}:${pnpmBin}` }, probe: silent, now: () => NOW })).rejects.toThrow('cli_listing_failed: pnpm');
    expect((await collectCliInventory({ env, probe: silent, now: () => NOW })).status).toBe('ready');
  });

  test.skipIf(process.platform === 'win32')('a gh full_name is used only when it is a valid owner/repo slug', async () => {
    const { env, probe: base } = machine();
    const fullName = async (name: string) => {
      const probe: CliProbe = async (argv) => (argv[0] === 'gh' ? `{"archived":false,"full_name":${JSON.stringify(name)},"stars":1}\n` : base(argv));
      const snapshot = await collectCliInventory({ env, probe, now: () => NOW });
      expect(() => decodeCliInventory(snapshot)).not.toThrow();
      return snapshot.entries.find(entry => entry.id === 'brew:gh')?.github;
    };
    for (const name of ['../../etc passwd', 'bad_owner/repo', `${'a'.repeat(40)}/repo`, `owner/${'r'.repeat(101)}`]) {
      expect(await fullName(name)).toMatchObject({ repo: 'cli/cli', stars: null, moved: false });
    }
    for (const name of ['-owner/repo', `${'a'.repeat(39)}/${'r'.repeat(100)}`]) {
      expect(await fullName(name)).toMatchObject({ stars: 1, moved: true });
    }
  });

  test.skipIf(process.platform === 'win32')('network lookups are cached for 24 hours', async () => {
    const { env, probe, calls } = machine();
    const cache = createCliInventoryCache();
    const lookups = () => calls.filter(call => call.startsWith('gh api') || call.startsWith('npm view')).length;
    await collectCliInventory({ env, probe, cache, now: () => NOW });
    expect(lookups()).toBe(3);
    await collectCliInventory({ env, probe, cache, now: () => NOW + 23 * 3_600_000 });
    expect(lookups()).toBe(3);
    await collectCliInventory({ env, probe, cache, now: () => NOW + 25 * 3_600_000 });
    expect(lookups()).toBe(6);
  });

  test('the collector probes in the background; read() only returns the cache', async () => {
    const { env, probe, calls } = machine();
    const collector = startCliInventoryCollector({ env, probe, now: () => NOW });
    try {
      expect(collector.read()).toMatchObject({ status: 'unavailable', reason: 'collection_pending' });
      await collector.settled();
      const probes = calls.length;
      for (let index = 0; index < 3; index += 1) expect(collector.read().status).toBe('ready');
      expect(calls.length).toBe(probes);
    } finally {
      await collector.close();
    }
  });

  test.skipIf(process.platform === 'win32')('closing kills a running probe instead of waiting for its deadline', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-inventory-close-')));
    scratch.push(root);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'brew'), `#!/bin/sh\ntouch ${JSON.stringify(join(root, 'started'))}\nexec sleep 30\n`);
    chmodSync(join(bin, 'brew'), 0o755);
    const collector = startCliInventoryCollector({ env: { HOME: join(root, 'home'), PATH: `${bin}:/usr/bin:/bin` }, now: () => NOW });
    for (let attempt = 0; attempt < 200 && !existsSync(join(root, 'started')); attempt++) await Bun.sleep(10);
    expect(existsSync(join(root, 'started'))).toBe(true);
    const started = Date.now();
    await collector.close();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('lists Windows PATH executables using ; delimiter, PATHEXT and GOPATH, and keeps POSIX mode checks', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-inventory-win-')));
    scratch.push(root);
    const home = join(root, 'home');
    const binA = join(home, 'Bin-A');
    const binB = join(home, 'bin-b');
    const gopath1 = join(home, 'go1');
    const gopath2 = join(home, 'go2');
    const goBin = join(gopath1, 'bin');
    for (const dir of [binA, binB, goBin, join(gopath2, 'bin')]) mkdirSync(dir, { recursive: true });

    const plainFile = (filePath: string, content = '@echo off\r\n') => {
      writeFileSync(filePath, content);
      chmodSync(filePath, 0o644);
    };
    plainFile(join(binA, 'mytool.cmd'));
    plainFile(join(binA, 'notes.txt'), 'not executable');
    plainFile(join(binA, 'Tool.cmd'));
    plainFile(join(binA, 'tool.exe'), 'exe');
    executable(join(binA, 'unixonly'));
    plainFile(join(binB, 'other.CMD'));
    plainFile(join(binB, 'TOOL.EXE'), 'exe');
    plainFile(join(goBin, 'gotool.exe'), 'exe');

    const winEnv: NodeJS.ProcessEnv = {
      USERPROFILE: home.toUpperCase(),
      PATH: ` "${binA}" ;${binB};${binA}/.;${goBin}`,
      PATHEXT: '.EXE;.CMD',
    };
    const scanned = await scanPath(winEnv.PATH!, { env: winEnv, platform: 'win32' });
    expect(scanned.map(item => [item.name, item.path])).toEqual([
      ['mytool', join(binA, 'mytool.cmd')],
      ['tool', join(binA, 'tool.exe')],
      ['other', join(binB, 'other.CMD')],
      ['gotool', join(goBin, 'gotool.exe')],
    ]);

    const seed = { ...CLI_SEED, tools: [{
      id: 'tool', commands: ['TOOL'], repo: 'example/tool', monorepo: false, packages: [],
      install_roots: [], install_files: ['~/BIN-A/./TOOL.EXE'],
      script_uninstall: [], before_uninstall: [], config_uninstall: null,
    }] };
    appendSegmentedLog(join(root, HOOK_EVENT_TELEMETRY_PATH), JSON.stringify({ started_at: '2026-10-25T00:00:00.000Z', command_names: ['TOOL.EXE'] }) + '\n', root);
    const usageSources = () => [{ repo_root: root, telemetry_path: HOOK_EVENT_TELEMETRY_PATH }];

    const probe: CliProbe = async (argv) => {
      if (argv.join(' ') === 'go env GOBIN GOPATH') return `\r\n${gopath1.toUpperCase().replaceAll('/', '\\')}\\.;${gopath2}\r\n`;
      if (argv[0] === 'go' && argv[1] === 'version' && argv[2] === '-m' && argv[3] === join(goBin, 'gotool.exe')) {
        return '\tmod\texample.com/gotool\tv1.2.3\t(devel)\r\n';
      }
      return null;
    };
    const snapshot = decodeCliInventory(await collectCliInventory({
      env: winEnv, probe, now: () => NOW, platform: 'win32', seed, usage_sources: usageSources,
    }));
    const entries = new Map(snapshot.entries.map(entry => [entry.id, entry]));
    expect([...entries.keys()]).toEqual(['manual:mytool', 'script:tool', 'manual:other', 'go:example.com/gotool']);
    expect(entries.get('manual:mytool')).toMatchObject({ commands: ['mytool'], location: '~/Bin-A' });
    expect(entries.get('script:tool')).toMatchObject({ commands: ['tool'], location: '~/Bin-A', last_used_at: '2026-10-25T00:00:00.000Z' });
    // PowerShell `rm` reads a path as a wildcard, so Windows gets no Go removal command.
    expect(entries.get('go:example.com/gotool')).toMatchObject({ version: 'v1.2.3', commands: ['gotool'], location: '~/go1/bin', uninstall: null });

    // Negative: on POSIX a file without an execute bit (even with a .cmd suffix) is still not listed.
    const posixScanned = await scanPath(`${binA}:${binB}`, { env: { PATH: `${binA}:${binB}`, PATHEXT: '.EXE;.CMD' }, platform: 'linux' });
    expect(posixScanned.map(item => item.name)).toEqual(process.platform === 'win32' ? [] : ['unixonly']);
  });

  test('probes Windows .cmd shims through the Windows launcher and refuses unlaunchable shims', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-inventory-shim-')));
    scratch.push(root);
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    writeFileSync(join(dirB, 'pnpm-entry.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    writeFileSync(join(dirB, 'pnpm.cmd'), `@"${process.execPath}" "%~dp0pnpm-entry.cjs" %*\r\n`);
    chmodSync(join(dirB, 'pnpm.cmd'), 0o644);
    writeFileSync(join(dirB, 'bad.cmd'), '@echo off\r\necho unsafe & whoami\r\n');
    chmodSync(join(dirB, 'bad.cmd'), 0o644);

    const probe = createCliProbe({ PATH: `${dirA}; "${dirB}" `, PATHEXT: '.EXE;.CMD' }, undefined, 'win32');
    expect(JSON.parse((await probe(['pnpm', 'ls', '-g', '--json', '--depth=0'])) ?? 'null')).toEqual(['ls', '-g', '--json', '--depth=0']);
    expect(await probe(['bad', '--version'])).toBeNull();
    expect(await probe(['absent-tool', '--version'])).toBeNull();
  });

  test('a failing Windows manager shim in a quoted PATH entry fails the cycle', async () => {
    const { root, home, platform, now } = windowsFixture();
    writeFileSync(join(root, 'pnpm.cmd'), '@echo off\r\n');
    const env = { USERPROFILE: home, PATH: ` "${root}" `, PATHEXT: '.CMD' };
    await expect(collectCliInventory({ env, platform, now })).rejects.toThrow('cli_listing_failed: pnpm');
  });

  test.each(['padded PATH entry', 'shadowed standalone pnpm'] as const)('keeps the Windows inventory ready with Corepack and %s', async (scenario) => {
    const { root, home, platform, now } = windowsFixture();
    const nodeBin = join(root, 'Node');
    packageShim(nodeBin, 'corepack', 'pnpm', 'dist/pnpm.js');
    let path = ` ${nodeBin}`;
    if (scenario === 'shadowed standalone pnpm') {
      const npmBin = join(home, 'npm');
      packageShim(npmBin, 'pnpm', 'pnpm', 'bin/pnpm.cjs');
      path = `${nodeBin};${npmBin}`;
    }
    const env = { USERPROFILE: home, Path: path, PATHEXT: '.EXE;.CMD' };
    const probe = createCliProbe(env, undefined, platform);
    expect(await probe(['pnpm', 'ls', '-g', '--json', '--depth=0'])).toBeNull();
    expect((await collectCliInventory({ env, probe, platform, now })).status).toBe('ready');
  });

  test('keeps the Windows inventory ready when an npm script adds checkout-local pnpm to PATH', async () => {
    const { root, home, platform, now } = windowsFixture();
    const bin = join(root, 'node_modules', '.bin');
    const pkg = join(root, 'node_modules', 'pnpm');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.cjs' } }));
    writeFileSync(join(pkg, 'bin', 'pnpm.cjs'), 'console.log("[]");\n');
    writeFileSync(join(bin, 'pnpm.cmd'), `@"${process.execPath}" "%~dp0../pnpm/bin/pnpm.cjs" %*\r\n`);
    const env = { USERPROFILE: home, PATH: bin, PATHEXT: '.CMD' };
    const cwd = process.cwd();
    try {
      process.chdir(root);
      const probe = createCliProbe(env, undefined, platform);
      expect(await probe(['pnpm', 'ls', '-g', '--json', '--depth=0'])).toBeNull();
      expect((await collectCliInventory({ env, probe, platform, now })).status).toBe('ready');
    } finally {
      process.chdir(cwd);
    }
  });

  test('attributes a Windows Go binary when GOBIN has forward slashes and a trailing separator', async () => {
    const { home, platform, now } = windowsFixture();
    const bin = join(home, 'GoBin');
    const tool = join(bin, 'gotool.exe');
    executable(tool);
    const env = { USERPROFILE: home, PATH: bin, PATHEXT: '.EXE' };
    const probe: CliProbe = async ([command, subcommand, flag, path]) => {
      if (command !== 'go') return null;
      if (subcommand === 'env') return `${bin.replaceAll('\\', '/')}/\r\n\r\n`;
      return subcommand === 'version' && flag === '-m' && path === tool ? '\tmod\texample.com/gotool\tv1.2.3\r\n' : null;
    };

    const snapshot = await collectCliInventory({ env, probe, platform, now });
    expect(snapshot.entries).toMatchObject([{ id: 'go:example.com/gotool', location: '~/GoBin' }]);
  });

  test('attributes regular Windows npm and pnpm shims from the resolved package entry', async () => {
    const { home, platform, now } = windowsFixture();
    const npmBin = join(home, 'Npm');
    const pnpmBin = join(home, 'Pnpm');
    packageShim(npmBin, 'npm-tool', 'npm-tool', 'bin/tool.js');
    const pnpmPackage = packageShim(pnpmBin, 'pnpm-tool', 'pnpm-tool', 'bin/tool.cjs');
    const env = { HOME: home, PATH: `${npmBin};${pnpmBin}`, PATHEXT: '.CMD' };
    const outputs = new Map([
      ['npm root -g', join(npmBin, 'node_modules')],
      ['npm ls -g --json --depth=0', JSON.stringify({ dependencies: { 'npm-tool': {} } })],
      ['pnpm ls -g --json --depth=0', JSON.stringify([{ dependencies: { 'pnpm-tool': { path: `${pnpmPackage}/./` } } }])],
    ]);
    const probe: CliProbe = async argv => outputs.get(argv.join(' ')) ?? null;
    const snapshot = decodeCliInventory(await collectCliInventory({ env, probe, platform, now }));
    expect(snapshot.entries).toMatchObject([
      { id: 'npm:npm-tool', version: '1.2.3', commands: ['npm-tool'], uninstall: { steps: ['npm rm -g npm-tool'] } },
      { id: 'pnpm:pnpm-tool', version: '1.2.3', commands: ['pnpm-tool'], size_bytes: expect.any(Number), uninstall: { steps: ['pnpm rm -g pnpm-tool'] } },
    ]);
  });
});
