import { version as PACKAGE_VERSION } from '../../package.json';
import { installStateFixturePath, pluginSelectionEnv, recordPluginSelection } from '../helpers/install-ownership';
import { afterEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { repoHarnessRepoIdFor } from '../../src/effects/repo-registry';
import type { PluginId } from '../../src/core/skill-surface/plugin-manifest';
import { MODULE_ID, MODULE_DOC, MODULE_NODE, moduleRepository, fixtureYaml, fixtureWrite, fixtureCommit, isNativeExportGitRead } from '../helpers/module-repository';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, watch, lstatSync, renameSync } from 'node:fs';
import { spyOn } from 'bun:test';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { readArchitecture, readHistory } from '../../src/effects/operator/architecture';
import type { ArchctxProcessResult } from '../../src/core/architecture/contracts';
import { ARCHITECTURE_FAILURES } from '../../src/core/operator/architecture';
import { unavailableDevActivitySnapshot } from '../../src/core/dev-activity/decode';
import type { DevActivitySnapshotV2 } from '../../src/core/dev-activity/types';
import { unavailableSetupSnapshot } from '../../src/core/setup/decode';
import { projectSetupSnapshot } from '../../src/core/setup/projection';
import type { SetupSnapshotV4 } from '../../src/core/setup/types';
import { ROUTES } from '../../src/cli/hook/route-registry';
import type { BotAccessSnapshotV1 } from '../../src/core/operator/bot-access';
import type { BotAccessCacheV1 } from '../../src/effects/operator/bot-access';
import { startNotifyCollector } from '../../src/effects/operator/notify-collector';
import { DocsReader } from '../../src/effects/operator/docs-reader';
import type { DocsRepositoryCache } from '../../src/effects/operator/docs-collector';
import type { DocsTreeV1 } from '../../src/core/operator/docs';
import { decodeBoard } from '../../src/core/board/board-snapshot/board';
import { spawnBoardWorker, type BoardDocumentCache, type BoardObserverReads, type BoardParentsCache } from '../../src/effects/operator/board-observer';
import type { BoardWorkerRequest } from '../../src/effects/operator/board-observer-worker';
import board1474 from '../fixtures/board/board-1474.json';
import boardParents from '../fixtures/board/board-parents.json';
import boardSeats from '../fixtures/board/board-seats.json';
import { decodeBoardParents, decodeBoardSeats } from '../../src/core/board/board-snapshot/parents';

import {
  architectureStatus,
  OPERATOR_ROUTES,
  startOperatorServer,
} from '../../src/effects/operator/server';
import { buildOperatorCommand } from '../../src/cli/commands/operator';
import { RENDER_LIBRARY_VERSION } from '../../src/effects/operator/diagram-render';
import { diagram as diagramCommand, parseOperatorServeOptions } from '../../src/cli/commands/operator-actions';
import { decodeArchitectureMapRefusal, projectArchitectureMap, type ArchitectureMapV1, type ArchitecturePullRequestsSource, type ArchitectureTestsSource } from '../../src/core/operator/architecture-map';
import { startArchitectureMapCollector, type ArchitectureMapRepositoryCache } from '../../src/effects/operator/architecture-map-collector';
import { fakeHc } from '../helpers/fake-hc';
import { createServer as createSocketServer, type Socket } from 'node:net';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV } from '../../src/core/board/seats-dispatch/seat-reset';
const SEAT_SANDBOX_ENV = 'REPO_HARNESS_SEAT_SANDBOX';
const SEAT_SANDBOX_POLICY_ENV = 'REPO_HARNESS_SEAT_SANDBOX_POLICY';
import { mailboxServicePaths } from '../../src/effects/board/mailbox-paths';
import { OPERATOR_HOME_BBS_PATH } from '../../src/effects/operator/bbs-home';
import * as conversation from '../../src/effects/operator/conversation';
import { OPERATOR_WRITE_TOKEN_HEADER } from '../../src/effects/operator/write-channel';
import { operatorAuditPath } from '../../src/effects/operator/write-audit';
import { takeSeatMailboxKey } from '../../src/effects/seat-mailbox-key';

const TASK_ID = 'a'.repeat(64);
/** Board GETs read only memory; this cache answers pending to every board read. */
const PENDING_BOARD_CACHE: BoardObserverReads = { seats: () => ({ state: 'pending' }), board: () => ({ state: 'pending' }), parents: () => ({ state: 'pending' }) };
function registryHome(entries: readonly { readonly path: string }[]): {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly ids: readonly string[];
} {
  const home = mkdtempSync(join(tmpdir(), 'repo-harness-operator-registry-'));
  const now = '2026-08-28T00:00:00.000Z';
  const repos = entries.map((entry) => ({
    id: repoHarnessRepoIdFor(entry.path),
    path: entry.path,
    source: 'adopt' as const,
    registeredAt: now,
    lastSeenAt: now,
  }));
  writeFileSync(
    join(home, 'registered-repos.json'),
    `${JSON.stringify({ version: 1, authorizationRevision: 1, repos }, null, 2)}\n`,
  );
  return { env: { REPO_HARNESS_HOME: home }, home, ids: repos.map((repo) => repo.id) };
}

async function waitFor(condition: () => boolean, message: string, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(message);
}

describe('operator serve command and HTTP boundary', () => {
  test('keeps serve options loopback-only and validates bounded collector settings', () => {
    expect(parseOperatorServeOptions({})).toMatchObject({
      host: '127.0.0.1',
      port: 4318,
      max_concurrency: 4,
      timeout_ms: 30_000,
      exit_on_stdin_close: false,
    });
    expect(parseOperatorServeOptions({ host: '::1', port: '0', maxConcurrency: '1', timeoutMs: '1000' })).toMatchObject({
      host: '::1', port: 0, max_concurrency: 1, timeout_ms: 1_000,
    });
    expect(() => parseOperatorServeOptions({ host: '0.0.0.0' })).toThrow('127.0.0.1 or ::1');
    expect(() => parseOperatorServeOptions({ port: '65536' })).toThrow('port');
    expect(() => parseOperatorServeOptions({ timeoutMs: '999' })).toThrow('timeout-ms');
    expect(parseOperatorServeOptions({ exitOnStdinClose: true }).exit_on_stdin_close).toBe(true);
    expect(buildOperatorCommand().name()).toBe('operator');
  });

  test('the operator selection gates operator, worktrees and catch-up and the Operator code load', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-operator-gate-')));
    const homes: string[] = [root];
    try {
      const probe = join(root, 'load-probe.ts');
      // The two setup modules of the operator console, named exactly: `setup-check.ts` is a global-runtime CLI module, not console code.
      writeFileSync(probe, `process.on('exit', () => process.stderr.write(\`operator-modules:\${Object.keys(require.cache).filter(path => /[\\\\/]src[\\\\/](?:effects[\\\\/](?:operator|setup|dev-activity)[\\\\/]|core[\\\\/](?:operator|setup|dev-activity)[\\\\/]|effects[\\\\/]configuration[\\\\/]agents-configuration\\.ts|cli[\\\\/]commands[\\\\/](?:(?:operator|worktrees|catch-up)-actions|architecture-thread|setup-(?:snapshot|check-child))\\.ts)/.test(path)).length}\n\`));
`);
      const cli = new URL('../../src/cli/index.ts', import.meta.url).pathname;
      const selected = (plugins: readonly PluginId[]) => { const env = pluginSelectionEnv(plugins); homes.push(env.HOME!); return env; };
      const call = (env: NodeJS.ProcessEnv, ...args: string[]) => {
        const result = spawnSync(process.execPath, ['--preload', probe, cli, ...args], { cwd: root, encoding: 'utf8', input: '', env: { ...env, REPO_HARNESS_HOME: join(root, 'harness'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
        const lines = result.stderr.split('\n').filter(line => line !== '' && !line.startsWith('operator-modules:'));
        return { status: result.status, stdout: result.stdout, lines, loaded: Number(/operator-modules:(\d+)/.exec(result.stderr)?.[1]) };
      };
      const noState = { ...process.env, HOME: join(root, 'no-state') };
      mkdirSync(noState.HOME, { recursive: true });
      const unreadable = { ...process.env, HOME: join(root, 'unreadable') };
      mkdirSync(join(unreadable.HOME, '.repo-harness'), { recursive: true });
      writeFileSync(installStateFixturePath(unreadable), '{');

      const recordedAll = selected([]);
      recordPluginSelection(recordedAll, ['product'], 'all');

      const blocked: [string, NodeJS.ProcessEnv, string | RegExp][] = [
        ['core only', selected([]), 'rh install --plugins operator'],
        ['other plugin', selected(['product']), 'rh install --plugins operator,product'],
        ['recorded all without the plugin', recordedAll, 'rh update'],
        ['no install state', noState, 'rh install'],
        ['unreadable install state', unreadable, /is not valid JSON/],
      ];
      const commands: [string, string[]][] = [
        ['operator', ['operator', 'serve', '--port', '0']],
        // The operator gate is on the subcommand: `rh worktrees` is core and its lifecycle subcommands need no plugin.
        ['worktrees list', ['worktrees', 'list']],
        ['catch-up', ['catch-up', '--json']],
      ];
      for (const [name, env, expected] of blocked) {
        for (const [command, args] of commands) {
          const result = call(env, ...args);
          const label = `${name}: ${args.join(' ')}`;
          expect(result.status, label).toBe(1);
          expect(result.stdout, label).toBe('');
          expect(result.lines.length, label).toBe(1);
          if (typeof expected === 'string') expect(result.lines[0], label).toBe(`install_plugin_unavailable: rh ${command} needs the operator plugin: the operator plugin is not selected; run: ${expected}`);
          else expect(result.lines[0], label).toMatch(expected);
          expect(result.loaded, label).toBe(0);
        }
      }

      const coreOnly = selected([]);
      for (const args of [['operator', '--help'], ['operator', 'serve', '--help'], ['worktrees', '--help'], ['catch-up', '--help'], ['status', '--json'], ['quota', '--json']]) {
        const result = call(coreOnly, ...args);
        expect(result.status, args.join(' ')).toBe(0);
        expect(result.loaded, args.join(' ')).toBe(0);
      }

      const withPlugin = selected(['operator']);
      const brief = call(withPlugin, 'catch-up', '--json');
      expect(brief.status).toBe(0);
      expect(brief.loaded).toBeGreaterThan(0);
      const status = call(withPlugin, 'status', '--json');
      expect(status.status).toBe(0);
      expect(status.loaded).toBe(0);
    } finally {
      for (const home of homes) rmSync(home, { recursive: true, force: true });
    }
  });

  test('UX-local-human-control-board-v1-P1 serves health and registered repositories without exposing their roots', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-operator-registry-roots-')));
    for (const name of ['beta', 'alpha']) mkdirSync(join(parent, name));
    const registry = registryHome([
      { path: join(parent, 'beta') },
      { path: join(parent, 'alpha') },
      { path: join(parent, 'gone') },
    ]);
    const server = await startOperatorServer({ port: 0, env: registry.env });
    try {
      const health = await fetch(`${server.url}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, service: 'repo-harness-operator', protocol: 4, version: PACKAGE_VERSION });

      const rejectedHost = await fetch(`${server.url}/api/v1/repositories`, {
        headers: { Host: 'attacker.example' },
      });
      expect(rejectedHost.status).toBe(421);
      expect(await rejectedHost.json()).toMatchObject({ error: { code: 'host_not_allowed' } });

      const rejectedOrigin = await fetch(`${server.url}/api/v1/repositories`, {
        headers: { Origin: 'http://attacker.example' },
      });
      expect(rejectedOrigin.status).toBe(403);
      expect(await rejectedOrigin.json()).toMatchObject({ error: { code: 'origin_not_allowed' } });

      const listed = await fetch(`${server.url}/api/v1/repositories`);
      expect(listed.status).toBe(200);
      const text = await listed.text();
      expect(JSON.parse(text)).toEqual({
        protocol: 1, kind: 'operator_repositories', stale_registrations: 1,
        repositories: [
          { repository_id: registry.ids[1], display_name: 'alpha' },
          { repository_id: registry.ids[0], display_name: 'beta' },
        ],
      });
      expect(text).not.toContain(parent);
      const query = await fetch(`${server.url}/api/v1/repositories?repository=${registry.ids[0]}`);
      expect(query.status).toBe(400);
      expect(await query.json()).toMatchObject({ error: { code: 'invalid_request' } });

      const rootRefusal = await fetch(`${server.url}/`);
      expect(rootRefusal.status).toBe(404);
      expect(rootRefusal.headers.get('x-frame-options')).toBe('DENY');
      expect(rootRefusal.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await rootRefusal.json()).toMatchObject({ error: { code: 'not_found' } });
    } finally {
      await server.close();
      for (const path of [parent, registry.home]) rmSync(path, { recursive: true, force: true });
    }
  });

  test('uses the bracketed IPv6 authority for real ::1 health and API requests', async () => {
    let server: Awaited<ReturnType<typeof startOperatorServer>> | undefined;
    try {
      try {
        server = await startOperatorServer({
          host: '::1',
          port: 0,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EAFNOSUPPORT' || code === 'EADDRNOTAVAIL') return;
        throw error;
      }
      const health = await fetch(`${server.url}/healthz`, {
        headers: { Origin: server.url },
      });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, service: 'repo-harness-operator', protocol: 4, version: PACKAGE_VERSION });

      const api = await fetch(`${server.url}/api/v1/dev-activity`, {
        headers: { Host: `[::1]:${server.port}`, Origin: server.url },
      });
      expect(api.status).toBe(200);
      expect(await api.json()).toMatchObject({ projection_version: 'repo-harness.dev-activity.v2' });
    } finally {
      await server?.close();
    }
  });

  test('UX-local-human-control-board-v1-F1 fails closed when the registry is unreadable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'repo-harness-operator-registry-invalid-'));
    // A registry that is not a regular file is unreadable; the refusal names no path.
    mkdirSync(join(home, 'registered-repos.json'));
    const server = await startOperatorServer({ port: 0, env: { REPO_HARNESS_HOME: home } });
    try {
      const response = await fetch(`${server.url}/api/v1/repositories`);
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(JSON.parse(text).error).toMatchObject({ code: 'registry_unavailable', message: 'The repository registry is unreadable.' });
      expect(text).not.toContain(home);
    } finally {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('declares unique operator routes, project metadata read, logical PM and environment chat methods', () => {
    expect(new Set(OPERATOR_ROUTES.map(route => route.id)).size).toBe(OPERATOR_ROUTES.length);
    expect(OPERATOR_ROUTES.filter(route => route.id === 'project_tool_declarations').map(route => [route.method, route.write])).toEqual([['GET', false]]);
    expect(OPERATOR_ROUTES.some(route => route.id === 'tests')).toBe(false);
    expect(OPERATOR_ROUTES.filter(route => route.id.startsWith('pm_')).map(route => [route.id, route.method, route.write])).toEqual([
      ['pm_thread_read', 'POST', false],
      ['pm_input_status', 'POST', false],
      ['pm_approvals_read', 'POST', false],
      ['pm_unknown_preview', 'POST', false],
      ['pm_unknown_status','POST',false],
      ['pm_configuration_read', 'POST', false],
      ['pm_configuration_apply', 'POST', true],
      ['pm_default_brain_read', 'POST', false],
      ['pm_default_brain_apply', 'POST', true],
      ['pm_chat_messages', 'POST', true],
      ['pm_chat_abort', 'POST', true],
      ['pm_unknown_dispose','POST',true],
      ['pm_approval_decide', 'POST', true],
    ]);
    expect(OPERATOR_ROUTES.filter(route => route.id.startsWith('environment_chat')).map(route => [route.id, route.method, route.write])).toEqual([
      ['environment_chat_messages', 'POST', true],
      ['environment_chat_abort', 'POST', true],
      ['environment_chat_history', 'POST', false],
      ['environment_chat', 'GET', false],
    ]);
  });

  test('conversation dispatch requires native POST before reading, closing or focusing and refuses retired feedback', async () => {
    // Run the real request listener without opening a socket or reaching a host service.
    let http!: Server;
    using listen = spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
      http = this;
      http.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 4318 });
      this.emit('listening');
      return this;
    });
    const access = mock((): never => { throw new Error('Unexpected conversation service access'); });
    const dismiss = mock(async (_id: string) => {});
    using service = spyOn(conversation, 'createOperatorConversation').mockReturnValue({
      read: access, observe: access, dismiss, prepare: access, prepareShellOpen: access, prepareShellEnd: access, close: async () => {},
    });
    const home = mkdtempSync(join(tmpdir(), 'rh-operator-dispatch-'));
    const env = { HOME: home, REPO_HARNESS_HOME: join(home, 'rh') };
    const server = await startOperatorServer({ env, board_cache: PENDING_BOARD_CACHE });
    try {
      expect(service).toHaveBeenCalledTimes(1);
      const selection = { repository_id: 'repo_aa00112233445566' };
      const target = { ...selection, binding: 'binding_' + 'a'.repeat(64), request_id: randomUUID() };
      const body = 'private synthetic feedback';
      const origin = 'http://foreign.invalid';
      const native = { [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token };
      const dispatch = async (action: string, fields: object, method: string, headers: Record<string, string>) => {
        const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(fields))]), {
          method, url: '/api/v1/conversation/' + action, socket: { localPort: server.port },
          headers: { host: new URL(server.url).host, 'content-type': 'application/json', ...headers },
        });
        const reply = Promise.withResolvers<string>();
        let status = 0;
        let sent: Record<string, string> = {};
        const response = Object.assign(new EventEmitter(), {
          writeHead(code: number, values: Record<string, string>) { status = code; sent = values; },
          end(text = '') { reply.resolve(text); },
        });
        http.emit('request', request as unknown as IncomingMessage, response as unknown as ServerResponse);
        const content = await reply.promise;
        return { status, sent, content };
      };
      using log = spyOn(process.stderr, 'write').mockReturnValue(true);
      const replies = [];
      for (const [action, fields] of Object.entries({
        read: { ...selection, mode: 'open' }, close: selection, focus: target,
      })) {
        for (const [method, headers, status, code] of [
          ['GET', native, 405, 'method_not_allowed'],
          ['HEAD', native, 405, 'method_not_allowed'],
          ['POST', {}, 403, 'write_token_invalid'],
          ['POST', { [OPERATOR_WRITE_TOKEN_HEADER]: 'invalid-native-token' }, 403, 'write_token_invalid'],
          ['POST', { ...native, origin }, 403, 'origin_not_allowed'],
          ['POST', { ...native, origin: server.url }, 403, 'origin_not_allowed'],
          ['POST', { ...native, 'sec-fetch-site': 'same-origin' }, 403, 'origin_not_allowed'],
        ] as const) {
          const reply = await dispatch(action, fields, method, headers);
          replies.push(reply);
          expect(reply.status, `${method} ${action} ${code}`).toBe(status);
          expect(reply.sent['Cache-Control']).toBe('no-store');
          if (status === 405) expect(reply.sent.Allow).toBe('POST');
          if (method === 'HEAD') expect(reply.content).toBe('');
          else expect(JSON.parse(reply.content)).toMatchObject({ error: { code } });
        }
      }
      // The old endpoint is no longer registered. GET/HEAD report a missing
      // route; POST follows the same generic refusal as all unregistered writes.
      for (const [method, status, code] of [
        ['GET', 404, 'not_found'],
        ['HEAD', 404, 'not_found'],
        ['POST', 405, 'method_not_allowed'],
      ] as const) {
        const reply = await dispatch('feedback', { ...target, body }, method, native);
        replies.push(reply);
        expect(reply.status, `${method} retired feedback`).toBe(status);
        expect(reply.sent['Cache-Control']).toBe('no-store');
        if (method === 'POST') expect(reply.sent.Allow).toBe('GET, HEAD');
        if (method === 'HEAD') expect(reply.content).toBe('');
        else expect(JSON.parse(reply.content)).toMatchObject({ error: { code } });
      }
      expect(access).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();
      expect(existsSync(operatorAuditPath(env))).toBe(false);
      const output = JSON.stringify([replies, log.mock.calls]);
      for (const value of [...Object.values(target), body, server.write_token, 'invalid-native-token', origin, home]) {
        expect(output).not.toContain(value);
      }
      expect((await dispatch('close', selection, 'POST', native)).status).toBe(200);
      expect(dismiss).toHaveBeenCalledWith(selection.repository_id);
    } finally {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('refuses retired diagrams and allows only the supported environment chat methods', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rh-operator-chat-'));
    const server = await startOperatorServer({ port: 0, env: { HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness') } });
    try {
      const diagram = `${server.url}/api/v1/docs/diagrams/${'a'.repeat(64)}`;
      for (const path of [diagram, `${diagram}/image`]) expect((await fetch(path)).status).toBe(404);
      const sessionId = randomUUID();
      const view = await fetch(`${server.url}/api/v1/environment/chat/${sessionId}`);
      expect([view.status, ((await view.json()) as { error: { code: string } }).error.code]).toEqual([404, 'session_not_found']);
      expect((await fetch(`${server.url}/api/v1/environment/chat/${sessionId}?x=1`)).status).toBe(400);
      expect((await fetch(`${server.url}/api/v1/environment/chat/messages`)).status).toBe(405);
      expect((await fetch(`${server.url}/api/v1/environment/chat/${sessionId}/abort`)).status).toBe(405);
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        expect((await fetch(`${server.url}/api/v1/environment/chat/messages`, { method, body: '{}' })).status).toBe(405);
      }
      const crossOrigin = await fetch(`${server.url}/api/v1/environment/chat/messages`, { method: 'POST', headers: { Origin: 'http://attacker.example', 'Content-Type': 'application/json' }, body: '{}' });
      expect(crossOrigin.status).toBe(403);
      // A served view never creates chat state; only a sent message does.
      expect(existsSync(join(home, '.repo-harness', 'operator', 'environment-chat'))).toBe(false);
    } finally {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('rejects every browser write method on all read routes and the retired message route', async () => {
    let reads = 0;
    const server = await startOperatorServer({
      port: 0,
      read_dev_activity: () => { reads++; return unavailableDevActivitySnapshot(); },
    });
    try {
      const paths = ['/', '/healthz', '/api/v1/repositories', '/api/v1/dev-activity', '/api/v1/setup', `/api/v1/environment/chat/${randomUUID()}`,
        ...['context', 'activity', 'diff', 'messages'].map(route => `/api/v1/fleet/tasks/repo-a/${TASK_ID}/${route}`)];
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const path of paths) {
          const crossOrigin = await fetch(server.url + path, { method, headers: { Origin: 'http://attacker.example' }, body: 'ignored' });
          expect(crossOrigin.status).toBe(403);
          expect(await crossOrigin.json()).toMatchObject({ error: { code: 'origin_not_allowed' } });
          for (const headers of [new Headers(), new Headers({ Origin: server.url }), new Headers({ Origin: server.url, 'Sec-Fetch-Site': 'same-origin' })]) {
            const response = await fetch(server.url + path, { method, headers, body: 'ignored' });
            expect(response.status).toBe(405);
            expect(response.headers.get('allow')).toBe('GET, HEAD');
            expect(await response.json()).toMatchObject({ error: { code: 'method_not_allowed' } });
          }
        }
      }
      expect(reads).toBe(0);
      const retired = await fetch(`${server.url}/api/v1/fleet/tasks/repo-a/${TASK_ID}/messages`);
      expect(retired.status).toBe(404);
      expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
      expect((await fetch(`${server.url}/api/v1/dev-activity`)).status).toBe(200);
      expect(reads).toBe(1);
    } finally { await server.close(); }
  });

  test('serves only the Dev Activity cache on GET and starts the collector only on request', async () => {
    let reads = 0;
    const ready: DevActivitySnapshotV2 = { ...unavailableDevActivitySnapshot(), status: 'ready', collected_at: '2026-10-10T00:00:00.000Z', unreadable_registrations: 3 };
    let current: unknown = ready;
    const server = await startOperatorServer({ port: 0, read_dev_activity: () => { reads++; return current as DevActivitySnapshotV2; } });
    try {
      const response = await fetch(`${server.url}/api/v1/dev-activity`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(ready);
      const head = await fetch(`${server.url}/api/v1/dev-activity`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
      const query = await fetch(`${server.url}/api/v1/dev-activity?repo=repo_0123456789abcdef`);
      expect(query.status).toBe(400);
      expect(reads).toBe(2);
      current = { ...ready, collected_at: '/Users/someone' };
      expect(await (await fetch(`${server.url}/api/v1/dev-activity`)).json()).toEqual(unavailableDevActivitySnapshot());
    } finally { await server.close(); }

    const home = mkdtempSync(join(tmpdir(), 'repo-harness-operator-dev-activity-'));
    const collecting = await startOperatorServer({ port: 0, dev_activity_collector: true,
      env: { ...process.env, REPO_HARNESS_HOME: home, REPO_HARNESS_PIPELINES_DB: join(home, 'none.db') } });
    try {
      let body: DevActivitySnapshotV2 = unavailableDevActivitySnapshot();
      for (let attempt = 0; attempt < 100 && body.status === 'unavailable'; attempt++) {
        body = await (await fetch(`${collecting.url}/api/v1/dev-activity`)).json() as DevActivitySnapshotV2;
        if (body.status === 'unavailable') await Bun.sleep(20);
      }
      expect(body).toMatchObject({ status: 'ready', repositories: [], items: [], attention: [], unreadable_registrations: 0 });
      expect(body.collected_at).not.toBeNull();
    } finally {
      await collecting.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('serves only the setup cache on GET and never runs setup check on the request path', async () => {
    let reads = 0;
    const ready: SetupSnapshotV4 = projectSetupSnapshot({
      collected_at: '2026-10-10T00:00:00.000Z', setup_status: 'ok', summary: { ok: 1, warn: 0, fail: 0, na: 0, needs_agent: 0 },
      checks: [], check_commands: new Map(), adapters: [], cli_versions: {}, skill_rows: [], skill_catalog: null, skill_roots: [], native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null }, install_selection: null,
      routes: ROUTES, hook_usage: null,
    });
    let current: unknown = ready;
    const spawnSpy = spyOn(childProcess, 'spawn');
    const spawnSyncSpy = spyOn(childProcess, 'spawnSync');
    const server = await startOperatorServer({ port: 0, read_setup: () => { reads++; return current as SetupSnapshotV4; } });
    try {
      const response = await fetch(`${server.url}/api/v1/setup`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(ready);
      const head = await fetch(`${server.url}/api/v1/setup`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');
      expect((await fetch(`${server.url}/api/v1/setup?host=codex`)).status).toBe(400);
      expect(reads).toBe(2);
      current = { ...ready, checks: [{ id: 'x', status: 'warn', title: 't', detail: 'at /Users/someone', command: null }] };
      expect(await (await fetch(`${server.url}/api/v1/setup`)).json()).toEqual(unavailableSetupSnapshot('setup_check_invalid'));
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(spawnSyncSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
      spawnSyncSpy.mockRestore();
      await server.close();
    }

    // The serve collector answers from its cache at once: the first run is still pending.
    const home = mkdtempSync(join(tmpdir(), 'repo-harness-operator-setup-'));
    const collecting = await startOperatorServer({ port: 0, setup_collector: true,
      env: { PATH: process.env.PATH, HOME: home } });
    try {
      const started = Date.now();
      expect(await (await fetch(`${collecting.url}/api/v1/setup`)).json()).toEqual(unavailableSetupSnapshot('collection_pending'));
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await collecting.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('serves only the Bot access cache on GET, with typed unavailable states', async () => {
    const bots: BotAccessSnapshotV1 = {
      protocol: 2, kind: 'operator_bot_access', observed_at: '2026-10-27T00:00:00.000Z',
      hc: { state: 'unavailable', reason: 'hc_unreachable' },
      notify: { state: 'unavailable', reason: 'notify_session_missing' },
    };
    let botCache: BotAccessCacheV1 = { state: 'pending' };
    let reads = 0;
    const spawnSpy = spyOn(childProcess, 'spawn');
    const spawnSyncSpy = spyOn(childProcess, 'spawnSync');
    const execFileSpy = spyOn(childProcess, 'execFile');
    const server = await startOperatorServer({ port: 0, read_bot_access: () => { reads++; return botCache; } });
    const get = (path: string, init?: RequestInit) => fetch(`${server.url}${path}`, init);
    try {
      const pending = await get('/api/v1/bot-access');
      expect(pending.status).toBe(503);
      expect(await pending.json()).toEqual({ error: { code: 'bot_access_pending', message: expect.any(String), next_action: expect.any(String) } });
      botCache = { state: 'failed', reason: 'bot_access_failed' };
      const failed = await get('/api/v1/bot-access');
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: { code: 'bot_access_unavailable', message: expect.any(String), next_action: expect.any(String) } });
      botCache = { state: 'ok', snapshot: bots };
      const ready = await get('/api/v1/bot-access');
      expect(ready.status).toBe(200);
      expect(ready.headers.get('cache-control')).toBe('no-store');
      expect(await ready.json()).toEqual(bots);
      botCache = { state: 'ok', snapshot: { ...bots, hc: { state: 'ok', version: { state: 'ok', value: { state: 'aligned', expected: { min_version: '0.1.17' }, actual: { version: '0.1.17' } } },
        herdr_app: { state: 'not_pinned' }, terminals: { state: 'ok', value: [{ address: 't12', name: '/Users/someone/repo', status: 'idle' }] } } } };
      const invalid = await get('/api/v1/bot-access');
      expect(invalid.status).toBe(503);
      const invalidText = await invalid.text();
      expect(JSON.parse(invalidText)).toMatchObject({ error: { code: 'bot_access_invalid' } });
      expect(invalidText).not.toContain('/Users/');

      const path = '/api/v1/bot-access';
      const head = await get(path, { method: 'HEAD' });
      expect(head.status).toBe(503);
      expect(await head.text()).toBe('');
      expect((await get(`${path}?repo=x`)).status).toBe(400);
      expect((await get(path, { headers: { Host: 'foreign.invalid' } })).status).toBe(421);
      expect((await get(path, { headers: { Origin: 'http://foreign.invalid' } })).status).toBe(403);
      for (const site of ['cross-site', 'same-site']) expect((await get(path, { headers: { 'Sec-Fetch-Site': site } })).status).toBe(403);
      expect((await get(path, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);

      // The CLI inventory, rules, notify status, Bot reviews, worktree and architecture review prompt routes are gone: a GET is a missing API route and a POST is refused.
      for (const removed of ['/api/v1/cli-inventory', '/api/v1/repositories/repo-a/rules', '/api/v1/notify/status', '/api/v1/bot-reviews',
        '/api/v1/worktrees', `/api/v1/worktrees/cleanup/investigation/${'a'.repeat(32)}`,
        '/api/v1/repositories/repo-a/architecture/modules/capability.core.a/review-prompt?shard=1']) {
        const missing = await get(removed);
        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({ error: { code: 'not_found' } });
      }
      for (const removed of ['/api/v1/repositories/repo-a/rules/promotions', '/api/v1/repositories/repo-a/rules/promotions/reconcile',
        '/api/v1/worktrees/cleanup', '/api/v1/worktrees/cleanup/plan', '/api/v1/worktrees/cleanup/execute', '/api/v1/worktrees/cleanup/investigation']) {
        expect((await get(removed, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
      }
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(spawnSyncSpy).not.toHaveBeenCalled();
      expect(execFileSpy).not.toHaveBeenCalled();
      // One read per GET and HEAD of the Bot access route above, including the bot_access_unavailable case.
      expect(reads).toBe(5);
    } finally {
      spawnSpy.mockRestore();
      spawnSyncSpy.mockRestore();
      execFileSpy.mockRestore();
      await server.close();
    }

    // Without a collector the route reports pending, never empty data.
    const bare = await startOperatorServer({ port: 0 });
    try {
      expect(await (await fetch(`${bare.url}/api/v1/bot-access`)).json()).toMatchObject({ error: { code: 'bot_access_pending' } });
    } finally { await bare.close(); }

    // The serve notify collector, whose cache Bot access reads, takes the session only from the install record:
    // HERDR_SESSION in the server environment neither fails it at start nor stands in for a missing record.
    const home = mkdtempSync(join(tmpdir(), 'rh-serve-notify-session-'));
    const notify = startNotifyCollector({ env: { ...process.env, REPO_HARNESS_HOME: home, HERDR_SESSION: 'pane-session' } });
    try {
      await notify.settled();
      expect(notify.read()).toEqual({ state: 'unavailable', reason: 'notify_session_missing' });
    } finally { await notify.close(); rmSync(home, { recursive: true, force: true }); }
  });

  test('returns 404 not_found for the retired standalone repository tests route without reading the tests cache', async () => {
    let reads = 0;
    const server = await startOperatorServer({
      port: 0,
      read_tests: () => { reads++; return { state: 'unavailable', reason: 'tests_pending' }; },
    });
    const get = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, init);
    try {
      const path = '/api/v1/repositories/repo-a/tests';
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
      const head = await get(path, { method: 'HEAD' });
      expect(head.status).toBe(404);
      expect(await head.text()).toBe('');
      expect((await get(path, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
      expect(reads).toBe(0);
    } finally {
      await server.close();
    }
  });

  test('board route needs one parent, answers the cached board with its ETag and maps each cached refusal and board_pending', async () => {
    const board = decodeBoard(board1474);
    let cache: BoardDocumentCache = { state: 'ready', value: board, etag: '"v1"' };
    const reads: (readonly [string, number])[] = [];
    const server = await startOperatorServer({ port: 0, board_cache: { ...PENDING_BOARD_CACHE, board: (id, parent) => { reads.push([id, parent]); return cache; } } });
    const get = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, init);
    const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
    const path = '/api/v1/repositories/repo-a/board';
    try {
      for (const query of ['', '?parent=0', '?parent=x', '?parent=1474&parent=1475', '?parent=1474&run=1']) {
        const response = await get(`${path}${query}`);
        expect([response.status, await code(response)]).toEqual([400, 'board_parent_invalid']);
      }
      expect(reads).toHaveLength(0);
      const ready = await get(`${path}?parent=1474`);
      expect([ready.status, ready.headers.get('etag'), await ready.json()]).toEqual([200, '"v1"', board]);
      expect(reads[0]).toEqual(['repo-a', 1474]);
      expect((await get(`${path}?parent=1474`, { headers: { 'If-None-Match': '"v1"' } })).status).toBe(304);
      for (const [failure, status] of [['repository_not_found', 404], ['registry_unavailable', 503], ['board_collect_failed', 503], ['board_timeout', 504], ['board_invalid', 503]] as const) {
        cache = { state: 'unavailable', reason: failure };
        const response = await get(`${path}?parent=1474`);
        expect([response.status, await code(response)]).toEqual([status, failure]);
      }
      cache = { state: 'pending' };
      const pending = await get(`${path}?parent=1474`);
      expect([pending.status, await code(pending)]).toEqual([503, 'board_pending']);
      const head = await get(`${path}?parent=1474`, { method: 'HEAD' });
      expect([head.status, head.headers.get('allow')]).toEqual([405, 'GET']);
      expect((await get(`${path}?parent=1474`, { headers: { Host: 'foreign.invalid' } })).status).toBe(421);
      expect((await get(`${path}?parent=1474`, { headers: { Origin: 'http://foreign.invalid' } })).status).toBe(403);
      expect((await get(`${path}?parent=1474`, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
      // One cache read per admitted GET; HEAD, the Host and Origin refusals and POST read none.
      expect(reads).toHaveLength(8);
    } finally {
      await server.close();
    }
  });

  test('board parents route takes no query, answers the cached list with its ETag and maps each cached refusal and parents_pending', async () => {
    const list = decodeBoardParents(boardParents);
    let cache: BoardParentsCache = { state: 'ready', value: list, etag: '"p1"' };
    const reads: string[] = [];
    const server = await startOperatorServer({ port: 0, board_cache: { ...PENDING_BOARD_CACHE, seats: () => ({ state: 'ready', value: decodeBoardSeats(boardSeats) }),
      parents: (id) => { reads.push(id); return cache; } } });
    const get = (path: string, init: RequestInit = {}) => fetch(`${server.url}${path}`, init);
    const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
    const path = '/api/v1/repositories/repo-a/board/parents';
    try {
      expect([(await get(`${path}?all=1`)).status, reads]).toEqual([400, []]);
      const ready = await get(path);
      expect([ready.status, ready.headers.get('etag'), await ready.json()]).toEqual([200, '"p1"', list]);
      expect(reads[0]).toBe('repo-a');
      expect((await get(path, { headers: { 'If-None-Match': '"p1"' } })).status).toBe(304);
      for (const [failure, status] of [['repository_not_found', 404], ['parents_github_failed', 503], ['parents_timeout', 504], ['parents_invalid', 503]] as const) {
        cache = { state: 'unavailable', reason: failure };
        const response = await get(path);
        expect([response.status, await code(response)]).toEqual([status, failure]);
      }
      cache = { state: 'pending' };
      const pending = await get(path);
      expect([pending.status, await code(pending)]).toEqual([503, 'parents_pending']);
      const head = await get(path, { method: 'HEAD' });
      expect([head.status, head.headers.get('allow')]).toEqual([405, 'GET']);
      const seats = await get('/api/v1/repositories/repo-a/board/seats');
      expect([seats.status, await seats.json()]).toEqual([200, boardSeats]);
      expect((await get('/api/v1/repositories/repo-a/board/seats?parent=1474')).status).toBe(400);
      expect(reads).toHaveLength(7);
    } finally {
      await server.close();
    }
  });

  test('board worker runs gh in the registered repository, without its bunfig, .env or a GH_REPO override', async () => {
    const repository = mkdtempSync(join(tmpdir(), 'repo-harness-board-'));
    const scratch = mkdtempSync(join(tmpdir(), 'repo-harness-board-gh-'));
    expect(spawnSync('git', ['init', '-q'], { cwd: repository }).status).toBe(0);
    // The registered repository tries to run code and to choose gh; the operator environment names another repository.
    const marker = join(scratch, 'preload-ran');
    writeFileSync(join(repository, 'preload.ts'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    writeFileSync(join(repository, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    const repositoryGh = join(scratch, 'repository-gh');
    writeFileSync(repositoryGh, `#!/bin/sh\necho repository-gh >> ${JSON.stringify(join(scratch, 'calls'))}\nexit 1\n`);
    writeFileSync(join(repository, '.env'), `REPO_HARNESS_GH_BIN=${repositoryGh}\n`);
    const operatorGh = join(scratch, 'operator-gh');
    writeFileSync(operatorGh, `#!/bin/sh\necho "operator-gh GH_REPO=$GH_REPO GIT_DIR=$GIT_DIR" >> ${JSON.stringify(join(scratch, 'calls'))}\nexit 1\n`);
    chmodSync(repositoryGh, 0o755);
    chmodSync(operatorGh, 0o755);
    const env = { ...process.env, REPO_HARNESS_GH_BIN: operatorGh, GH_REPO: 'other/repo', GIT_DIR: join(scratch, 'other.git') };
    const worker = spawnBoardWorker(env);
    const exited = new Promise(resolve => worker.once('close', resolve));
    const lines = createInterface({ input: worker.stdout! });
    const ask = (request: BoardWorkerRequest) => {
      const answer = new Promise(resolve => lines.once('line', line => resolve(JSON.parse(line))));
      worker.stdin!.write(`${JSON.stringify(request)}\n`);
      return answer;
    };
    try {
      // `gh repo view` fails, so the board read ends in BoardCollectError.
      expect(await ask({ id: 1, kind: 'board', repo_root: repository, parent: 1474, key: 'repo-a#1474' })).toEqual({ id: 1, ok: false, code: 'board_collect_failed' });
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(scratch, 'calls'), 'utf8')).toBe('operator-gh GH_REPO= GIT_DIR=\n');
      // The parent list read runs the same way; its failed GitHub read keeps its own code.
      expect(await ask({ id: 2, kind: 'parents', repo_root: repository })).toEqual({ id: 2, ok: false, code: 'parents_github_failed' });
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(scratch, 'calls'), 'utf8')).toBe('operator-gh GH_REPO= GIT_DIR=\n'.repeat(2));
    } finally {
      worker.stdin!.end();
      await exited;
      rmSync(repository, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);




  test('serves the docs tree from the cache and a file from the resident reader, with typed refusals', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-operator-docs-')));
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const gitIn = (...args: string[]) => spawnSync('git', args, { cwd: root, env: gitEnv, encoding: 'utf8' }).stdout.trim();
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/guide.md'), '# Guide\n');
    mkdirSync(join(root, 'docs/adr'));
    writeFileSync(join(root, 'docs/adr/ADR-0001-example.md'), [
      '---', 'schemaVersion: archcontext.adr/v1', 'title: "A: B" # display title',
      'decidedAt: 2026-12-13 # decision date', 'appliesTo: [capability.organization.board] # module', '---',
    ].join('\n'));
    writeFileSync(join(root, '.env'), 'TOKEN=secret\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/private.ts'), 'private source\n');
    symlinkSync('../.env', join(root, 'docs/env.md'));
    symlinkSync('../.git/config', join(root, 'docs/git.md'));
    symlinkSync('../src', join(root, 'docs/source'));
    gitIn('init', '-q', '-b', 'main'); gitIn('add', 'docs'); gitIn('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'seed');
    gitIn('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const commit = gitIn('rev-parse', 'HEAD');
    const reader = new DocsReader({ root, ref: 'refs/remotes/origin/main', env: gitEnv });
    reader.start();
    const listing = await reader.refresh();
    const tree: DocsTreeV1 = { protocol: 1, kind: 'operator_docs_tree', repository_id: 'repo-a', ref: 'refs/remotes/origin/main', commit,
      collected_at: '2026-10-27T00:00:00.000Z', files: listing.files };
    let pending: DocsRepositoryCache | null = null;
    const hung = { file: () => new Promise(() => {}) } as unknown as DocsReader;
    const read_docs = (id: string): DocsRepositoryCache => pending ?? (id === 'repo-a' ? { state: 'ready', tree, reader }
      : id === 'repo-b' ? { state: 'unavailable', reason: 'default_branch_unknown' }
        : id === 'repo-ref' ? { state: 'unavailable', reason: 'ref_invalid' }
        : id === 'repo-hung' ? { state: 'ready', tree: { ...tree, repository_id: 'repo-hung' }, reader: hung }
          : { state: 'unavailable', reason: 'repository_not_found' });
    const spawnSpy = spyOn(childProcess, 'spawn');
    const execFileSpy = spyOn(childProcess, 'execFile');
    const server = await startOperatorServer({ port: 0, max_concurrency: 1, timeout_ms: 1_000, read_docs });
    const get = (path: string, init?: RequestInit) => fetch(`${server.url}${path}`, init);
    const file = (repo: string, query: string, init?: RequestInit) => get(`/api/v1/repositories/${repo}/docs/file?${query}`, init);
    const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
    try {
      const treeResponse = await get('/api/v1/repositories/repo-a/docs/tree');
      expect(treeResponse.status).toBe(200);
      expect(await treeResponse.json()).toEqual(tree);
      expect(tree.files.map(entry => entry.path)).toEqual(['docs/adr/ADR-0001-example.md', 'docs/guide.md']);
      const decision = await file('repo-a', 'path=docs/adr/ADR-0001-example.md');
      expect((await decision.json()).adr).toEqual({ title: 'A: B', decidedAt: '2026-12-13', appliesTo: ['capability.organization.board'] });
      const ok = await file('repo-a', 'path=docs/guide.md');
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ protocol: 2, kind: 'operator_docs_file', adr: null, repository_id: 'repo-a', ref: 'refs/remotes/origin/main', commit,
        committed_at: new Date(gitIn('log', '-1', '--format=%cI', commit)).toISOString(), path: 'docs/guide.md', size: 8, sha256: createHash('sha256').update('# Guide\n').digest('hex'), text: '# Guide\n',
        lines: [{ number: 1, text: '# Guide\n' }], worktree_differs: false });
      const head = await file('repo-a', 'path=docs/guide.md', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe('');

      for (const [query, status, expected] of [
        ['path=.env', 403, 'path_denied'], ['path=docs/.env', 403, 'path_denied'], ['path=docs/../.env', 400, 'path_invalid'],
        ['path=.git/config', 403, 'path_denied'], ['path=docs/.git/config', 403, 'path_denied'], ['path=docs/.GIT/config', 403, 'path_denied'],
        ['path=src/private.ts', 403, 'path_denied'], ['path=docs/env.md', 403, 'path_escape'], ['path=docs/git.md', 403, 'path_escape'],
        ['path=docs/source/private.ts', 403, 'path_escape'], ['path=docs%2F..%2F.env', 400, 'path_invalid'],
        ['path=' + encodeURIComponent(join(root, 'docs/guide.md')), 400, 'path_invalid'], ['path=docs/none.md', 404, 'not_found'],
        ['', 400, 'invalid_request'], ['path=docs/guide.md&path=docs/guide.md', 400, 'invalid_request'], ['path=docs/guide.md&ref=main', 400, 'invalid_request'],
      ] as const) {
        const response = await file('repo-a', query);
        expect([query, response.status]).toEqual([query, status]);
        const text = await response.text();
        expect(JSON.parse(text).error.code).toBe(expected);
        expect(text).not.toContain(root);
      }
      expect((await get('/api/v1/repositories/repo-a/docs/tree?ref=main')).status).toBe(400);
      const missing = await get('/api/v1/repositories/repo-x/docs/tree');
      expect([missing.status, await code(missing)]).toEqual([404, 'repository_not_found']);
      const branch = await file('repo-b', 'path=docs/guide.md');
      expect([branch.status, await code(branch)]).toEqual([503, 'default_branch_unknown']);
      // Either name can make the ref unsafe; the next action names both and says renaming fixes only the remote.
      const ref = (await (await get('/api/v1/repositories/repo-ref/docs/tree')).json()) as { error: { code: string; next_action: string } };
      expect(ref.error.code).toBe('ref_invalid');
      for (const words of ['remote', 'default branch name', 'fixes only a remote name']) expect(ref.error.next_action).toContain(words);

      // One read in flight fills the cap; it times out, and a client that leaves frees its slot.
      const slow = file('repo-hung', 'path=docs/guide.md');
      await Bun.sleep(50);
      const busy = await file('repo-a', 'path=docs/guide.md');
      expect([busy.status, await code(busy)]).toEqual([503, 'docs_busy']);
      const late = await slow;
      expect([late.status, await code(late)]).toEqual([504, 'docs_timeout']);
      const leaving = new AbortController();
      const abandoned = file('repo-hung', 'path=docs/guide.md', { signal: leaving.signal }).catch(() => null);
      await Bun.sleep(50);
      leaving.abort();
      await abandoned;
      await Bun.sleep(50);
      expect((await file('repo-a', 'path=docs/guide.md')).status).toBe(200);

      for (const path of ['/api/v1/repositories/repo-a/docs/tree', '/api/v1/repositories/repo-a/docs/file?path=docs/guide.md']) {
        expect((await get(path, { headers: { Host: 'foreign.invalid' } })).status).toBe(421);
        expect((await get(path, { headers: { Origin: 'http://foreign.invalid' } })).status).toBe(403);
        for (const site of ['cross-site', 'same-site']) expect((await get(path, { headers: { 'Sec-Fetch-Site': site } })).status).toBe(403);
        expect((await get(path, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
      }
      pending = { state: 'unavailable', reason: 'docs_pending' };
      const notYet = await get('/api/v1/repositories/repo-a/docs/tree');
      expect([notYet.status, await code(notYet)]).toEqual([503, 'docs_pending']);
      // The resident process already ran: no GET started a process.
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(execFileSpy).not.toHaveBeenCalled();
    } finally {
      spawnSpy.mockRestore();
      execFileSpy.mockRestore();
      await server.close();
      reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns JSON 404 for unknown API and non-API paths and pins refusal headers', async () => {
    const server = await startOperatorServer({
      port: 0,
    });
    try {
      for (const variant of ['/API/v1/dev-activity', '/Api/v1/repository/repo-write/snapshot', '/API', '/']) {
        const response = await fetch(`${server.url}${variant}`, { headers: { Accept: 'text/html' } });
        expect(response.status).toBe(404);
        expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
        expect(await response.json()).toMatchObject({ error: { code: 'not_found' } });
      }

      const options = await fetch(`${server.url}/api/v1/dev-activity`, { method: 'OPTIONS' });
      expect(options.status).toBe(405);
      expect(options.headers.get('allow')).toBe('GET, HEAD');
      expect(options.headers.get('content-security-policy')).toBeNull();
      expect(await options.json()).toMatchObject({ error: { code: 'method_not_allowed' } });
    } finally {
      await server.close();
    }
  });

  test('logs one stderr line per refusal without the body, headers, or Origin', async () => {
    const server = await startOperatorServer({ port: 0 });
    const path = `/api/v1/fleet/tasks/repo-write/${TASK_ID}/messages`;
    const url = server.url + path;
    const captured: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    try {
      process.stderr.write = ((chunk: unknown) => {
        captured.push(typeof chunk === 'string' ? chunk : String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        const refused = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', Origin: server.url, 'Sec-Fetch-Site': 'same-origin' },
          body: 'confidential-operator-body',
        });
        expect(refused.status).toBe(405);
        await waitFor(() => captured.length > 0, 'refusal was not logged');
        const accepted = await fetch(`${server.url}/healthz`);
        expect(accepted.status).toBe(200);
      } finally {
        process.stderr.write = originalWrite;
      }
      const lines = captured.join('').split('\n').filter((line) => line.length > 0);
      expect(lines).toHaveLength(1);
      const line = lines[0]!;
      expect(line).toContain('method=POST');
      expect(line).toContain('status=405');
      expect(line).toContain('code=method_not_allowed');
      expect(line).toContain(path);
      expect(line).not.toContain('confidential-operator-body');
      expect(line).not.toContain(server.url);
      expect(line).not.toContain('text/plain');
    } finally {
      await server.close();
    }
  });
});

// Phase B uses the real Phase A fixture and the production worker/supervisor.

function architectureFiles(root: string, path = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of readdirSync(join(root, path))) {
    const file = path ? `${path}/${name}` : name;
    const stat = lstatSync(join(root, file));
    result[file] = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
    if (stat.isDirectory()) Object.assign(result, architectureFiles(root, file));
  }
  return result;
}
// macOS FSEvents can deliver a write seconds late, to a watch that started
// after the write. Each event keeps the path of its write. Move a tree after
// its setup writes, so a watch on the new path gets only the later writes.
function watchedPath(path: string): string {
  const moved = `${path}-watched`;
  renameSync(path, moved);
  return moved;
}
function architectureGit(scratch: string, slow = false) {
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const log = join(scratch, 'git.jsonl');
  const wrapper = `#!${process.execPath}\nimport {execFileSync} from 'node:child_process';\nimport {appendFileSync,readFileSync,writeFileSync} from 'node:fs';\nconst args=process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)},JSON.stringify({args,gitEnv:[process.env.GIT_LITERAL_PATHSPECS,process.env.GIT_NO_LAZY_FETCH]})+'\\n');\n${slow ? "writeFileSync(" + JSON.stringify(join(scratch, 'entered')) + ",'entered'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);" : ''}\ntry {const out=execFileSync(${JSON.stringify(realGit)},args,{input:readFileSync(0)});appendFileSync(${JSON.stringify(log)},JSON.stringify({args,out:out.toString()})+'\\n');process.stdout.write(out);}catch{process.exit(1);}\n`;
  writeFileSync(join(scratch, 'git'), wrapper); chmodSync(join(scratch, 'git'), 0o755);
  return { log, env: { PATH: scratch + ':' + process.env.PATH } };
}
function architectureArgv(log: string) {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; out?: string; gitEnv?: Array<string | null> }) : [];
}
function assertArchitectureArgv(records: ReturnType<typeof architectureArgv>): void {
  expect(records.length).toBeGreaterThan(0);
  const resolved = new Set<string>();
  for (const { args, out, gitEnv } of records) {
    if (args[0] === '--no-pager') {
      expect(isNativeExportGitRead(args)).toBe(true);
      if (out === undefined) expect(gitEnv).toEqual([null, '1']);
      if (out && args[4] === 'rev-parse' && args[5] === '--verify') {
        expect(out.trim()).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/); resolved.add(out.trim());
      }
      if (args[4] === 'ls-tree') expect(resolved.has(args[8])).toBe(true);
      continue;
    }
    if (out === undefined) expect(gitEnv).toEqual(['1', '1']);
    expect(args.slice(0, 5)).toEqual(['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'diff.submodule=short']);
    const tail = args.slice(5);
    const safePath = (path: string) => path === '' || (!path.startsWith('/') && !path.includes('\\') && path.split('/').every(part => part !== '' && part !== '..' && part !== '.'));
    if (tail[0] === 'rev-parse') {
      if (tail[1] === '--show-toplevel') expect(tail).toEqual(['rev-parse', '--show-toplevel']);
      else {
        expect(tail.slice(0, 4)).toEqual(['rev-parse', '--verify', '--quiet', '--end-of-options']);
        expect(tail).toHaveLength(5);
        expect(tail[4]).toMatch(/^(?:HEAD|[0-9a-f]{40}|[0-9a-f]{64})\^\{commit\}$/);
        if (out) { expect(out.trim()).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/); resolved.add(out.trim()); }
      }
    } else if (tail[0] === 'ls-tree') {
      expect(tail.slice(0, 5)).toEqual(['ls-tree', '-r', '-t', '-z', '--full-tree']); expect(tail).toHaveLength(6);
      expect(resolved.has(tail[5])).toBe(true);
    } else if (tail[0] === 'cat-file') {
      // Object ids arrive on stdin from the ls-tree output of a resolved commit.
      expect(tail).toEqual(['cat-file', '--batch']);
    } else if (tail[0] === 'status') {
      expect(tail.slice(0, 6)).toEqual(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--']);
      expect(tail.slice(6).every(safePath)).toBe(true);
    } else {
      expect(tail.slice(0, 3)).toEqual(['diff', '--no-ext-diff', '--no-textconv']);
      if (tail[3] === '--no-renames') {
        expect(tail.slice(4, 6)).toEqual(['--name-only', '-z']); expect(tail).toHaveLength(8);
        expect(resolved.has(tail[6])).toBe(true); expect(resolved.has(tail[7])).toBe(true);
        continue;
      }
      expect(resolved.has(tail[3])).toBe(true); expect(resolved.has(tail[4])).toBe(true);
      expect(tail[5]).toBe('--'); expect(tail.slice(6).every(safePath)).toBe(true);
    }
  }
}

test('architecture GET and HEAD match CLI digests and keep closed argv with zero file changes', async () => {
  const fixture = realpathSync(moduleRepository());
  const scratch = mkdtempSync('/tmp/oui-b-argv-');
  const root = watchedPath(fixture);
  const registered = registryHome([{ path: root }]);
  const registry = { ids: registered.ids, home: watchedPath(registered.home) };
  const git = architectureGit(scratch);
  // The thread root and the CLI root register the ownership port only for a selected plugin.
  const env = { ...pluginSelectionEnv(), REPO_HARNESS_HOME: registry.home, ...git.env };
  const before = architectureFiles(root), registryBefore = architectureFiles(registry.home);
  const changes: string[] = [];
  const watchers = [root, registry.home].map(path => watch(path, { recursive: true }, (kind, file) => changes.push(`${kind}:${file}`)));
  const spawned: string[][] = [];
  const originalSpawn = childProcess.spawn;
  const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation(((command: string, args: string[], options: unknown) => {
    spawned.push([command, ...args]); return originalSpawn(command, args, options as never);
  }) as typeof childProcess.spawn);
  const server = await startOperatorServer({ port: 0, env, timeout_ms: 10000, board_cache: PENDING_BOARD_CACHE });
  const path = `/api/v1/repositories/${registry.ids[0]}/architecture/modules`;
  try {
    const cli = new URL('../../src/cli/index.ts', import.meta.url).pathname;
    const cliEnv = env;
    const list = spawnSync(process.execPath, [cli, 'arch', 'module', 'list', '--json'], { cwd: root, env: cliEnv, encoding: 'utf8' });
    expect(list.status).toBe(0);
    for (const method of ['GET', 'HEAD']) {
      for (const suffix of ['', `/${MODULE_ID}`]) {
        // A request has its own resolution authority. Do not let earlier calls authorize operands.
        writeFileSync(git.log, '');
        const response = await fetch(server.url + path + suffix, { method });
        expect(response.status).toBe(200);
        expect(response.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/);
        const body = await response.text();
        if (method === 'HEAD') expect(body).toBe('');
        else {
          expect(response.headers.get('etag')).toBe('"' + createHash('sha256').update(body).digest('hex') + '"');
          if (!suffix) expect(JSON.parse(body)).toEqual(JSON.parse(list.stdout));
        }
        assertArchitectureArgv(architectureArgv(git.log));
        const unchanged = await fetch(server.url + path + suffix, { method, headers: { 'If-None-Match': response.headers.get('etag')! } });
        expect(unchanged.status).toBe(304); expect(await unchanged.text()).toBe('');
      }
    }
    expect(spawned.length).toBeGreaterThan(0);
    expect(spawned.every(args => args.length === 2 && args[0] === process.execPath && args[1].endsWith('/operator/task-read-process.ts'))).toBe(true);
    expect(architectureFiles(root)).toEqual(before); expect(architectureFiles(registry.home)).toEqual(registryBefore);
    expect(changes).toEqual([]);
  } finally {
    await server.close(); spawnSpy.mockRestore(); watchers.forEach(watcher => watcher.close());
    for (const path of [root, scratch, registry.home]) rmSync(path, { recursive: true, force: true });
  }
  // This scenario makes 8 HTTP reads and one CLI call. Each HTTP read
  // still has its own 10-second production deadline. Allow the complete chain
  // to finish on a busy host without changing any result or latency assertion.
}, 120_000);

test('architecture rejects query injections before any child and refuses cross-site API calls', async () => {
  const root = realpathSync(moduleRepository()), scratch = mkdtempSync('/tmp/oui-b-reject-');
  const registry = registryHome([{ path: root }]), git = architectureGit(scratch);
  const processSpy = spyOn(childProcess, 'spawn');
  const server = await startOperatorServer({ port: 0, board_cache: PENDING_BOARD_CACHE, env: { ...process.env, ...registry.env, ...git.env } });
  const path = `/api/v1/repositories/${registry.ids[0]}/architecture/modules/${MODULE_ID}`;
  try {
    for (const method of ['GET', 'HEAD']) {
      for (const query of ['shard=0', 'shard=1&shard=2', 'path=/private', 'mode=other', 'base=' + 'a'.repeat(40),
        ...['HEAD', 'abc123', '-x', '--output=' + join(root, 'output'), 'A'.repeat(40)].map(value => `mode=diff&base=${encodeURIComponent(value)}&head=${'a'.repeat(40)}`)]) {
        expect((await fetch(server.url + path + '?' + query, { method })).status).toBe(400);
      }
      for (const site of ['cross-site', 'same-site', 'foreign']) expect((await fetch(server.url + path, { method, headers: { 'Sec-Fetch-Site': site } })).status).toBe(403);
      expect((await fetch(server.url + '/api/v1/dev-activity', { method, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    }
    expect(architectureArgv(git.log)).toEqual([]); expect(processSpy.mock.calls).toHaveLength(0);
    expect(existsSync(join(root, 'output'))).toBe(false);
    expect((await fetch(server.url + '/', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(404);
    expect((await fetch(server.url + path, { method: 'POST', headers: { Origin: 'http://attacker.example' } })).status).toBe(403);
    expect((await fetch(server.url + path, { method: 'POST' })).status).toBe(405);
    for (const site of ['none', 'same-origin']) expect((await fetch(server.url + path, { headers: { 'Sec-Fetch-Site': site } })).status).toBe(200);
    expect((await fetch(server.url + '/healthz', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(200);
    expect((await fetch(server.url + path.replace(MODULE_ID, 'capability.test.missing'))).status).toBe(404);
    expect((await fetch(server.url + path.replace(registry.ids[0], 'repo_unknown'))).status).toBe(404);
    expect((await fetch(server.url + path.replace(MODULE_ID, 'bad-cap'))).status).toBe(404);
  } finally { await server.close(); processSpy.mockRestore(); for (const path of [root, scratch, registry.home]) rmSync(path, { recursive: true, force: true }); }
});

test('architecture slow git leaves health responsive and returns a bounded timeout', async () => {
  const root = realpathSync(moduleRepository()), scratch = mkdtempSync('/tmp/oui-b-slow-');
  const registry = registryHome([{ path: root }]), git = architectureGit(scratch, true);
  const server = await startOperatorServer({ port: 0, timeout_ms: 3000, max_concurrency: 1, env: { ...process.env, ...registry.env, ...git.env } });
  const path = `/api/v1/repositories/${registry.ids[0]}/architecture/modules`;
  try {
    // Allow the real worker to start before its intentional Git stall.
    // Keep the health-response limit at one second.
    const pending = fetch(server.url + path);
    await waitFor(() => existsSync(join(scratch, 'entered')), 'slow Git did not start', 300);
    const start = performance.now();
    expect((await fetch(server.url + '/healthz')).status).toBe(200); expect(performance.now() - start).toBeLessThan(1000);
    const busy = await fetch(server.url + path); expect(busy.status).toBe(503); expect(await busy.json()).toEqual({ code: 'busy' });
    const timedOut = await pending; expect(timedOut.status).toBe(504); expect(await timedOut.json()).toEqual({ code: 'timeout' });
  } finally { await server.close(); for (const path of [root, scratch, registry.home]) rmSync(path, { recursive: true, force: true }); }
});

test('architecture public outputs hide secrets and path escape never reads an outside file', async () => {
  const secrets = ['sk-' + 'a'.repeat(32), 'https://hooks.slack.com/services/TFAKE/BFAKE/secret', 'https://user:pass@host.invalid/db', 'https://host.invalid/endpoint?token=fake', '/Users/fake/private-file'];
  const root = realpathSync(moduleRepository({ contractText: secrets.join('\n') })), registry = registryHome([{ path: root }]);
  const node = Bun.YAML.parse(readFileSync(join(root, MODULE_NODE), 'utf8')) as Record<string, unknown>;
  node.name = secrets[0]; node.summary = secrets.join(' '); fixtureWrite(root, MODULE_NODE, fixtureYaml(node)); fixtureCommit(root);
  const server = await startOperatorServer({ port: 0, env: { ...process.env, ...registry.env } });
  const path = `/api/v1/repositories/${registry.ids[0]}/architecture/modules`;
  try {
    for (const suffix of ['', `/${MODULE_ID}`]) {
      const response = await fetch(server.url + path + suffix);
      expect(response.status).toBe(200);
      const text = await response.text(); secrets.forEach(secret => expect(text).not.toContain(secret)); expect(text).not.toContain(root);
    }
    const outside = mkdtempSync('/tmp/oui-b-outside-'); writeFileSync(join(outside, 'private.md'), 'OUTSIDE PRIVATE CONTENT');
    const original = fs.readFileSync, reads: string[] = [];
    const spy = spyOn(fs, 'readFileSync').mockImplementation(((path: unknown, ...args: unknown[]) => { reads.push(String(path)); return original(path as never, ...args as [never]); }) as typeof fs.readFileSync);
    try {
      // The committed path is regular. Its worktree replacement must still be refused.
      rmSync(join(root, 'AGENTS.md')); symlinkSync(join(outside, 'private.md'), join(root, 'AGENTS.md'));
      expect(() => readArchitecture({ kind: 'architecture_module', repository_id: registry.ids[0], capability_id: MODULE_ID }, registry.env)).toThrow('path_escape');
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.some(path => path.startsWith(outside))).toBe(false);
      const escaped = await fetch(server.url + path + `/${MODULE_ID}`); expect(escaped.status).toBe(422); expect(await escaped.json()).toEqual({ code: 'path_escape' });
    } finally { spy.mockRestore(); rmSync(outside, { recursive: true, force: true }); }
  } finally { await server.close(); for (const path of [root, registry.home]) rmSync(path, { recursive: true, force: true }); }
});

test('architecture history names each archctx failure with its public code and status', () => {
  // The error envelopes are archctx 0.11.0 output: a shallow clone, and an unknown --ref.
  const failure = (error: Record<string, unknown>): ArchctxProcessResult => ({ status: 1, signal: null, stderr: '',
    stdout: JSON.stringify({ schemaVersion: 'archcontext.envelope/v1', ok: false, requestId: 'history', error: { code: 'AC_PRECONDITION_FAILED', severity: 'warning', ...error } }) });
  const cases: [ArchctxProcessResult, string, number][] = [
    [failure({ message: 'Architecture history requires a complete Git repository.', retryable: true, action: 'unshallow-repository', reasonCode: 'history-shallow-repository', details: {} }), 'history_shallow_repository', 422],
    [failure({ message: 'native-context-ref-unavailable', retryable: false, action: 'repair-native-input', reasonCode: 'native-context-ref-unavailable', details: { selector: 'ref' } }), 'commit_not_found', 404],
    [{ status: null, signal: null, stdout: '', stderr: '', timedOut: true }, 'timeout', 504],
  ];
  for (const [result, code, status] of cases) {
    expect(() => readHistory(process.cwd(), { kind: 'architecture_history', repository_id: 'repo_0123456789abcdef', offset: 0, limit: 25, ref: null }, { env: process.env, run: () => result })).toThrow(code);
    expect(ARCHITECTURE_FAILURES).toContain(code as typeof ARCHITECTURE_FAILURES[number]);
    expect(architectureStatus(code)).toBe(status);
  }
});

test.skipIf(process.platform === 'win32')('operator serve defaults to herdr-core runtime observations and refuses retired native configs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rh-operator-runtime-cli-'));
  // The server's own HOME: its background collectors (setup, Bot access, CLI inventory) and their
  // child tools write caches there, so `root` holds only the retired config input.
  const home = mkdtempSync(join(tmpdir(), 'rh-operator-runtime-home-'));
  const retiredConfigPath = join(root, 'retired-native.json');
  writeFileSync(retiredConfigPath, JSON.stringify({ protocol: 'repo-harness.runtime-config.v2', kind: 'native',
    sources: [{ source_id: 'cli-source', provider: 'pi', snapshot_path: join(root, 'capture.json') }] }));
  const cli = new URL('../../src/cli/index.ts', import.meta.url).pathname;
  // The collectors read hc; a fake one comes first on PATH, so the server never reaches a real core.
  const hc = fakeHc('operator-serve-hc');
  hc.setSnapshot(2, [{ address: 't12', name: 'task-1f0c2a9e4b7d3c5a8e61', status: { state: 'working' } }]);
  recordPluginSelection({ HOME: home }, ['operator']);
  const env = { ...process.env, HOME: home, TMPDIR: home, REPO_HARNESS_HOME: home, FAKE_HC: hc.env.FAKE_HC, PATH: `${hc.env.PATH}:${process.env.PATH}` };
  // Negative: an old runtime config naming the retired native capture source fails closed with a repair message.
  const refused = spawnSync(process.execPath, [cli, 'operator', 'serve', '--port', '0', '--runtime-status-config', retiredConfigPath], {
    cwd: home, env, encoding: 'utf8',
  });
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe('');
  expect(refused.stderr).toContain('runtime_config_native_capture_retired');
  expect(refused.stderr).toContain('herdr-core');

  const child = spawn(process.execPath, [cli, 'operator', 'serve', '--port', '0'], {
    cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes.toString(); }); child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  try {
    await waitFor(() => /\{"url":"http:\/\/127\.0\.0\.1:\d+".*\}\n/.test(stdout) || child.exitCode !== null, 'default herdr-core CLI readiness', 500);
    expect(stderr).toBe(''); expect(child.exitCode).toBeNull();
    const handshake = JSON.parse(stdout.trim()) as { url: string; write_token: string; protocol: number };
    expect(handshake.protocol).toBe(4);
    expect(handshake.write_token.length).toBeGreaterThanOrEqual(32);
    const url = handshake.url;
    const health = await fetch(`${url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true, service: 'repo-harness-operator', protocol: handshake.protocol, version: PACKAGE_VERSION,
    });
    const response = await fetch(`${url}/api/v1/runtime/status`); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      projection_version: 'repo-harness.runtime-overlay.v7',
      status: 'ready',
      unclaimed: 1,
      badges: [],
      native_sources: [],
    });
    child.kill('SIGTERM'); expect(await exited).toBe(0);
  } finally { if (child.exitCode === null) { child.kill('SIGTERM'); await exited; } for (const path of [root, home, hc.root]) rmSync(path, { recursive: true, force: true }); }
});

// POSIX only: the fake hc is a /bin/sh script, and the case sends SIGKILL to the holder.
test.skipIf(process.platform === 'win32')('operator serve stops on stdin EOF only with --exit-on-stdin-close, so a killed parent leaves no server', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rh-operator-stdin-home-')), hc = fakeHc('operator-stdin-close');
  recordPluginSelection({ HOME: home }, ['operator']);
  const env = { ...process.env, HOME: home, TMPDIR: home, REPO_HARNESS_HOME: home, FAKE_HC: hc.env.FAKE_HC, PATH: [hc.env.PATH, process.env.PATH].filter(Boolean).join(delimiter) };
  const argv = (flag: boolean) => [fileURLToPath(new URL('../../src/cli/index.ts', import.meta.url)), 'operator', 'serve', '--port', '0', ...(flag ? ['--exit-on-stdin-close'] : [])];
  const exited = (child: ReturnType<typeof spawn>) => new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } }, answering = async (url: string) => { try { await fetch(`${url}/healthz`); return true; } catch { return false; } };
  const started: ReturnType<typeof spawn>[] = []; let holder: ReturnType<typeof spawn> | undefined, serverPid: number | undefined, holderOut = '', drain: Promise<void> | undefined;
  // `close` waits for the pipe's own close, since `finish` can come first. The finally then drains the holder's stdout, bounded, so a late PID line still names the server.
  const serving = async (flag: boolean) => {
    const child = spawn(process.execPath, argv(flag), { cwd: home, env, stdio: ['pipe', 'pipe', 'ignore'] }); started.push(child);
    let out = ''; child.stdout.on('data', bytes => { out += bytes.toString(); }); const exit = exited(child), close = new Promise<void>(resolve => child.stdin!.once('close', resolve));
    await waitFor(() => /\{"url":"http:\/\/127\.0\.0\.1:\d+".*\}\n/.test(out), 'ready line', 500); return { child, exit, close, url: (JSON.parse(out.trim()) as { url: string }).url };
  };
  try {
    // Without the flag stdin is unread, so only SIGTERM stops the server. With it, the pipe closure alone is a clean exit.
    const quiet = await serving(false); quiet.child.stdin!.end(); await quiet.close;
    expect([quiet.child.exitCode, await answering(quiet.url)]).toEqual([null, true]);
    const direct = await serving(true); direct.child.stdin!.end(); await waitFor(() => direct.child.exitCode !== null, 'server exited on stdin EOF', 500);
    expect([direct.child.exitCode, await answering(direct.url)]).toEqual([0, false]);
    quiet.child.kill('SIGTERM'); expect(await quiet.exit).toBe(0);
    // A parent killed with SIGKILL closes the stdin pipe it holds, so the server takes the shutdown path and dies.
    const script = join(home, 'holder.mjs'); writeFileSync(script, [`const c = require('node:child_process').spawn(process.execPath, ${JSON.stringify(argv(true))}, { stdio: ['pipe', 'pipe', 'inherit'] });`, 'process.stdout.write(`${c.pid}\n`); c.stdout.pipe(process.stdout); setInterval(() => {}, 1000);'].join('\n'));
    holder = spawn(process.execPath, [script], { cwd: home, env, stdio: ['ignore', 'pipe', 'ignore'] }); const holderExit = exited(holder);
    drain = new Promise<void>(resolve => { if (holder!.stdout!.readableEnded) resolve(); else holder!.stdout!.once('end', resolve); }); holder.stdout!.on('data', bytes => { holderOut += bytes.toString(); if (serverPid === undefined && holderOut.includes('\n')) serverPid = Number(holderOut.split('\n')[0]); });
    await waitFor(() => /^\d+\n\{"url":"http:\/\/127\.0\.0\.1:\d+".*\}\n/.test(holderOut), 'holder readiness', 500);
    const url = (JSON.parse(holderOut.trim().split('\n')[1]!) as { url: string }).url; expect((await fetch(`${url}/healthz`)).status).toBe(200);
    holder.kill('SIGKILL'); expect(await holderExit).toBeNull();
    for (let attempt = 0; attempt < 500 && (alive(serverPid!) || await answering(url)); attempt += 1) await Bun.sleep(10); expect([alive(serverPid!), await answering(url)]).toEqual([false, false]);
  } finally {
    for (const child of [...started, holder]) if (child && child.exitCode === null && child.signalCode === null) { const gone = exited(child); child.kill('SIGKILL'); await gone; }
    if (drain) await Promise.race([drain, Bun.sleep(500)]); if (serverPid === undefined && holderOut.includes('\n')) serverPid = Number(holderOut.split('\n')[0]);
    if (serverPid !== undefined && alive(serverPid)) { process.kill(serverPid, 'SIGKILL'); for (let attempt = 0; attempt < 500 && alive(serverPid); attempt += 1) await Bun.sleep(10); }
    for (const path of [home, hc.root]) rmSync(path, { recursive: true, force: true });
  }
});

describe('architecture map', () => {
  const noCodeFacts = { state: 'unavailable', reason: 'code_facts_unavailable' } as const;
  const map: ArchitectureMapV1 = projectArchitectureMap({
    repository_id: 'repo-a', commit: 'c'.repeat(40), head_ref: 'main', archctx_version: '0.11.2', collected_at: '2026-10-27T09:00:00.000Z',
    nodes: [{ id: 'capability.pipeline.ledger', kind: 'capability', name: 'Ledger', status: 'active', layer: 'core', parent: null, summary: 'Ledger.', domain: 'pipeline', namespace: null, mount: null }],
    relations: [], flows: [], flow_evidence: [], sizes: { state: 'unavailable', reason: 'model_worktree_dirty' }, dependencies: { state: 'unavailable', reason: 'code_facts_unavailable' },
    layer_order: { state: 'unavailable', reason: 'model_layers_undeclared' },
    layers: {
      changes: { state: 'unavailable', reason: 'history_starts_today' },
      pull_requests: { state: 'unavailable', reason: 'dev_activity_pending' },
      violations: { debt: noCodeFacts, flows: noCodeFacts, anchors: noCodeFacts, dependencies: noCodeFacts, layer_direction: { state: 'unavailable', reason: 'model_layers_undeclared' } },
      tests: { state: 'unavailable', reason: 'tests_pending' },
      decisions: { state: 'ok', items: [] },
    },
  });

  test('the route reads only the injected cache and maps each unavailable state to its code', async () => {
    let cache: ArchitectureMapRepositoryCache = { state: 'unavailable', reason: 'architecture_map_pending' };
    const server = await startOperatorServer({ port: 0, read_architecture_map: () => cache });
    const path = `${server.url}/api/v1/repositories/repo-a/architecture/map`;
    const get = async (url = path) => { const response = await fetch(url); return { status: response.status, body: await response.json() as unknown }; };
    try {
      for (const [next, status, code] of [
        [{ state: 'unavailable', reason: 'architecture_map_pending' }, 503, 'architecture_map_pending'],
        [{ state: 'unavailable', reason: 'registry_unavailable' }, 503, 'registry_unavailable'],
        [{ state: 'unavailable', reason: 'repository_not_found' }, 404, 'repository_not_found'],
        [{ state: 'unavailable', reason: 'model_unavailable' }, 503, 'model_unavailable'],
        [{ state: 'unavailable', reason: 'archctx_failed' }, 503, 'archctx_failed'],
        [{ state: 'unavailable', reason: 'architecture_map_failed' }, 503, 'architecture_map_failed'],
        [{ state: 'unavailable', reason: 'architecture_map_timeout' }, 503, 'architecture_map_timeout'],
        [{ state: 'unavailable', reason: 'architecture_map_process_failed' }, 503, 'architecture_map_process_failed'],
        [{ state: 'unavailable', reason: 'archctx_error', code: 'AC_MODEL_ADOPTION_REQUIRED', reason_code: 'native-context-model-missing' }, 503, 'archctx_error'],
        // A cached map that fails the decoder is refused, not sent.
        [{ state: 'ready', map: { ...map, nodes: [{ ...map.nodes[0]!, summary: 1 }] } }, 503, 'architecture_map_invalid'],
        // v8 replaced v7 with no alias: a v7 body is refused.
        [{ state: 'ready', map: { ...map, schema_version: 'repo-harness.architecture-map.v7' } }, 503, 'architecture_map_invalid'],
      ] as const) {
        cache = next as ArchitectureMapRepositoryCache;
        const answer = await get();
        expect(answer.status).toBe(status);
        expect((answer.body as { error?: { code: string } }).error?.code).toBe(code);
        // The page reads archctx's codes from the refusal; every other refusal has only the typed error.
        expect(decodeArchitectureMapRefusal(answer.body)).toEqual(next.state === 'ready' ? { state: 'unavailable', reason: 'architecture_map_invalid' } : next);
      }
      cache = { state: 'ready', map };
      expect(await get()).toEqual({ status: 200, body: map });
      expect((await fetch(`${path}?commit=HEAD`)).status).toBe(400);
      expect((await fetch(path, { method: 'POST', headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(405);
      expect((await fetch(path, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    } finally { await server.close(); }
  });

  test('the collector is pending, then serves the child map; a failed or foreign child result is unavailable', async () => {
    const root = realpathSync(moduleRepository());
    const registry = registryHome([{ path: root }]);
    const id = registry.ids[0]!;
    const collector = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000 });
    try {
      expect(collector.read(id)).toEqual({ state: 'unavailable', reason: 'architecture_map_pending' });
      await collector.settled();
      const ready = collector.read(id);
      expect(ready.state === 'ready' && ready.map.nodes.map(entry => entry.id)).toEqual([MODULE_ID, 'component.module.core']);
      // The child has no tests cache; without a reader the tests layer stays pending.
      expect(ready.state === 'ready' && ready.map.layers.tests).toEqual({ state: 'unavailable', reason: 'tests_pending' });
      expect(collector.read('repo-unregistered')).toEqual({ state: 'unavailable', reason: 'repository_not_found' });
    } finally { await collector.close(); }
    const failed = (line: Record<string, unknown>) => async () => ({ ok: true, stdout: JSON.stringify({ id, ok: false, ...line }) });
    const refusal = { reason: 'archctx_error', code: 'AC_SCHEMA_INVALID', reason_code: 'native-document-marker-invalid' } as const;
    for (const [run_process, expected] of [
      [async () => ({ ok: false, code: 'failed' }), { reason: 'architecture_map_process_failed' }],
      [async () => ({ ok: false, code: 'timeout' }), { reason: 'architecture_map_timeout' }],
      [async () => { throw new Error('spawn failed'); }, { reason: 'architecture_map_process_failed' }],
      [async () => ({ ok: true, stdout: JSON.stringify({ id: 'repo-other', ok: true, snapshot: map }) }), { reason: 'architecture_map_invalid' }],
      // The child's own reasons and archctx's codes pass; any other failure line is invalid.
      [failed({ reason: 'model_unavailable' }), { reason: 'model_unavailable' }],
      [failed({ reason: 'archctx_failed' }), { reason: 'archctx_failed' }],
      [failed({ reason: 'repository_not_found' }), { reason: 'repository_not_found' }],
      [failed({ reason: 'architecture_map_failed' }), { reason: 'architecture_map_failed' }],
      [failed(refusal), refusal],
      [failed({ ...refusal, code: 'schema invalid' }), { reason: 'architecture_map_invalid' }],
      [failed({ reason: 'registry_unavailable' }), { reason: 'architecture_map_invalid' }],
    ] as const) {
      const failing = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process: run_process as never });
      try {
        await failing.settled();
        expect(failing.read(id)).toEqual({ state: 'unavailable', ...expected });
      } finally { await failing.close(); }
    }
    // The tests layer is the current cached observation, independent of a model child.
    const child = async () => ({ ok: true, stdout: JSON.stringify({ id, ok: true, snapshot: { ...map, repository_id: id } }) });
    let coverageSource: ArchitectureTestsSource = { state: 'unavailable', reason: 'tests_pending' };
    let testChildRuns=0;
    const withTests = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000,
      run_process: (async()=>{testChildRuns++;return child();}) as never, read_tests: () => coverageSource });
    try {
      await withTests.settled();
      const read = withTests.read(id);
      expect(read.state === 'ready' && read.map.layers.tests).toEqual({ state: 'unavailable', reason: 'tests_pending' });
      const snapshot = {
        protocol:1 as const, kind:'operator_tests' as const, repository_id:id, collected_at:'2026-10-27T09:00:00.000Z',
        run:{id:41,attempt:1,head_sha:'d'.repeat(40),created_at:'2026-10-27T03:00:00Z',conclusion:'success',channel:'daily_full' as const},
        projection:{state:'ok' as const,files:[{file:'tests/ledger.test.ts',capabilities:[{id:'capability.pipeline.ledger',via:['import' as const]}],
          command:'bun run test:files tests/ledger.test.ts --timeout 60000 --max-concurrency 1'}]},
        results:{state:'ok' as const,files:[{file:'tests/ledger.test.ts',duration_ms:1,cases:[{suite:null,name:'ledger case',result:'passed' as const,duration_ms:1}]}]},
        repairs:{state:'unavailable' as const,reason:'repairs_unavailable' as const},
      };
      coverageSource={state:'ready',snapshot};
      const ready=withTests.read(id);
      expect(ready.state==='ready'&&ready.map.layers.tests).toEqual({state:'ok',run:{id:41,head_sha:'d'.repeat(40),created_at:snapshot.run.created_at},
        results:'ok',capabilities:[{id:'capability.pipeline.ledger',files:1,passed:1,failed:0,skipped:0,no_result:0}]});
      const repeated=withTests.read(id);
      expect(ready.state==='ready'&&repeated.state==='ready'&&ready.map===repeated.map).toBe(true);
      coverageSource={state:'unavailable',reason:'no_daily_run'};
      const stale=withTests.read(id);
      expect(stale.state==='ready'&&stale.map.layers.tests).toEqual({state:'unavailable',reason:'no_daily_run'});
      coverageSource={state:'ready',snapshot:{...snapshot,repository_id:'foreign'}};
      const foreign=withTests.read(id);
      expect(foreign.state==='ready'&&foreign.map.layers.tests).toEqual({state:'unavailable',reason:'tests_invalid'});
      expect(testChildRuns).toBe(1);
    } finally { await withTests.close(); }
    // The open PRs reach the child in a private file that exists only while the child runs.
    const source: ArchitecturePullRequestsSource = { state: 'ok', observed_at: '2026-10-27T08:59:00.000Z', pull_requests: [
      { number: 5, title: 'Read more', url: 'https://github.com/acme/widgets/pull/5', head_sha: 'a'.repeat(40), changed_files: { state: 'ok', paths: ['src/a.ts'] } }] };
    const handed: { file: string; text: string; mode: number }[] = [];
    const reading = async (argv: readonly string[]) => {
      handed.push({ file: argv[2]!, text: readFileSync(argv[2]!, 'utf8'), mode: lstatSync(argv[2]!).mode & 0o777 });
      return child();
    };
    const pending: ArchitecturePullRequestsSource = { state: 'unavailable', reason: 'dev_activity_pending' };
    for (const [read_pull_requests, expected] of [[() => source, source], [undefined, pending]] as const) {
      const withPrs = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process: reading as never, read_pull_requests });
      try { await withPrs.settled(); } finally { await withPrs.close(); }
      const last = handed.at(-1)!;
      expect([JSON.parse(last.text), last.mode, existsSync(last.file)]).toEqual([expected, 0o600, false]);
    }
    // operator serve starts the first map cycle after Dev Activity's first cycle, so it reads that cycle's PRs.
    let release!: () => void;
    const devActivityFirstCycle = new Promise<void>(resolve => { release = resolve; });
    let collected = false;
    const ordered = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process: reading as never,
      read_pull_requests: () => (collected ? source : pending), first_cycle_after: devActivityFirstCycle });
    try {
      const before = handed.length;
      await Bun.sleep(20);
      expect([handed.length, ordered.read(id)]).toEqual([before, { state: 'unavailable', reason: 'architecture_map_pending' }]);
      collected = true;
      release();
      await ordered.settled();
      expect([handed.length - before, JSON.parse(handed.at(-1)!.text)]).toEqual([1, source]);
      expect(ordered.read(id).state).toBe('ready');
    } finally { await ordered.close(); }
    writeFileSync(join(registry.home, 'registered-repos.json'), '{"version":1}');
    const broken = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process: async () => { throw new Error('not reached'); } });
    try {
      await broken.settled();
      expect(broken.read(id)).toEqual({ state: 'unavailable', reason: 'registry_unavailable' });
    } finally {
      await broken.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(registry.home, { recursive: true, force: true });
    }
  });

  test('on-demand architecture map collector starts no child until read and evicts after lease expiry', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-archmap-ondemand-')));
    const registry = registryHome([{ path: root }]);
    const id = registry.ids[0]!;
    const started: string[] = [];
    const run_process = (async (argv: readonly string[]) => {
      started.push(argv[1]!);
      return { ok: true, stdout: JSON.stringify({ id: argv[1]!, ok: true, snapshot: { ...map, repository_id: argv[1]! } }) };
    }) as never;
    const collector = startArchitectureMapCollector({ env: registry.env, interval_ms: 80, on_demand: true, lease_ms: 50, run_process });
    try {
      await collector.settled();
      expect(started).toEqual([]);
      expect(collector.read(id)).toEqual({ state: 'unavailable', reason: 'architecture_map_pending' });
      await waitFor(() => collector.read(id).state === 'ready', 'on-demand read wakes the map child');
      expect(started).toEqual([id]);
      // Let the 50ms lease expire and at least one 80ms cycle run without calling read() (which renews the lease).
      await Bun.sleep(220);
      expect(started).toEqual([id]);
      // After lease expiry the cycle evicted the cached map from memory.
      expect(collector.read(id)).toEqual({ state: 'unavailable', reason: 'architecture_map_pending' });
    } finally {
      await collector.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(registry.home, { recursive: true, force: true });
    }
  });

  test('a repository is served when its child returns, and a closed collector starts and publishes nothing', async () => {
    const roots = [0, 1].map(() => realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-architecture-cycle-'))));
    const registry = registryHome(roots.map(path => ({ path })));
    const [first, second] = [...registry.ids].sort() as [string, string];
    const pending = { state: 'unavailable', reason: 'architecture_map_pending' } as const;
    const gates = new Map<string, () => void>();
    const started: string[] = [];
    const run_process = ((argv: readonly string[]) => {
      const id = argv[1]!;
      started.push(id);
      return new Promise(resolve => gates.set(id, () => resolve({ ok: true, stdout: JSON.stringify({ id, ok: true, snapshot: { ...map, repository_id: id } }) })));
    }) as never;
    try {
      const open = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process });
      await waitFor(() => started.length === 1, 'the first child starts');
      gates.get(first)!();
      await waitFor(() => started.length === 2, 'the second child starts');
      expect([open.read(first).state, open.read(second)]).toEqual(['ready', pending]);
      gates.get(second)!();
      await open.settled();
      expect(open.read(second).state).toBe('ready');
      expect(open.read('repo-unregistered')).toEqual({ state: 'unavailable', reason: 'repository_not_found' });
      await open.close();

      // Cycle 2 starts from the previous cycle's repositories, so a repository that cycle 2 has not
      // reached yet keeps its older map. Main published `new Map(states).set(id, cache)`; the first
      // version of this collector published an empty map, so the unreached repository fell to pending.
      const ids: string[] = [];
      const cycleGates: (() => void)[] = [];
      const twice = startArchitectureMapCollector({ env: registry.env, interval_ms: 1, run_process: ((argv: readonly string[]) => {
        const id = argv[1]!;
        ids.push(id);
        // Cycle 2's first child refuses its model, so its publish is visible in the read below.
        const answer = ids.length === 3
          ? { ok: true, stdout: JSON.stringify({ id, ok: false, reason: 'model_unavailable' }) }
          : { ok: true, stdout: JSON.stringify({ id, ok: true, snapshot: { ...map, repository_id: id } }) };
        return new Promise(resolve => cycleGates.push(() => resolve(answer)));
      }) as never });
      try {
        await waitFor(() => ids.length === 1, 'cycle 1 child 1');
        cycleGates.shift()!();
        await waitFor(() => ids.length === 2, 'cycle 1 child 2');
        cycleGates.shift()!();
        await waitFor(() => twice.read(first).state === 'ready' && twice.read(second).state === 'ready', 'cycle 1 serves both maps');
        await waitFor(() => ids.length === 3, 'cycle 2 child 1');
        const reRead = ids[2]!, notReRead = reRead === first ? second : first;
        cycleGates.shift()!();
        await waitFor(() => ids.length === 4, 'cycle 2 child 2 starts after the first result is published');
        expect(twice.read(reRead)).toEqual({ state: 'unavailable', reason: 'model_unavailable' });
        // The repository that cycle 2 has not reached keeps its cycle 1 map, not pending.
        expect(twice.read(notReRead).state).toBe('ready');
      } finally {
        // The test doubles are not signal-aware, so every gated child answers before close waits on it.
        for (const release of cycleGates.splice(0)) release();
        await twice.close();
      }

      started.length = 0;
      const closing = startArchitectureMapCollector({ env: registry.env, interval_ms: 10, run_process });
      await waitFor(() => started.length === 1, 'the child starts');
      const closed = closing.close();
      gates.get(first)!();
      await closed;
      // A cycle that a timer started would read the registry and report it unavailable.
      writeFileSync(join(registry.home, 'registered-repos.json'), '{"version":1}');
      await Bun.sleep(50);
      expect([started, closing.read(first)]).toEqual([[first], pending]);
    } finally {
      for (const root of roots) rmSync(root, { recursive: true, force: true });
      rmSync(registry.home, { recursive: true, force: true });
    }
  });
});

describe('architecture map working-tree constraints', () => {
  const RULE = 'constraint.architecture.layer-direction';
  const digest = (value: string) => `sha256:${value.repeat(64)}`;
  const gap = { state: 'unavailable', reason: 'code_facts_unavailable' } as const;
  const map = projectArchitectureMap({
    repository_id: 'repo-a', commit: 'c'.repeat(40), head_ref: 'main', archctx_version: '0.21.3', collected_at: '2026-12-27T09:00:00.000Z',
    nodes: (['core', 'effects'] as const).map(layer => ({ id: `component.test.${layer}`, kind: 'component', name: layer, status: 'active', layer, parent: null, summary: layer, domain: null, namespace: null, mount: null })),
    relations: [], flows: [], flow_evidence: [], sizes: { state: 'unavailable', reason: 'git_read_failed' }, dependencies: gap, layer_order: { state: 'ok', layers: ['effects', 'core'] },
    layers: {
      changes: { state: 'unavailable', reason: 'history_starts_today' }, pull_requests: { state: 'unavailable', reason: 'dev_activity_pending' },
      violations: { debt: gap, flows: gap, anchors: gap, dependencies: gap, layer_direction: gap },
      tests: { state: 'unavailable', reason: 'tests_pending' }, decisions: { state: 'ok', items: [] },
    },
  });
  const observed = (workspace: string, tree: string, files: readonly string[]) => ({
    kind: 'observation', snapshot: { repositoryId: 'repo.0123456789abcdef', workspaceId: `workspace.${workspace}`, headSha: map.commit, worktreeDigest: digest(tree) },
    rulesDigest: digest('a'), providerVersion: '0.21.3', treeClean: tree === '0', measuredAt: `2026-12-27T09:0${tree}:00.000Z`, status: files.length > 0 ? 'violated' : 'pass',
    coverage: 'complete', reasonCodes: [], constraintIds: [RULE], layerDirectionIds: [RULE], otherViolations: 0,
    violations: files.map(fromPath => ({ constraintId: RULE, fromPath, toPath: 'src/effects/worker.ts', fromNode: 'component.test.core', toNode: 'component.test.effects', fromLayer: 'core', toLayer: 'effects', severity: 'warning' })),
  });
  const line = (id: string, constraints: unknown) => ({ ok: true, stdout: JSON.stringify({ id, ok: true, snapshot: { ...map, repository_id: id }, constraints }) });
  interface Child { readonly id: string; readonly measured: { readonly measuredAt: string } | null; readonly mode: number; readonly answer: (result: unknown) => void }

  /** Two registered checkouts and a collector whose children wait for the test's answer. */
  async function withCollector(run: (collector: ReturnType<typeof startArchitectureMapCollector>, children: Child[], ids: readonly [string, string]) => Promise<void>) {
    const roots = [0, 1].map(() => realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-architecture-constraints-'))));
    const registry = registryHome(roots.map(path => ({ path })));
    const children: Child[] = [];
    const run_process = ((argv: readonly string[], options: { signal: AbortSignal }) => new Promise(resolve => {
      children.push({ id: argv[1]!, measured: JSON.parse(readFileSync(argv[3]!, 'utf8')), mode: lstatSync(argv[3]!).mode & 0o777, answer: resolve });
      options.signal.addEventListener('abort', () => resolve({ ok: false, code: 'failed' }), { once: true });
    })) as never;
    const collector = startArchitectureMapCollector({ env: registry.env, interval_ms: 60_000, run_process });
    try { await run(collector, children, registry.ids as [string, string]); }
    finally {
      await collector.close();
      for (const path of [...roots, registry.home]) rmSync(path, { recursive: true, force: true });
    }
  }
  const section = (collector: ReturnType<typeof startArchitectureMapCollector>, id: string) => {
    const read = collector.read(id);
    if (read.state !== 'ready') throw new Error(read.reason);
    const { findings, baseline, measurement } = read.map.layers.worktree_constraints;
    return [measurement.state, baseline?.measured_at ?? null, findings.map(entry => `${entry.change} ${entry.from_path}`)];
  };

  test('each checkout keeps its own baseline at one commit, a failed child or a broken answer does not erase it, and a failed map does not lose the evaluation beside it', async () => {
    await withCollector(async (collector, children, [clean, dirty]) => {
      let next = 0;
      const answer = async (results: Readonly<Record<string, unknown>>) => {
        for (let served = 0; served < 2; served += 1) {
          await waitFor(() => children.length > next, 'the next child starts');
          const child = children[next]!;
          next += 1;
          child.answer(results[child.id] ?? line(child.id, results));
        }
        await collector.settled();
      };
      const cycle = async (results: Readonly<Record<string, unknown>>) => { collector.wake(); await answer(results); };
      await answer({ [clean]: line(clean, observed('a', '0', ['src/core/a.ts'])), [dirty]: line(dirty, observed('b', '1', ['src/core/a.ts'])) });
      expect(children.map(child => [child.measured, child.mode])).toEqual([[null, 0o600], [null, 0o600]]);
      expect(section(collector, clean)).toEqual(['complete', '2026-12-27T09:00:00.000Z', ['existing src/core/a.ts']]);
      // The other checkout's clean evaluation is not a baseline for this one.
      expect(section(collector, dirty)).toEqual(['complete', null, ['unmeasured src/core/a.ts']]);

      await cycle({ [clean]: { ok: false, code: 'timeout' }, [dirty]: line(dirty, { kind: 'observation' }) });
      expect(collector.read(clean)).toEqual({ state: 'unavailable', reason: 'architecture_map_timeout' });
      expect(section(collector, dirty)).toEqual(['unavailable', null, ['stale src/core/a.ts']]);

      await cycle({ [clean]: line(clean, observed('a', '2', ['src/core/a.ts', 'src/core/b.ts'])), [dirty]: line(dirty, observed('b', '3', [])) });
      // Each child gets the newest evaluation of its own checkout, so that it can reuse it.
      expect(new Map(children.slice(4).map(child => [child.id, child.measured?.measuredAt]))).toEqual(new Map([[clean, '2026-12-27T09:00:00.000Z'], [dirty, '2026-12-27T09:01:00.000Z']]));
      expect(section(collector, clean)).toEqual(['complete', '2026-12-27T09:00:00.000Z', ['existing src/core/a.ts', 'introduced src/core/b.ts']]);
      expect(section(collector, dirty)).toEqual(['complete', null, []]);

      // The child evaluated the checkout, and its map failed. The map stays unavailable, and the new violation is known.
      const failed = (id: string, constraints: unknown) => ({ ok: true, stdout: JSON.stringify({ id, ok: false, reason: 'architecture_map_failed', constraints }) });
      await cycle({ [clean]: failed(clean, observed('a', '4', ['src/core/a.ts', 'src/core/c.ts'])), [dirty]: failed(dirty, { kind: 'gap', reason: 'timeout' }) });
      for (const id of [clean, dirty]) expect(collector.read(id)).toEqual({ state: 'unavailable', reason: 'architecture_map_failed' });
      const gap = { kind: 'gap', reason: 'timeout' };
      await cycle({ [clean]: line(clean, gap), [dirty]: line(dirty, gap) });
      expect(new Map(children.slice(8).map(child => [child.id, child.measured?.measuredAt]))).toEqual(new Map([[clean, '2026-12-27T09:04:00.000Z'], [dirty, '2026-12-27T09:03:00.000Z']]));
      expect(section(collector, clean)).toEqual(['unavailable', '2026-12-27T09:00:00.000Z', ['stale src/core/a.ts', 'stale src/core/c.ts']]);
    });
  });

  test('requests during a cycle share one more cycle, and a caller gets only evidence that was read after it asked', async () => {
    await withCollector(async (collector, children, ids) => {
      const never = new AbortController();
      const answer = async (index: number, tree: string) => {
        await waitFor(() => children.length > index, `child ${index} starts`);
        children[index]!.answer(line(children[index]!.id, observed(children[index]!.id, tree, [])));
        return children[index]!.id;
      };
      await waitFor(() => children.length === 1, 'the first child starts');
      const [first, second] = [children[0]!.id, ids.find(id => id !== children[0]!.id)!];
      const digests: Record<string, string | undefined> = {};
      const ask = (name: string, id: string) => collector.measure(id, never.signal).then(evidence => { digests[name] = evidence?.snapshot?.worktreeDigest; });
      // The first child already read its checkout, so only the next one may answer; the second repository has not been read yet.
      const asked = [ask('first', first), ask('again', first), ask('second', second)];
      for (let request = 0; request < 3; request += 1) collector.wake();
      expect(await collector.measure('repo-unregistered', AbortSignal.abort())).toBeNull();
      await answer(0, '1');
      expect(await answer(1, '2')).toBe(second);
      await waitFor(() => 'second' in digests, 'the running cycle answers the second repository');
      expect(digests).toEqual({ second: digest('2') });
      // A repository that a caller waits for goes first.
      expect(await answer(2, '3')).toBe(first);
      await answer(3, '4');
      await Promise.all(asked);
      expect(digests).toEqual({ first: digest('3'), again: digest('3'), second: digest('2') });
      await collector.settled();
      await Bun.sleep(30);
      // Three wakes and three callers cost one more cycle; reads cost none.
      collector.read(first);
      expect(children).toHaveLength(4);

      // A caller never waits for a repository without a child, and close answers whoever still waits.
      const unregistered = collector.measure('repo-unregistered', never.signal);
      await waitFor(() => children.length === 5, 'the next cycle starts');
      const waiting = collector.measure(children[4]!.id, never.signal);
      await answer(4, '5');
      await answer(5, '6');
      expect(await unregistered).toBeNull();
      await waitFor(() => children.length === 7, 'the asked cycle starts');
      const late = collector.measure(children[6]!.id, never.signal);
      await collector.close();
      expect(await Promise.all([waiting, late, collector.measure(first, never.signal)])).toEqual([null, null, null]);
    });
  });
});

describe('architecture map change check', () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  type Collector = ReturnType<typeof startArchitectureMapCollector>;
  interface Children { readonly ids: string[]; readonly answer: (index: number) => Promise<string> }

  /** A collector whose map children wait for the test's answer. They return no map, because only the order of the reads matters here. */
  async function withChildren(paths: readonly string[], { interval_ms, env }: { readonly interval_ms: number; readonly env?: NodeJS.ProcessEnv }, run: (collector: Collector, children: Children, registered: readonly string[]) => Promise<void>) {
    const registry = registryHome(paths.map(path => ({ path })));
    const ids: string[] = [];
    const gates: (() => void)[] = [];
    const run_process = ((argv: readonly string[], options: { signal: AbortSignal }) => new Promise(resolve => {
      ids.push(argv[1]!);
      gates.push(() => resolve({ ok: true, stdout: JSON.stringify({ id: argv[1], ok: false, reason: 'architecture_map_failed' }) }));
      options.signal.addEventListener('abort', () => resolve({ ok: false, code: 'failed' }), { once: true });
    })) as never;
    const answer = async (index: number) => {
      await waitFor(() => ids.length > index, `child ${index} starts`, 1_000);
      gates[index]!();
      return ids[index]!;
    };
    const collector = startArchitectureMapCollector({ env: { ...registry.env, ...env }, watch_interval_ms: 40, run_process, interval_ms });
    try { await run(collector, { ids, answer }, registry.ids); }
    finally {
      await collector.close();
      rmSync(registry.home, { recursive: true, force: true });
    }
  }

  test('an edit in a checkout whose map a page reads starts one child for that checkout, and saves during that child start one more', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-architecture-watch-')));
    const [shown, other, trace] = [join(root, 'shown'), join(root, 'other'), join(root, 'git-trace.log')];
    mkdirSync(shown);
    git(shown, 'init', '--quiet', '--initial-branch=main');
    writeFileSync(join(shown, 'a.ts'), 'export const a = 0;\n');
    git(shown, 'add', '.');
    git(shown, 'commit', '--quiet', '-m', 'first');
    // Two worktrees of one commit.
    git(shown, 'worktree', 'add', '--quiet', '--detach', other);
    try {
      const checks = () => readFileSync(trace, 'utf8').split('built-in: git status').length;
      await withChildren([shown, other], { interval_ms: 60_000, env: { GIT_TRACE: trace } }, async (collector, { ids, answer }, [id]) => {
        await answer(0);
        await answer(1);
        await collector.settled();
        const save = (path: string, value: number) => writeFileSync(join(path, 'a.ts'), `export const a = ${value};\n`);
        /** Longer than the quiet period, so a change that counts has started its child. */
        const quiet = () => Bun.sleep(400);
        // No page reads a map, so an edit starts nothing.
        save(shown, 1);
        save(other, 1);
        await quiet();
        expect(ids).toHaveLength(2);

        // The page opens after the edit, and the check finds it.
        collector.read(id!);
        expect(await answer(2)).toBe(id!);
        await quiet();
        expect(ids).toHaveLength(3);

        // The same status text and the same size: only the time of the file moved.
        save(shown, 2);
        await waitFor(() => ids.length === 4, 'the second edit starts a child', 1_000);
        writeFileSync(join(shown, '0.ts'), '');
        for (let value = 0; value < 10; value += 1) { save(shown, value); await Bun.sleep(20); }
        await answer(3);
        await answer(4);
        await quiet();
        expect(ids).toHaveLength(5);

        // Staging changes no file, although git then lists the new file before the edited one. A revert and a commit change the checkout.
        git(shown, 'add', '.');
        await quiet();
        expect(ids).toHaveLength(5);
        git(shown, 'reset', '--quiet', '--hard');
        await answer(5);
        git(shown, 'commit', '--quiet', '--allow-empty', '-m', 'second');
        await answer(6);
        await quiet();
        expect(ids).toHaveLength(7);

        // A child can read an edit that is gone before the tree is quiet. The checkout then equals the
        // state before that child, and only a new child removes what the edit put on the map.
        collector.wake(id!);
        await waitFor(() => ids.length === 8, 'the asked child starts', 1_000);
        const before = checks();
        for (let value = 0; checks() < before + 3; value += 1) { save(shown, value); await Bun.sleep(10); }
        git(shown, 'reset', '--quiet', '--hard');
        await answer(7);
        await answer(8);
        await quiet();
        // The other worktree also has an edit, and no page reads its map.
        expect(ids.slice(2)).toEqual([id!, id!, id!, id!, id!, id!, id!]);
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test('a changed repository goes before the rest of a full cycle, and it holds up neither that cycle nor the next one', async () => {
    const roots = [0, 1, 2].map(() => realpathSync(mkdtempSync(join(tmpdir(), 'repo-harness-architecture-order-'))));
    try {
      await withChildren(roots, { interval_ms: 60_000 }, async (collector, { ids, answer }) => {
        await waitFor(() => ids.length === 1, 'the first child starts');
        const busy = ids[0]!;
        for (let child = 0; child < 4; child += 1) {
          await waitFor(() => ids.length > child, `child ${child} starts`);
          if (ids[child] === busy) collector.wake(busy);
          await answer(child);
        }
        await answer(4);
        await answer(5);
        await collector.settled();
        const [second, third] = [ids[2]!, ids[4]!];
        expect(new Set([busy, second, third]).size).toBe(3);
        // Each re-read leaves the next child to a repository that the cycle has not read. The last request gets a cycle of its own.
        expect(ids).toEqual([busy, busy, second, busy, third, busy]);
      });
      await withChildren(roots, { interval_ms: 300 }, async (collector, { ids, answer }) => {
        for (let child = 0; child < 3; child += 1) await answer(child);
        const busy = ids[0]!;
        collector.wake(busy);
        // A request is always open, so only the due time of the full cycle can give another repository a child.
        for (let child = 3; child < 60 && ids.slice(3).every(id => id === busy); child += 1) {
          collector.wake(busy);
          await Bun.sleep(20);
          await answer(child);
        }
        expect(ids.slice(3).some(id => id !== busy)).toBe(true);
      });
    } finally { for (const root of roots) rmSync(root, { recursive: true, force: true }); }
  });
});

test('operator diagram aborts an in-flight render on SIGTERM, waits for its cleanup and removes the handlers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'diagram-interrupt-'));
  const library = join(home, 'operator/render-capability/node_modules/@eraserlabs/diagrams');
  mkdirSync(library, { recursive: true });
  writeFileSync(join(library, 'package.json'), JSON.stringify({ version: RENDER_LIBRARY_VERSION }));
  writeFileSync(join(home, 'browser'), '');
  writeFileSync(join(home, 'block.json'), '{"entities":[]}');
  const env = { ...process.env, REPO_HARNESS_HOME: home, REPO_HARNESS_RENDER_BROWSER: join(home, 'browser') };
  const before = process.listenerCount('SIGTERM');
  const steps: string[] = [];
  const stdout = spyOn(process.stdout, 'write').mockImplementation(() => true);
  const previousExit = process.exitCode;
  try {
    const run = diagramCommand(join(home, 'block.json'), { env, render: async ({ signal }) => {
      steps.push('started');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
      await Bun.sleep(20);
      steps.push('cleaned');
      return { ok: false, kind: 'failed', reason: 'render_failed' };
    } });
    await waitFor(() => steps.includes('started'), 'render did not start');
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    process.emit('SIGTERM');
    await run;
    expect(steps).toEqual(['started', 'cleaned']);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  } finally {
    stdout.mockRestore();
    process.exitCode = previousExit ?? 0;
    rmSync(home, { recursive: true, force: true });
  }
});

describe('home board route', () => {
  const SUPERVISOR_KEY = 's'.repeat(43);
  const HOME = { status: '0 repositories, 0 owner waits', repositories: [], owner_waits: [], recent_merges: [], next_check_at: null };
  type Reply = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string };
  type Call = { readonly key: string; readonly op: string };
  const cleanups: (() => Promise<void> | void)[] = [];
  const seatNames = [SEAT_SANDBOX_ENV, SEAT_SANDBOX_POLICY_ENV, SEAT_ENV, SEAT_MAILBOX_KEY_ENV];

  afterEach(async () => {
    setSystemTime();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A stub mailbox service on the real socket protocol, with a fixture key in a disposable home. */
  async function fixture(options: { readonly listen?: boolean; readonly key?: boolean; readonly seat?: NodeJS.ProcessEnv } = {}) {
    // The runner can itself be a seat. The Operator under test is not one unless the case says so.
    const held = seatNames.map(name => [name, process.env[name]] as const);
    for (const name of seatNames) delete process.env[name];
    takeSeatMailboxKey({});
    cleanups.push(() => { for (const [name, value] of held) if (value !== undefined) process.env[name] = value; });
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'rh-home-')));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, REPO_HARNESS_HOME: home, ...options.seat };
    const paths = mailboxServicePaths(env);
    mkdirSync(paths.directory, { mode: 0o700 });
    if (options.key !== false) writeFileSync(paths.supervisorKeyPath, `${SUPERVISOR_KEY}\n`, { mode: 0o600 });
    const calls: Call[] = [];
    let grants = 0;
    const service = {
      reply: async ({ op }: Call): Promise<Reply> => {
        if (op === 'grant_bbs_home') return { ok: true, result: { key: String(++grants).padStart(43, 'g'), expires_at: Date.now() + 300_000 } };
        return { ok: true, result: op === 'bbs_home' ? HOME : null };
      },
    };
    if (options.listen !== false) {
      const sockets = new Set<Socket>();
      const stub = createSocketServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        let key: string | null = null;
        createInterface({ input: socket }).on('line', line => {
          const message = JSON.parse(line) as { op: string; key: string };
          if (key === null) { key = message.key; socket.write('{"ok":true}\n'); return; }
          const call = { key, op: message.op };
          calls.push(call);
          void service.reply(call).then(reply => { socket.write(`${JSON.stringify(reply)}\n`); });
        });
      });
      await new Promise<void>(ready => { stub.listen(paths.socketPath, ready); });
      cleanups.push(() => new Promise<void>(done => { for (const socket of sockets) socket.destroy(); stub.close(() => done()); }));
    }
    const server = await startOperatorServer({ port: 0, env, board_cache: PENDING_BOARD_CACHE });
    cleanups.push(() => server.close());
    const post = async (init: { readonly body?: string; readonly headers?: Record<string, string>; readonly query?: string } = {}) => {
      const response = await fetch(`${server.url}${OPERATOR_HOME_BBS_PATH}${init.query ?? ''}`, {
        method: 'POST', body: init.body ?? '{}',
        headers: { 'Content-Type': 'application/json', [OPERATOR_WRITE_TOKEN_HEADER]: server.write_token, ...init.headers },
      });
      const text = await response.text();
      return { status: response.status, text, code: (JSON.parse(text) as { error?: { code: string } }).error?.code, headers: response.headers };
    };
    return { env, home, paths, calls, service, server, post, ops: () => calls.map(call => call.op) };
  }

  test('one grant serves concurrent and later requests; each request reads the board; close revokes the grant once', async () => {
    const { calls, post, server, env } = await fixture();
    const first = await Promise.all([post(), post(), post()]);
    for (const reply of [...first, await post()]) {
      expect([reply.status, JSON.parse(reply.text), reply.headers.get('cache-control')]).toEqual([200, HOME, 'no-store']);
    }
    const grant = '1'.padStart(43, 'g');
    expect(calls).toEqual([{ key: SUPERVISOR_KEY, op: 'grant_bbs_home' }, ...Array.from({ length: 4 }, () => ({ key: grant, op: 'bbs_home' }))]);
    expect(existsSync(operatorAuditPath(env))).toBe(false);
    await Promise.all([server.close(), server.close()]);
    expect(calls.slice(5)).toEqual([{ key: grant, op: 'revoke_bbs_home' }]);
  });

  test('refuses an untrusted origin, a wrong token and every client input before any credential access', async () => {
    const { calls, post, server, paths } = await fixture();
    // An unreadable key changes the code of any request that reaches it.
    rmSync(paths.supervisorKeyPath);
    mkdirSync(paths.supervisorKeyPath);
    for (const [init, status, code] of [
      [{ headers: { Origin: 'http://attacker.example' } }, 403, 'origin_not_allowed'],
      [{ headers: { Origin: server.url } }, 403, 'origin_not_allowed'],
      [{ headers: { 'Sec-Fetch-Site': 'same-origin' } }, 403, 'origin_not_allowed'],
      [{ query: '?repository=1' }, 400, 'invalid_request'],
      [{ headers: { 'Content-Type': 'text/plain' } }, 415, 'unsupported_media_type'],
      [{ headers: { [OPERATOR_WRITE_TOKEN_HEADER]: 'wrong' } }, 403, 'write_token_invalid'],
      [{ body: '' }, 400, 'invalid_json'],
      [{ body: '[]' }, 400, 'invalid_body'],
      [{ body: '{"repository_id":"1"}' }, 400, 'invalid_body'],
      [{ body: '{"__proto__":{}}' }, 400, 'invalid_body'],
    ] as const) {
      const reply = await post(init);
      expect([init, reply.status, reply.code]).toEqual([init, status, code]);
    }
    for (const method of ['GET', 'HEAD']) {
      const reply = await fetch(server.url + OPERATOR_HOME_BBS_PATH, { method });
      expect([reply.status, reply.headers.get('allow')]).toEqual([405, 'POST']);
    }
    expect((await post()).code).toBe('supervisor_key_unreadable');
    expect(calls).toEqual([]);
  });

  test('a seat context is refused without a key read', async () => {
    for (const name of seatNames) {
      const { calls, post } = await fixture({ seat: { [name]: 'fixture' } });
      expect([name, (await post()).code]).toEqual([name, 'home_caller_forbidden']);
      expect(calls).toEqual([]);
    }
  });

  test('a revoked grant ends the request without a retry; only a new request asks the Supervisor again', async () => {
    const { calls, service, post, ops } = await fixture();
    expect((await post()).status).toBe(200);
    const serve = service.reply;
    service.reply = async call => call.op === 'bbs_home' ? { ok: false, error: 'mail_scope_denied' } : serve(call);
    expect(await post()).toMatchObject({ status: 403, code: 'home_access_ended' });
    expect(ops()).toEqual(['grant_bbs_home', 'bbs_home', 'bbs_home', 'revoke_bbs_home']);
    service.reply = async () => ({ ok: false, error: 'mail_scope_denied' });
    expect(await post()).toMatchObject({ status: 403, code: 'home_access_denied' });
    expect(calls.slice(4)).toEqual([{ key: SUPERVISOR_KEY, op: 'grant_bbs_home' }]);
  });

  test('an expired grant is not used again, and a board that arrives after expiry is not served', async () => {
    const { calls, service, post } = await fixture();
    const start = Date.now();
    setSystemTime(start);
    expect((await post()).status).toBe(200);
    setSystemTime(start + 300_000);
    expect((await post()).status).toBe(200);
    expect(calls.map(call => [call.op, call.key.at(-1)])).toEqual([
      ['grant_bbs_home', 's'], ['bbs_home', '1'], ['grant_bbs_home', 's'], ['bbs_home', '2'],
    ]);
    const serve = service.reply;
    service.reply = async call => { setSystemTime(start + 600_000); return serve(call); };
    expect(await post()).toMatchObject({ status: 403, code: 'home_access_ended' });
    expect(calls).toHaveLength(5);
  });

  test('a failed service step refuses with fixed text: no key, service error or path in the reply or the log', async () => {
    const { calls, service, post, home } = await fixture();
    const serve = service.reply;
    const key = 'k'.repeat(43);
    const secret = `leak ${key} ${home}`;
    const log = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const texts: string[] = [];
    try {
      for (const [op, reply, status, code] of [
        ['grant_bbs_home', { ok: false, error: 'mail_caller_unbound' }, 503, 'supervisor_key_rejected'],
        ['grant_bbs_home', { ok: false, error: secret }, 502, 'home_unavailable'],
        ['grant_bbs_home', { ok: true, result: { key: 'short', expires_at: Date.now() + 60_000 } }, 502, 'home_unavailable'],
        ['grant_bbs_home', { ok: true, result: { key, expires_at: Date.now() + 3_600_000 } }, 502, 'home_unavailable'],
        ['bbs_home', { ok: false, error: secret }, 502, 'home_unavailable'],
        ['bbs_home', { ok: true, result: { ...HOME, secret } }, 502, 'home_unavailable'],
      ] as const) {
        service.reply = async call => call.op === op ? reply : serve(call);
        const refused = await post();
        expect([refused.status, refused.code]).toEqual([status, code]);
        texts.push(refused.text);
      }
      texts.push(...log.mock.calls.map(call => String(call[0])));
    } finally { log.mockRestore(); }
    for (const hidden of [SUPERVISOR_KEY, key, '1'.padStart(43, 'g'), home]) expect(texts.join('\n')).not.toContain(hidden);
    // A grant that lives too long is given back at once.
    expect(calls.filter(call => call.op === 'revoke_bbs_home')).toEqual([{ key, op: 'revoke_bbs_home' }]);
  });

  test('reads are capped and share one pending grant; a grant that arrives during close is revoked and serves nothing', async () => {
    const { service, server, post, ops } = await fixture();
    const serve = service.reply;
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    service.reply = async call => { if (call.op === 'grant_bbs_home') await held; return serve(call); };
    const requests = Array.from({ length: 5 }, () => post());
    // The default cap is four, so the refusal proves that the other four wait for the grant.
    expect(await Promise.race(requests)).toMatchObject({ status: 503, code: 'busy' });
    await waitFor(() => ops().length === 1, 'the grant request did not arrive');
    const closing = server.close();
    release();
    expect((await Promise.all(requests)).map(reply => reply.code).sort()).toEqual(['busy', ...Array.from({ length: 4 }, () => 'server_closing')]);
    await closing;
    expect(ops()).toEqual(['grant_bbs_home', 'revoke_bbs_home']);
  });

  test('an absent service is reported and never started', async () => {
    for (const options of [{ listen: false }, { listen: false, key: false }]) {
      const { post, paths } = await fixture(options);
      expect(await post()).toMatchObject({ status: 503, code: 'supervisor_not_running' });
      expect(readdirSync(paths.directory)).toEqual(options.key === false ? [] : ['supervisor.key']);
    }
  });

  test('factory reads use a dedicated grant_factory_home lease even when grant_bbs_home is denied, and revoke on close', async () => {
    const { calls, service, server, post } = await fixture();
    const factoryHome = {
      status: '0 repositories, 0 owner waits', repositories: [], owner_waits: [], recent_merges: [], next_check_at: null,
      factory: { protocol: 2, observed_at: '2027-01-01T00:00:00.000Z', repositories: [{
        repository_id: '501', operator_repository_id: 'repo_0123456789abcdef',
        pm: { state: 'idle', observed_at: '2027-01-01T00:00:00.000Z' }, workers: [], workers_observed_at: null,
      }] },
    };
    const factoryGrant = 'f'.repeat(43);
    service.reply = async ({ op }) => {
      if (op === 'grant_bbs_home') return { ok: false, error: 'mail_scope_denied' };
      if (op === 'grant_factory_home') return { ok: true, result: { key: factoryGrant, expires_at: Date.now() + 300_000 } };
      if (op === 'factory_home') return { ok: true, result: factoryHome };
      return { ok: true, result: null };
    };
    expect(await post()).toMatchObject({ status: 403, code: 'home_access_denied' });
    const live = await post({ body: '{"factory":true}' });
    expect([live.status, JSON.parse(live.text)]).toEqual([200, factoryHome]);
    expect(calls).toEqual([
      { key: SUPERVISOR_KEY, op: 'grant_bbs_home' },
      { key: SUPERVISOR_KEY, op: 'grant_factory_home' },
      { key: factoryGrant, op: 'factory_home' },
    ]);
    await server.close();
    expect(calls.slice(3)).toEqual([{ key: factoryGrant, op: 'revoke_bbs_home' }]);
  });
});
