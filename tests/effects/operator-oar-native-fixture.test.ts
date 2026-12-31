import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRuntimes, installedSessionCapabilities, promptAndWait } from '@botiverse/oar';
import { runOarPmBrain } from '../../src/effects/operator/oar-pm-brain';
import { serveHostTools, toolInput } from '../../src/effects/operator/host-tools';
const fixture = readFileSync(fileURLToPath(new URL('../fixtures/pm-codex-native.mjs', import.meta.url)), 'utf8');
const ports = { registry: defaultRuntimes, capabilities: installedSessionCapabilities, serve: serveHostTools, prompt: promptAndWait, open_ms: 5000, cleanup_ms: 30000 };
async function exercise(extra: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rh-oar-native-fixture-'));
  const code = join(root, 'codex-fixture'), pid = join(root, 'pid');
  mkdirSync(join(root, 'home')); mkdirSync(join(root, 'codex-home'));
  try {
    const node = Bun.which("node");
    if (node === null) throw new Error("Node fixture executable missing");
    writeFileSync(code, `#!${node}\n${fixture}`, { mode: 0o700 });
    const env = { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex-home'),
      OAR_CODEX_BIN: code, OAR_CODEX_SANDBOX: 'read-only', FIXTURE_PID: pid, FIXTURE_TRACE: join(root, 'trace'), ...extra };
    const checked = await defaultRuntimes.get('codex')!.installation!({ env, timeoutMs: 1500 });
    expect(checked).toMatchObject({ kind: 'available', via: 'executable', command: code });
    let count = 0;
    const result = await runOarPmBrain({ harness: 'codex', cwd: root, model: 'fixture-model', context: 'fixture-input-content', system_prompt: 'fixture-system',
      attempt_id: '3e3aa3f8-4fc6-4c5d-b8cb-4cb2008fe3f5', tools: [{ name: 'fixture_read', description: 'fixture no-op', inputSchema: toolInput({}, []), handler: () => { count++; return 'fixture'; } }],
      signal: AbortSignal.timeout(15000), timeout_ms: 4000, env }, ports);
    const trace = readFileSync(join(root, 'trace'), 'utf8');
    expect(count).toBe(0);
    const childPid = Number(readFileSync(pid, 'utf8'));
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
    // Signal zero only checks process existence; never send a termination signal to a guessed PID.
    expect(() => process.kill(childPid, 0)).toThrow();
    return { result, trace };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const posixTest = process.platform === 'win32' ? test.skip : test;
posixTest('actual OAR Codex protocol fake: installation, authenticated MCP list, exact model, turn, exit', async () => {
  const { result, trace } = await exercise();
  expect(result).toMatchObject({ outcome: 'completed', cleanup: 'confirmed', reply: 'fixture settled' });
  expect(trace).toContain('tools listed');
  expect(trace).toContain('turn/start');
}, 45000);
posixTest('actual OAR fixture open model mismatch never submits', async () => {
  const { result, trace } = await exercise({ FIXTURE_MODEL_MISMATCH: '1' });
  expect(result.outcome).not.toBe('completed');
  expect(trace).not.toContain('turn/start');
}, 45000);
posixTest('actual OAR native request is not reported as completed', async () => {
  const { result, trace } = await exercise({ FIXTURE_ASK: '1' });
  expect(result).toMatchObject({ outcome: 'unknown', cleanup: 'confirmed', reason: 'oar_native_request_observed' });
  expect(trace).toContain('turn/start');
}, 45000);

posixTest('a retained native request during open is not ignored or described as a live relay', async () => {
  const { result, trace } = await exercise({ FIXTURE_OPEN_ASK: '1' });
  expect(result).toMatchObject({ outcome: 'unknown', reason: 'oar_native_request_observed' });
  expect(trace).not.toContain('turn/start');
}, 45000);
