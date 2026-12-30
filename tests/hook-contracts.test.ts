import { ROUTES, getRoute, routesForHost } from '../src/cli/hook/route-registry';
import { antigravityEnvironment, antigravityHookMatcher, renderAntigravityHookCommand } from '../src/cli/hook/host-adapter';
import { getHandlerForRoute } from '../src/cli/hook/handler-registry';
import { buildHookEntry, buildManagedHooks } from '../src/cli/installer/managed-entries';
import { isRepoHarnessManagedHookCommand } from '../src/core/adoption/managed-hook-config';
import { SEAT_MAILBOX_KEY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import { describe, test, expect } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

describe("Hook contracts", () => {
  test("route registry binds every public tuple to exactly one typed handler", () => {
    for (const route of ROUTES) {
      expect(ROUTES.filter(({ event, routeId }) => event === route.event && routeId === route.routeId)).toHaveLength(1);
      expect(getHandlerForRoute(route).id).toBe(route.handler);
    }
    expect(existsSync(join(import.meta.dir, "..", "assets/hooks/run-hook.sh"))).toBe(false);
  });

  test("the installed inbox tuple stays and resolves to the inbox handler", () => {
    const route = ROUTES.find(route => route.event === 'UserPromptSubmit' && route.routeId === 'inbox');
    expect(route).toMatchObject({ hosts: ['claude', 'codex', 'pi', 'antigravity'], handler: 'inbox' });
    if (!route) throw new Error('inbox adapter tuple is missing');
    expect(getHandlerForRoute(route).id).toBe('inbox');
  });

  test('Antigravity exposes explicit tuples and matches only the agreed guarded tools', () => {
    expect(routesForHost('antigravity').map(({ event, routeId }) => [event, routeId])).toEqual([
      ['SessionStart', 'default'], ['PreToolUse', 'edit'], ['PreToolUse', 'bash'], ['PreToolUse', 'question'],
      ['PreToolUse', 'seat-tools'], ['UserPromptSubmit', 'inbox'], ['Stop', 'default'],
    ]);
    expect(antigravityHookMatcher('bash')).toBe('run_command');
    expect(antigravityHookMatcher('edit')).toBe('write_file|edit_file');
    expect(antigravityHookMatcher('question')).toBe('ask_question');
    const seatTools = new RegExp(antigravityHookMatcher('seat-tools'), 'u');
    expect(seatTools.test('send_message')).toBe(true);
    expect(seatTools.test('mcp__slack__send_message')).toBe(false);
    expect(seatTools.test('schedule_reminder')).toBe(false);
  });

  test('Antigravity bootstrap retains only the hook environment allowlist', () => {
    const allowed = {
      HOME: '/scratch/home', PATH: '/scratch/bin', TMPDIR: '/scratch/tmp', BUN_INSTALL: '/scratch/bun',
      HOOK_HOST: 'antigravity', HC_SOCKET: '/scratch/hc.sock', HC_SESSION: 'sess-1', HC_TERMINAL_ID: 't1',
      REPO_HARNESS_HOME: '/scratch/rh', REPO_HARNESS_SEAT: 'orchestrator', REPO_HARNESS_SEAT_REPOSITORY: '1',
      REPO_HARNESS_SEAT_TOOLS: 'edit,net,read,shell', REPO_HARNESS_SEAT_EDIT_SCOPE: 'tmp_only',
    };
    expect(antigravityEnvironment({
      ...allowed, HOOK_REPO_ROOT: '/other', HC_SCOPE: 'nope', HERDR_ENV: '1', REPO_HARNESS_DEBUG: '1', AMBIENT_SECRET: 'fake',
    })).toEqual(allowed);
  });

  test('Antigravity renders a managed CMD hook with quoted Windows paths and keeps its POSIX command', () => {
    const bun = 'C:\\Bun Home\\bun.exe';
    const entry = 'C:\\User Tools\\hook-entry.js';
    const command = renderAntigravityHookCommand(bun, entry, 'PreToolUse', 'bash', 'win32');
    expect(command).toBe(String.raw`>NUL echo repo-harness-managed-hook-v1 & set "HOOK_HOST=antigravity" && "${bun}" --no-env-file --config=\\.\nul "${entry}" PreToolUse --route bash`);
    expect(isRepoHarnessManagedHookCommand(command)).toBe(true);
    expect(renderAntigravityHookCommand('/bun home/bun', '/user tools/hook-entry.js', 'PreToolUse', 'bash', 'darwin')).toBe(
      "HOOK_HOST=antigravity exec '/bun home/bun' --no-env-file --config='/dev/null' '/user tools/hook-entry.js' PreToolUse --route bash",
    );
  });

  test('PostToolBatch.mail-hint installs only on Claude with a mailbox-key shell gate and never blocks on error', () => {
    const route = getRoute('PostToolBatch', 'mail-hint');
    expect(route).toMatchObject({ hosts: ['claude'], handler: 'mail-hint', silentOnError: true });
    expect(route?.matcher).toBeUndefined();
    expect(route?.failClosed).toBeUndefined();

    // Malformed payload, former opt-in marker, and missing host all exit 0 silently (never exit 2).
    const repo = mkdtempSync(join(tmpdir(), 'rh-ptb-contract-'));
    const hookEntry = join(import.meta.dir, '..', 'src/cli/hook-entry.ts');
    try {
      const bunInstall = join(repo, 'bun-global');
      const distDir = join(bunInstall, 'install/global/node_modules/repo-harness/dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(distDir, 'hook-entry.js'), '#!/usr/bin/env bun\n', { mode: 0o755 });
      const installEnv: NodeJS.ProcessEnv = { ...process.env, BUN_INSTALL: bunInstall };

      const entry = buildHookEntry(route!, 'claude', installEnv);
      expect(entry.matcher).toBeUndefined();
      expect(entry.hooks).toHaveLength(1);
      const cmd = entry.hooks[0]!.command;
      expect(isRepoHarnessManagedHookCommand(cmd)).toBe(true);
      expect(cmd).toContain(`[ -n "\${${SEAT_MAILBOX_KEY_ENV}:-}" ] || exit 0;`);
      expect(cmd.indexOf(SEAT_MAILBOX_KEY_ENV)).toBeLessThan(cmd.indexOf('git rev-parse'));
      expect(cmd).toEndWith(' PostToolBatch --route mail-hint');

      const codexHooks = buildManagedHooks('codex', installEnv);
      expect(Object.keys(codexHooks)).toEqual(['SessionStart', 'PreToolUse', 'UserPromptSubmit', 'SubagentStart', 'Stop']);
      expect(codexHooks.PostToolBatch).toBeUndefined();

      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      mkdirSync(join(repo, '.ai/harness'), { recursive: true });
      writeFileSync(join(repo, '.ai/harness/workflow-contract.json'), '{}\n');
      const former = spawnSync(process.execPath, [hookEntry, 'PostToolBatch', '--route', 'mail-hint'], {
        cwd: repo, env: { ...process.env, HOOK_HOST: 'claude', HOOK_REPO_ROOT: repo }, input: '{}', encoding: 'utf8',
      });
      expect([former.status, former.stdout, former.stderr]).toEqual([0, '', '']);

      writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
      const badJson = spawnSync(process.execPath, [hookEntry, 'PostToolBatch', '--route', 'mail-hint'], {
        cwd: repo, env: { ...process.env, HOOK_HOST: 'claude', HOOK_REPO_ROOT: repo }, input: '{not json', encoding: 'utf8',
      });
      expect([badJson.status, badJson.stdout, badJson.stderr]).toEqual([0, '', '']);

      const noHostEnv: NodeJS.ProcessEnv = { ...process.env, HOOK_REPO_ROOT: repo };
      delete noHostEnv.HOOK_HOST;
      const missingHost = spawnSync(process.execPath, [hookEntry, 'PostToolBatch', '--route', 'mail-hint'], {
        cwd: repo, env: noHostEnv, input: '{}', encoding: 'utf8',
      });
      expect([missingHost.status, missingHost.stdout, missingHost.stderr]).toEqual([0, '', '']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

});
