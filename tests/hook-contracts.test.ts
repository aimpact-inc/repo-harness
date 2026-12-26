import { ROUTES, routesForHost } from '../src/cli/hook/route-registry';
import { antigravityEnvironment, antigravityHookMatcher, renderAntigravityHookCommand } from '../src/cli/hook/host-adapter';
import { getHandlerForRoute } from '../src/cli/hook/handler-registry';
import { isRepoHarnessManagedHookCommand } from '../src/core/adoption/managed-hook-config';
import { describe, test, expect } from "bun:test";
import { existsSync } from "fs";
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

});
