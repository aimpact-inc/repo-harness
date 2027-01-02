import { test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { devNull, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { recordPluginSelection, installStateFixturePath } from '../helpers/install-ownership';

const desktop = fileURLToPath(new URL('../../desktop/cli.ts', import.meta.url));
const fullCli = fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url));
const cliArgs = ['--no-install', '--no-env-file', `--config=${devNull}`];
const serve = ['operator', 'serve', '--port', '0', '--exit-on-stdin-close'];

// Match the packaged native bridge, without inheriting a developer's tools,
// credentials, config, or registered projects.
for (const state of ['fresh', 'core-only', 'old-selection', 'cloud', 'retired', 'unreadable', 'malformed'] as const) {
  test(`Desktop opens a repairable local console with ${state} install state`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'rh-desktop-startup-'));
    const env = { HOME: home, USERPROFILE: home, PATH: dirname(process.execPath), BUN_INSTALL: join(home, '.bun'),
      REPO_HARNESS_HOME: join(home, '.repo-harness'), TEMP: home, TMP: home, TMPDIR: home,
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: home, APPDATA: home } : {}) };
    const path = installStateFixturePath(env);
    if (state !== 'fresh') {
      mkdirSync(dirname(path), { recursive: true });
      if (state === 'core-only') recordPluginSelection(env, []);
      else if (state === 'old-selection') recordPluginSelection(env, ['product'], 'all');
      else if (state === 'cloud') recordPluginSelection(env, ['architecture', 'product'], ['architecture', 'product'], 'cloud');
      else if (state === 'retired') writeFileSync(path, JSON.stringify({ protocol: 3 }));
      else if (state === 'unreadable') writeFileSync(path, '{');
      else writeFileSync(path, JSON.stringify({ protocol: 5, core: { version: '0.47.0' }, plugins: [{ id: 'legacy-fleet', version: '0.47.0' }] }));
    }
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const child = Bun.spawn([process.execPath, ...cliArgs, desktop, ...serve], {
      cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    const errorText = new Response(child.stderr).text();
    const timeout = setTimeout(() => child.kill(), 15_000);
    try {
      // The native bridge reads this first line before the health handshake.
      const reader = child.stdout.getReader();
      let output = '';
      try {
        while (!output.includes('\n')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output += new TextDecoder().decode(chunk.value);
        }
      } finally { reader.releaseLock(); }
      if (!output.includes('\n')) throw new Error(`No Desktop handshake: ${await errorText}`);
      const handshake = JSON.parse(output.split('\n')[0]!) as { url: string; protocol: number; write_token: string };
      expect(handshake.protocol).toBe(4);
      expect(handshake.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const get = (path: string) => fetch(`${handshake.url}${path}`, { signal: AbortSignal.timeout(5000) });
      expect(await (await get('/healthz')).json()).toMatchObject({ ok: true, service: 'repo-harness-operator', protocol: 4 });
      expect((await get('/api/v1/repositories')).status).toBe(200);
      expect((await get('/api/v1/setup')).status).toBe(200);
      if (state === 'retired' || state === 'unreadable' || state === 'malformed') {
        // Do not confuse an empty pending snapshot with usable repair guidance.
        let repair: { id: string; status: string; detail: string } | undefined;
        for (let i = 0; i < 100 && !repair; i++) {
          const setup = await (await get('/api/v1/setup')).json() as { status: string; checks: { id: string; status: string; detail: string }[] };
          repair = setup.checks.find(check => check.id === (state === 'retired' ? 'doctor.install-profile-retired' : 'doctor.install-profile'));
          if (repair) {
            expect(setup.status).toBe('ready');
            expect(setup.checks).toContainEqual(expect.objectContaining({ id: 'status.adapter.codex', status: 'warn' }));
            expect(setup.checks).toContainEqual(expect.objectContaining({ id: 'status.adapter.claude', status: 'warn' }));
          } else await Bun.sleep(100);
        }
        expect(repair).toMatchObject({ status: 'fail' });
        expect(repair?.detail).toContain('install state');
        // A healthy console and the typed repair CTA are distinct from startup failure.
        expect(state === 'retired' ? repair?.id : null).toBe(state === 'retired' ? 'doctor.install-profile-retired' : null);
      }
      // Opening the host does not grant unauthenticated write access.
      const denied = await fetch(`${handshake.url}/api/v1/repositories/open`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: 'write_token_invalid' } });
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(existsSync(path) ? readFileSync(path, 'utf8') : null).toBe(before);
      // The ordinary CLI still enforces its plugin/profile selection; the app
      // shell is not an authorization to run an unselected command.
      const ordinary = Bun.spawnSync([process.execPath, ...cliArgs, fullCli, ...serve], { cwd: home, env, stdin: 'ignore' });
      expect(ordinary.exitCode).not.toBe(0);
      expect(ordinary.stdout.toString()).toBe('');
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill();
      await child.exited;
      rmSync(home, { recursive: true, force: true });
    }
  }, 25_000);
}
