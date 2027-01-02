import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { devNull, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { recordPluginSelection } from '../helpers/install-ownership';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const desktop = file('../../desktop/cli.ts');
const fullCli = file('../../src/cli/index.ts');
const supervisorModule = file('../../src/effects/board/supervisor-start.ts');

// A first PM native read reaches the production client transport. The test
// stops at the supervisor start seam, before any real mailbox, agent or project
// effect, and actually invokes the pinned CLI's board-supervisor command help.
// This proves the exact launch target without needing a Unix socket or provider.
test('a packaged Desktop first PM read uses its full bundled CLI for Supervisor', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-desktop-supervisor-'));
  const evidence = join(home, 'start.json');
  const preload = join(home, 'supervisor-probe.ts');
  const env = { HOME: home, USERPROFILE: home, PATH: dirname(process.execPath), BUN_INSTALL: join(home, '.bun'),
    REPO_HARNESS_HOME: join(home, '.repo-harness'), TEMP: home, TMP: home, TMPDIR: home,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: home, APPDATA: home } : {}) };
  recordPluginSelection(env, ['operator']);
  writeFileSync(preload, `
    import { mock } from 'bun:test';
    import { spawnSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const path = ${JSON.stringify(supervisorModule)};
    const actual = await import(path);
    mock.module(path, () => ({ ...actual, ensureSupervisor: async (env, options) => {
      const [bun, ...argv] = options.cliArgv;
      const result = spawnSync(bun, ['--no-env-file', '--no-install', ...argv, 'board', 'supervisor', '--help'], { env, cwd: env.HOME, encoding: 'utf8' });
      writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ cliArgv: options.cliArgv, status: result.status, stdout: result.stdout, stderr: result.stderr }));
      throw new Error('fixture stops before native effects');
    } }));
  `);
  const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', `--config=${devNull}`, '--preload', preload,
    desktop, 'operator', 'serve', '--port', '0', '--exit-on-stdin-close'], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const errorText = new Response(child.stderr).text();
  const timeout = setTimeout(() => child.kill(), 15_000);
  try {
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
    const handshake = JSON.parse(output.split('\n')[0]!) as { url: string; write_token: string };
    const response = await fetch(`${handshake.url}/api/v1/repositories/unregistered-fixture/pm-chat/read`, {
      method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-Repo-Harness-Write-Token': handshake.write_token }, signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'pm_thread_unavailable' } });
    const start = JSON.parse(readFileSync(evidence, 'utf8'));
    expect(start.cliArgv).toEqual([process.execPath, fullCli]);
    expect(start.status, start.stderr).toBe(0);
    expect(start.stdout).toContain('Run the foreground mailbox Supervisor');
    child.stdin.end();
    expect(await child.exited).toBe(0);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
