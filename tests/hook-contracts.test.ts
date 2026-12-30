import { ROUTES, getRoute, routesForHost } from '../src/cli/hook/route-registry';
import { antigravityEnvironment, antigravityHookMatcher, renderAntigravityHookCommand } from '../src/cli/hook/host-adapter';
import { getHandlerForRoute } from '../src/cli/hook/handler-registry';
import { buildHookCommand, buildHookEntry, buildManagedHooks } from '../src/cli/installer/managed-entries';
import { isRepoHarnessManagedHookCommand } from '../src/core/adoption/managed-hook-config';
import { SEAT_MAILBOX_KEY_ENV } from '../src/core/board/seats-dispatch/seat-reset';
import { describe, test, expect } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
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

  test('seat-only hook routes short-circuit in shell before Git and Bun while safety routes always run', () => {
    const root = mkdtempSync(join(tmpdir(), 'rh-seat-fastpath-'));
    try {
      const bunInstall = join(root, 'bun-global');
      const distDir = join(bunInstall, 'install/global/node_modules/repo-harness/dist');
      const sentinelBin = join(root, 'sentinel-bin');
      const marker = join(root, 'invoked.log');
      const repo = join(root, 'repo');
      mkdirSync(distDir, { recursive: true });
      mkdirSync(sentinelBin, { recursive: true });
      mkdirSync(join(repo, '.ai/harness'), { recursive: true });
      writeFileSync(join(repo, '.ai/harness/policy.json'), '{}\n');
      writeFileSync(join(distDir, 'hook-entry.js'), '#!/usr/bin/env bun\n', { mode: 0o755 });
      const sentinelBun = join(sentinelBin, 'bun');
      writeFileSync(sentinelBun, `#!/bin/sh\necho bun >> ${JSON.stringify(marker)}\nexit 99\n`, { mode: 0o755 });
      const sentinelGit = join(sentinelBin, 'git');
      writeFileSync(sentinelGit, `#!/bin/sh\necho git >> ${JSON.stringify(marker)}\nprintf '%s\\n' ${JSON.stringify(repo)}\n`, { mode: 0o755 });
      const installEnv: NodeJS.ProcessEnv = { ...process.env, BUN_INSTALL: bunInstall };

      const questionWin = renderAntigravityHookCommand('C:\\Bun\\bun.exe', 'C:\\RH\\hook-entry.js', 'PreToolUse', 'question', 'win32');
      expect(questionWin).toStartWith('>NUL echo repo-harness-managed-hook-v1 & (if /I not "%REPO_HARNESS_SEAT%"=="orchestrator" exit /b 0) & set "HOOK_HOST=antigravity" && ');
      const seatToolsWin = renderAntigravityHookCommand('C:\\Bun\\bun.exe', 'C:\\RH\\hook-entry.js', 'PreToolUse', 'seat-tools', 'win32');
      expect(seatToolsWin).toStartWith('>NUL echo repo-harness-managed-hook-v1 & (if not defined REPO_HARNESS_SEAT exit /b 0) & set "HOOK_HOST=antigravity" && ');
      const inboxWin = renderAntigravityHookCommand('C:\\Bun\\bun.exe', 'C:\\RH\\hook-entry.js', 'UserPromptSubmit', 'inbox', 'win32');
      expect(inboxWin).toStartWith('>NUL echo repo-harness-managed-hook-v1 & (if not defined REPO_HARNESS_SEAT if not defined REPO_HARNESS_SEAT_MAILBOX_KEY exit /b 0) & set "HOOK_HOST=antigravity" && ');
      for (const cmd of [questionWin, seatToolsWin, inboxWin]) expect(isRepoHarnessManagedHookCommand(cmd)).toBe(true);

      const questionClaude = buildHookCommand(getRoute('PreToolUse', 'question')!, 'claude', installEnv, 'darwin');
      expect(questionClaude).toStartWith(': repo-harness-managed-hook-v1; [ "${REPO_HARNESS_SEAT-}" = orchestrator ] || exit 0; repo=$(git ');
      const inboxClaude = buildHookCommand(getRoute('UserPromptSubmit', 'inbox')!, 'claude', installEnv, 'darwin');
      expect(inboxClaude).toStartWith(': repo-harness-managed-hook-v1; [ -n "${REPO_HARNESS_SEAT-}${REPO_HARNESS_SEAT_MAILBOX_KEY-}" ] || exit 0; repo=$(git ');
      const inboxCodexPosix = buildHookCommand(getRoute('UserPromptSubmit', 'inbox')!, 'codex', installEnv, 'darwin');
      expect(inboxCodexPosix).toStartWith(': repo-harness-managed-hook-v1; [ -n "${REPO_HARNESS_SEAT-}${REPO_HARNESS_SEAT_MAILBOX_KEY-}" ] || exit 0; repo=$(git ');
      const inboxCodexWin = buildHookCommand(getRoute('UserPromptSubmit', 'inbox')!, 'codex', installEnv, 'win32');
      expect(inboxCodexWin).toStartWith('<# repo-harness-managed-hook-v1 #> if (-not $env:REPO_HARNESS_SEAT -and -not $env:REPO_HARNESS_SEAT_MAILBOX_KEY) { exit 0 }; [Console]::OutputEncoding = ');
      for (const cmd of [questionClaude, inboxClaude, inboxCodexPosix, inboxCodexWin]) expect(isRepoHarnessManagedHookCommand(cmd)).toBe(true);

      for (const route of [
        getRoute('SessionStart', 'default')!,
        getRoute('PreToolUse', 'edit')!,
        getRoute('PreToolUse', 'bash')!,
        getRoute('PreToolUse', 'subagent')!,
        getRoute('SubagentStart', 'context')!,
        getRoute('Stop', 'default')!,
      ]) {
        const hosts = route.hosts ?? ['claude', 'codex'];
        for (const host of hosts.filter(h => h === 'claude' || h === 'codex')) {
          expect(buildHookCommand(route, host, installEnv, 'darwin')).toStartWith(': repo-harness-managed-hook-v1; repo=$(git ');
        }
        if (route.hosts === undefined || route.hosts.includes('antigravity')) {
          expect(renderAntigravityHookCommand(sentinelBun, join(distDir, 'hook-entry.js'), route.event, route.routeId, 'darwin'))
            .toStartWith('HOOK_HOST=antigravity exec ');
        }
      }

      if (process.platform === 'win32') {
        const sentinelEntry = join(root, 'sentinel-entry.js');
        writeFileSync(sentinelEntry, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'bun\\n'); process.exit(99);\n`);
        const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
        const shell = systemRoot ? join(systemRoot, 'System32', 'cmd.exe') : (process.env.COMSPEC || 'cmd.exe');
        const runCmd = (command: string, extraEnv: Record<string, string>) => {
          rmSync(marker, { force: true });
          const env: NodeJS.ProcessEnv = {
            PATH: sentinelBin,
            ...(systemRoot ? { SystemRoot: systemRoot } : {}),
            ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
            USERPROFILE: root,
            TEMP: root,
            TMP: root,
            ...extraEnv,
          };
          const result = spawnSync(shell, ['/d', '/s', '/c', `"${command}"`], {
            cwd: repo, env, encoding: 'utf8', windowsVerbatimArguments: true,
          });
          const calls = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split(/\r?\n/) : [];
          return { result, calls };
        };
        const cmdQuestion = renderAntigravityHookCommand(process.execPath, sentinelEntry, 'PreToolUse', 'question', 'win32');
        const cmdSeatTools = renderAntigravityHookCommand(process.execPath, sentinelEntry, 'PreToolUse', 'seat-tools', 'win32');
        const cmdInbox = renderAntigravityHookCommand(process.execPath, sentinelEntry, 'UserPromptSubmit', 'inbox', 'win32');
        // Unset and empty REPO_HARNESS_SEAT both short-circuit in cmd.exe (Windows treats empty env vars as undefined).
        for (const extraEnv of [{}, { REPO_HARNESS_SEAT: '' }] as readonly Record<string, string>[]) {
          for (const cmd of [cmdQuestion, cmdSeatTools, cmdInbox]) {
            const skipped = runCmd(cmd, extraEnv);
            expect([skipped.result.status, skipped.result.stdout, skipped.result.stderr, skipped.calls]).toEqual([0, '', '', []]);
          }
        }
        const workerQuestion = runCmd(cmdQuestion, { REPO_HARNESS_SEAT: 'worker-neon-high' });
        expect([workerQuestion.result.status, workerQuestion.calls]).toEqual([0, []]);
        for (const cmd of [cmdSeatTools, cmdInbox]) {
          const worker = runCmd(cmd, { REPO_HARNESS_SEAT: 'worker-neon-high' });
          expect([worker.result.status, worker.calls]).toEqual([99, ['bun']]);
        }
        for (const cmd of [cmdQuestion, cmdSeatTools, cmdInbox]) {
          const orch = runCmd(cmd, { REPO_HARNESS_SEAT: 'orchestrator' });
          expect([orch.result.status, orch.calls]).toEqual([99, ['bun']]);
        }
        for (const extraEnv of [{ REPO_HARNESS_SEAT_MAILBOX_KEY: 'test-key' }, { REPO_HARNESS_SEAT: '', REPO_HARNESS_SEAT_MAILBOX_KEY: 'test-key' }] as readonly Record<string, string>[]) {
          const mailbox = runCmd(cmdInbox, extraEnv);
          expect([mailbox.result.status, mailbox.calls]).toEqual([99, ['bun']]);
        }
        return;
      }
      const entry = join(distDir, 'hook-entry.js');
      const runShell = (command: string, extraEnv: Record<string, string>) => {
        rmSync(marker, { force: true });
        const env: NodeJS.ProcessEnv = { PATH: sentinelBin, TMPDIR: root, ...extraEnv };
        const result = spawnSync('/bin/sh', ['-c', command], { cwd: repo, env, encoding: 'utf8' });
        const calls = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [];
        return { result, calls };
      };
      const managedWithSentinel = (route: NonNullable<ReturnType<typeof getRoute>>, host: 'claude' | 'codex') =>
        buildHookCommand(route, host, installEnv, 'darwin')
          .replace(`exec '${realpathSync(process.execPath)}'`, `exec '${sentinelBun}'`);

      const agyQuestion = renderAntigravityHookCommand(sentinelBun, entry, 'PreToolUse', 'question', 'darwin');
      const agySeatTools = renderAntigravityHookCommand(sentinelBun, entry, 'PreToolUse', 'seat-tools', 'darwin');
      const agyInbox = renderAntigravityHookCommand(sentinelBun, entry, 'UserPromptSubmit', 'inbox', 'darwin');
      const claudeQuestion = managedWithSentinel(getRoute('PreToolUse', 'question')!, 'claude');
      const claudeInbox = managedWithSentinel(getRoute('UserPromptSubmit', 'inbox')!, 'claude');
      const codexInbox = managedWithSentinel(getRoute('UserPromptSubmit', 'inbox')!, 'codex');

      for (const cmd of [agyQuestion, agySeatTools, agyInbox, claudeQuestion, claudeInbox, codexInbox]) {
        const skipped = runShell(cmd, {});
        expect([skipped.result.status, skipped.result.stdout, skipped.result.stderr, skipped.calls]).toEqual([0, '', '', []]);
      }
      for (const cmd of [agyQuestion, claudeQuestion]) {
        const worker = runShell(cmd, { REPO_HARNESS_SEAT: 'worker-neon-high' });
        expect([worker.result.status, worker.calls]).toEqual([0, []]);
      }
      for (const [cmd, expectedCalls] of [
        [agyQuestion, ['bun']],
        [agySeatTools, ['bun']],
        [agyInbox, ['bun']],
        [claudeQuestion, ['git', 'bun']],
        [claudeInbox, ['git', 'bun']],
        [codexInbox, ['git', 'bun']],
      ] as const) {
        const orch = runShell(cmd, { REPO_HARNESS_SEAT: 'orchestrator' });
        expect([orch.result.status, orch.calls]).toEqual([99, [...expectedCalls]]);
      }
      const emptySeat = runShell(agySeatTools, { REPO_HARNESS_SEAT: '' });
      expect([emptySeat.result.status, emptySeat.calls]).toEqual([99, ['bun']]);
      for (const [cmd, expectedCalls] of [
        [agyInbox, ['bun']],
        [claudeInbox, ['git', 'bun']],
        [codexInbox, ['git', 'bun']],
      ] as const) {
        const mailbox = runShell(cmd, { REPO_HARNESS_SEAT_MAILBOX_KEY: 'test-key' });
        expect([mailbox.result.status, mailbox.calls]).toEqual([99, [...expectedCalls]]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
