import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ANTIGRAVITY_ACP_LOGIN_COMMAND, ANTIGRAVITY_ACP_PACKAGE_URL,
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH as STATUS_PATH,
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_INSTALL_ROUTE, OPERATOR_SETTINGS_ANTIGRAVITY_ACP_LOGIN_ROUTE,
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PERMISSIONS_ROUTE, OPERATOR_SETTINGS_ANTIGRAVITY_ACP_TOOL_ACTIVITY_ROUTE,
  decodeAntigravityAcpStatus, type AntigravityAcpStatusV1,
} from '../../src/core/operator/antigravity-acp';
import type { OperatorAntigravityAcpAdapter } from '../../src/effects/operator/antigravity-acp-route';
import { OPERATOR_ROUTES, startOperatorServer } from '../../src/effects/operator/server';
import { tmpWorkspace } from '../helpers/repo-fixture';

const status: AntigravityAcpStatusV1 = {
  protocol: 1, package_url: ANTIGRAVITY_ACP_PACKAGE_URL,
  pi: { installed: false, version: null },
  package: { installed: false, configured: false, version: null, pinned_version: '1.2.3', source: 'npm:provider@1.2.3', configured_source: null, pin_matches: false, managed_by_rh: false },
  acp_runtime: { installed: false, version: null, source: 'missing' },
  permission_mode: { configured: 'absent', effective: 'yolo', recommended: 'yolo' },
  tool_activity: { configured: 'absent', effective: 'compact', recommended: 'full' },
  auth: { status: 'unknown', model_count: 0, models: [], detail: null },
  login: { herdr_available: false, commands: { install: 'pi install npm:provider@1.2.3', login: ['pi', ANTIGRAVITY_ACP_LOGIN_COMMAND], setup: ['pi', '/antigravity-acp setup'] } },
};
const step = { status: 'ok', detail: 'Installed.', created: true, source: status.package.source } as const;
const routes = [
  { name: 'install', pattern: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_INSTALL_ROUTE, body: {}, invalid: [{ extra: true }], response: { status, step } },
  { name: 'permissions', pattern: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PERMISSIONS_ROUTE, body: { mode: 'auto_edit' }, invalid: [{ mode: 'invalid' }, { mode: 'auto_edit', extra: true }], response: { status } },
  { name: 'tool-activity', pattern: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_TOOL_ACTIVITY_ROUTE, body: { mode: 'full' }, invalid: [{ mode: 'verbose' }, { mode: 'full', extra: true }], response: { status } },
  { name: 'login', pattern: OPERATOR_SETTINGS_ANTIGRAVITY_ACP_LOGIN_ROUTE, body: { space: 'sp1' }, invalid: [{ space: '../sp1' }, { space: 'x'.repeat(129) }, { extra: true }], response: { launched: true, terminal: 't1', command: ANTIGRAVITY_ACP_LOGIN_COMMAND } },
] as const;

test('Antigravity ACP write routes match inventory and share admission and closed payload validation', async () => {
  const home = tmpWorkspace('operator-acp-http-');
  writeFileSync(join(home, 'index.html'), '<!doctype html><main>Operator</main>');
  const calls: unknown[][] = [];
  const adapter: OperatorAntigravityAcpAdapter = {
    async readStatus() { return status; },
    async installPackage() { calls.push(['install']); return { status, step }; },
    async setPermissionMode(mode) { calls.push(['permissions', mode]); return { status }; },
    async setToolActivityMode(mode) { calls.push(['tool-activity', mode]); return { status }; },
    async launchLogin(space) { calls.push(['login', space]); return { launched: true, terminal: 't1', command: ANTIGRAVITY_ACP_LOGIN_COMMAND }; },
  };
  const server = await startOperatorServer({ port: 0, env: { HOME: home }, static_root: home, antigravity_acp: adapter });
  try {
    expect(OPERATOR_ROUTES).toContainEqual({ id: 'settings_antigravity_acp', method: 'GET', pattern: STATUS_PATH, write: false });
    const get = await fetch(`${server.url}${STATUS_PATH}`);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual(status);
    const cookie = (await fetch(`${server.url}/`)).headers.get('set-cookie')!.split(';')[0]!;
    for (const route of routes) {
      expect(OPERATOR_ROUTES).toContainEqual({ id: `settings_antigravity_acp_${route.name.replace('-', '_')}`, method: 'POST', pattern: route.pattern.source, write: true });
      const post = (fields: object, omit?: string, request_id = randomUUID()) => {
        const headers = new Headers({ origin: server.url, 'sec-fetch-site': 'same-origin', cookie, 'content-type': 'application/json' });
        if (omit) headers.delete(omit);
        return fetch(`${server.url}${STATUS_PATH}/${route.name}`, { method: 'POST', headers, body: JSON.stringify({ request_id, ...fields }) });
      };
      for (const [header, code] of [['origin', 'origin_required'], ['sec-fetch-site', 'fetch_site_not_allowed'], ['cookie', 'write_token_invalid']]) {
        const response = await post(route.body, header);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
      for (const fields of route.invalid) {
        const response = await post(fields);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: 'invalid_body' } });
      }
      const missingId = await post({ ...route.body, request_id: undefined });
      expect(missingId.status).toBe(400);
      expect(await missingId.json()).toMatchObject({ error: { code: 'invalid_request_id' } });
      const requestId = randomUUID();
      for (const id of [requestId, requestId]) {
        const response = await post(route.body, undefined, id);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(route.response);
      }
    }
    expect(calls).toEqual([['install'], ['permissions', 'auto_edit'], ['tool-activity', 'full'], ['login', 'sp1']]);
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Antigravity ACP tool activity status requires a closed object and recommends full', () => {
  const { tool_activity, ...withoutActivity } = status;
  for (const invalid of [
    withoutActivity,
    { ...status, tool_activity: { ...tool_activity, extra: true } },
    { ...status, tool_activity: { ...tool_activity, recommended: 'compact' } },
  ]) {
    expect(() => decodeAntigravityAcpStatus(invalid)).toThrow();
  }
});

test('Antigravity ACP tool activity writes require the adapter', async () => {
  const home = tmpWorkspace('operator-acp-unavailable-');
  writeFileSync(join(home, 'index.html'), '<!doctype html><main>Operator</main>');
  const server = await startOperatorServer({ port: 0, env: { HOME: home }, static_root: home });
  try {
    const cookie = (await fetch(`${server.url}/`)).headers.get('set-cookie')!.split(';')[0]!;
    const response = await fetch(`${server.url}${STATUS_PATH}/tool-activity`, {
      method: 'POST',
      headers: { origin: server.url, 'sec-fetch-site': 'same-origin', cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: randomUUID(), mode: 'full' }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'antigravity_acp_unavailable' } });
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('Antigravity ACP status requires the adapter and rechecks its nested response', async () => {
  const invalid: OperatorAntigravityAcpAdapter = {
    async readStatus() { return { ...status, auth: { ...status.auth, extra: true } }; },
    async installPackage() { throw new Error('unexpected install'); },
    async setPermissionMode() { throw new Error('unexpected permission write'); },
    async setToolActivityMode() { throw new Error('unexpected tool activity write'); },
    async launchLogin() { throw new Error('unexpected login'); },
  };
  for (const [adapter, expected] of [[undefined, 503], [invalid, 500]] as const) {
    const server = await startOperatorServer({ port: 0, antigravity_acp: adapter });
    try {
      const res = await fetch(`${server.url}${STATUS_PATH}`);
      expect(res.status).toBe(expected);
      expect(await res.json()).toMatchObject({ error: { code: adapter ? 'operator_server_unavailable' : 'antigravity_acp_unavailable' } });
    } finally { await server.close(); }
  }
});
