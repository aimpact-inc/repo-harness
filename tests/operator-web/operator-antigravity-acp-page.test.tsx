import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ANTIGRAVITY_ACP_LOGIN_COMMAND, ANTIGRAVITY_ACP_PACKAGE_URL, OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH,
  decodeAntigravityAcpStatus, type AntigravityAcpPermissionMode, type AntigravityAcpStatusV1,
} from '../../src/core/operator/antigravity-acp';
import { OperatorApp, type OperatorAppProps } from '../../src/operator-web/App';
import { fetchAntigravityAcpStatus, postAntigravityAcpLogin } from '../../src/operator-web/antigravity-acp';
import { fixtureProps } from '../../src/operator-web/fixtures';
import { resolveInitialLocale } from '../../src/operator-web/i18n';
import { DEFAULT_LOCATION, parseWorkspaceLocation, workspaceHash } from '../../src/operator-web/workspace-location';

const PATH = OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH;
const INSTALL = 'pi install npm:pi-antigravity-acp-provider@0.1.23';
const MODELS = ['gemini-4-carbon', 'gemini-4-neon'];
const OFFLINE_DETAIL = 'Pi listed models in offline mode. Run /antigravity-acp status in Pi to verify live sign-in.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const installed = decodeAntigravityAcpStatus({
  protocol: 1,
  package_url: ANTIGRAVITY_ACP_PACKAGE_URL,
  pi: { installed: true, version: '0.81.0' },
  package: { installed: true, configured: true, version: '0.1.23', pinned_version: '0.1.23', source: 'npm:pi-antigravity-acp-provider@0.1.23', configured_source: 'npm:pi-antigravity-acp-provider@0.1.23', pin_matches: true, managed_by_rh: true },
  acp_runtime: { installed: true, version: '1.2.3', source: 'managed' },
  permission_mode: { configured: 'yolo', effective: 'yolo', recommended: 'yolo' },
  tool_activity: { configured: 'full', effective: 'full', recommended: 'full' },
  auth: { status: 'unauthenticated', model_count: 0, models: [], detail: null },
  login: { herdr_available: true, commands: { install: INSTALL, login: ['pi', ANTIGRAVITY_ACP_LOGIN_COMMAND], setup: ['pi', '/antigravity-acp setup'] } },
});
const uninstalled = decodeAntigravityAcpStatus({
  ...installed,
  package: { ...installed.package, installed: false, configured: false, configured_source: null, version: null, pin_matches: false, managed_by_rh: false },
  auth: { ...installed.auth, status: 'unknown' },
});
const discovered = decodeAntigravityAcpStatus({
  ...installed, auth: { status: 'unknown', models: MODELS, model_count: MODELS.length, detail: OFFLINE_DETAIL },
});

let root: Root | null;
let window: Window;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  root = null;
  window = new Window({ url: 'http://127.0.0.1:4318/' });
  Object.assign(globalThis, {
    window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, Event: window.Event,
    MouseEvent: window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true,
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  await window.happyDOM.abort();
  globalThis.fetch = originalFetch;
});

const json = (body: unknown, status = 200) => Response.json(body, { status });
const serve = (handler: (path: string, init?: RequestInit) => Response | Promise<Response>) => {
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init), { preconnect: originalFetch.preconnect });
};
const read = (status: AntigravityAcpStatusV1): NonNullable<OperatorAppProps['readAntigravityAcp']> => async () => ({ state: 'ok', status });

async function mount(props: OperatorAppProps = {}, hash = '#antigravity-acp') {
  window.location.hash = hash;
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<OperatorApp {...fixtureProps('busy')} initialLocale="en" {...props} />));
}

const page = () => document.querySelector<HTMLElement>('[data-antigravity-acp-page]')!;
const section = (name: string) => page().querySelector<HTMLElement>(`[aria-labelledby="acp-${name}"]`)!;
const button = (label: string, scope: ParentNode = page()) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.trim() === label)!;
const click = (element: HTMLElement) => act(async () => element.click());
const permission = () => section('permission').querySelector('select')!;
async function saveMode(mode: AntigravityAcpPermissionMode) {
  await act(async () => {
    permission().value = mode;
    permission().dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click(button('Save', section('permission')));
}

test('installs the pinned package through the write channel and refreshes status', async () => {
  let current = uninstalled;
  let reads = 0;
  let request: RequestInit | undefined;
  const response = Promise.withResolvers<Response>();
  serve((path, init) => {
    if (path === `${PATH}/install`) {
      request = init;
      return response.promise;
    }
    expect(path).toBe(PATH);
    reads++;
    return json(current);
  });
  const clipboard: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { clipboard.push(text); } } });
  await mount();
  const plugin = section('plugin');
  expect(plugin.querySelector('a')?.href).toBe(ANTIGRAVITY_ACP_PACKAGE_URL);
  expect(plugin.querySelector('[data-command] code')?.textContent).toBe(INSTALL);
  await click(plugin.querySelector<HTMLButtonElement>('[data-command] button')!);
  expect(clipboard).toEqual([INSTALL]);
  await click(button('Install', plugin));
  expect(request?.method).toBe('POST');
  expect(request?.credentials).toBe('same-origin');
  expect(JSON.parse(String(request?.body))).toEqual({ request_id: expect.stringMatching(UUID) });
  expect(button('Install', plugin).disabled).toBe(true);
  expect(plugin.textContent).toContain('An Antigravity ACP action is in progress.');
  current = installed;
  await act(async () => response.resolve(json({ status: installed, step: { status: 'ok', detail: 'Pi verified the installed package.', created: true, source: installed.package.source } })));
  expect(reads).toBe(2);
  expect(button('Repair', plugin).disabled).toBe(false);
  expect(plugin.textContent).toContain('Pi verified the installed package.');
});

test('explains why install is disabled when Pi is missing', async () => {
  await mount({ readAntigravityAcp: read({ ...uninstalled, pi: { installed: false, version: null } }) });
  const install = button('Install');
  expect(install.disabled).toBe(true);
  expect(document.getElementById(install.getAttribute('aria-describedby')!)?.textContent).toBe('Install Pi CLI first.');
});

test('launches terminal login and re-checks offline model discovery without claiming live sign-in', async () => {
  let current = installed;
  const requests: unknown[] = [];
  serve((path, init) => {
    if (path === `${PATH}/login`) {
      requests.push(JSON.parse(String(init?.body)));
      return json({ launched: true, terminal: 't12', command: ANTIGRAVITY_ACP_LOGIN_COMMAND });
    }
    return json(current);
  });
  await mount();
  const login = section('login');
  expect(login.textContent).toContain('Not signed in');
  await click(button('Trigger Login in Terminal', login));
  expect(requests).toEqual([{ request_id: expect.stringMatching(UUID) }]);
  expect(login.querySelector('[role="status"]')?.textContent).toBe('Opened terminal t12.');
  current = discovered;
  await click(button('Re-check', login));
  expect(login.textContent).toContain('Unknown');
  expect(login.textContent).toContain(OFFLINE_DETAIL);
  expect([...login.querySelectorAll('ul li')].map(chip => chip.textContent)).toEqual(MODELS);
});

test('shows the Herdr refusal with the manual login and setup commands still available', async () => {
  serve((path) => {
    expect(path).toBe(`${PATH}/login`);
    return json({ error: { code: 'herdr_unavailable', message: 'Herdr.app or hc is unavailable.', next_action: 'Open Herdr.app and ensure hc is on PATH.' } }, 503);
  });
  await mount({ readAntigravityAcp: read({ ...installed, login: { ...installed.login, herdr_available: false } }) });
  await click(button('Trigger Login in Terminal'));
  const login = section('login');
  expect(login.textContent).toContain('Herdr.app or hc is unavailable.');
  expect(login.textContent).toContain('Open Herdr.app and ensure hc is on PATH.');
  expect([...login.querySelectorAll('[data-command] code')].map(command => command.textContent)).toEqual(['pi', ANTIGRAVITY_ACP_LOGIN_COMMAND, '/antigravity-acp setup']);
});

test('retries an unconfirmed login with the original request ID', async () => {
  const requests: unknown[] = [];
  serve((path, init) => {
    expect(path).toBe(`${PATH}/login`);
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) throw new Error('Connection lost');
    return json({ error: {
      code: 'reconcile_required', message: 'The action may have run, but its result is not recorded.',
      next_action: 'Check the target state before you retry. Do not send the request again with a new request_id.',
    } }, 409);
  });
  await mount({ readAntigravityAcp: read(installed) });
  const launch = button('Trigger Login in Terminal');
  await click(launch);
  expect(section('login').textContent).toContain('No reply from the operator service.');
  await click(launch);
  expect(section('login').textContent).toContain('The action may have run, but its result is not recorded.');
  await click(launch);
  expect(requests).toHaveLength(3);
  expect(requests).toEqual(Array(3).fill(requests[0]));
});

test('renders authenticated models and saves permission mode without accepting an older read', async () => {
  const authenticated = decodeAntigravityAcpStatus({ ...discovered, auth: { ...discovered.auth, status: 'authenticated', detail: null } });
  const saved = decodeAntigravityAcpStatus({ ...authenticated, permission_mode: { configured: 'auto_edit', effective: 'auto_edit', recommended: 'yolo' } });
  const olderRead = Promise.withResolvers<Awaited<ReturnType<typeof fetchAntigravityAcpStatus>>>();
  let reads = 0;
  const requests: unknown[] = [];
  serve((path, init) => {
    expect(path).toBe(`${PATH}/permissions`);
    requests.push(JSON.parse(String(init?.body)));
    return json({ status: saved });
  });
  await mount({ readAntigravityAcp: signal => {
    reads++;
    if (reads === 2) return olderRead.promise;
    return read(reads === 1 ? authenticated : saved)(signal);
  } });
  expect(section('login').textContent).toContain('Authenticated');
  expect([...section('login').querySelectorAll('ul li')].map(chip => chip.textContent)).toEqual(MODELS);
  expect([...permission().options].map(option => option.value)).toEqual(['yolo', 'auto_edit', 'default']);
  expect(section('runtime').textContent).toContain('agy_acp_server.par');
  expect(section('runtime').textContent).toContain('1.2.3');
  expect(section('runtime').textContent).toContain('Managed');
  expect(section('runtime').textContent).toContain('1× standard quota');
  await click(button('Re-check'));
  await saveMode('auto_edit');
  await act(async () => olderRead.resolve({ state: 'ok', status: authenticated }));
  expect(requests).toEqual([{ mode: 'auto_edit', request_id: expect.stringMatching(UUID) }]);
  expect(permission().value).toBe('auto_edit');
  expect(section('permission').textContent).toContain('Other modes may pause Antigravity ACP for permission prompts.');
});

test('sends a new permission request when a successful save supersedes a lost reply', async () => {
  let current = installed;
  const requests: Array<{ request_id: string; mode: AntigravityAcpPermissionMode }> = [];
  const recorded = new Map<string, AntigravityAcpStatusV1>();
  serve((path, init) => {
    if (path === PATH) return json(current);
    expect(path).toBe(`${PATH}/permissions`);
    const request = JSON.parse(String(init?.body)) as typeof requests[number];
    requests.push(request);
    const replay = recorded.get(request.request_id);
    if (replay) return json({ status: replay });
    current = { ...current, permission_mode: { ...current.permission_mode, configured: request.mode, effective: request.mode } };
    recorded.set(request.request_id, current);
    if (requests.length === 1) throw new Error('Connection lost after the save');
    return json({ status: current });
  });
  await mount();
  await saveMode('auto_edit');
  expect(section('permission').textContent).toContain('No reply from the operator service.');
  await saveMode('default');
  expect(permission().value).toBe('default');
  await saveMode('auto_edit');
  expect(requests.map(request => request.mode)).toEqual(['auto_edit', 'default', 'auto_edit']);
  expect(requests[2]?.request_id).not.toBe(requests[0]?.request_id);
  expect(permission().value).toBe('auto_edit');
});

test('rejects undeclared response fields at the client boundary', async () => {
  const signal = new AbortController().signal;
  serve(path => path === PATH ? json({ ...installed, extra: true }) : json({ launched: true, terminal: 't12', command: ANTIGRAVITY_ACP_LOGIN_COMMAND, extra: true }));
  expect(await fetchAntigravityAcpStatus(signal)).toEqual({ state: 'invalid' });
  expect(await postAntigravityAcpLogin({ request_id: crypto.randomUUID() })).toEqual({ state: 'unreadable' });
});

test.each([
  { language: 'en', title: 'Antigravity ACP', jump: 'Configure Antigravity ACP', warning: 'The permission configuration is unreadable.' },
  { language: 'zh-CN', title: 'Antigravity ACP 设置', jump: '配置 Antigravity ACP', warning: '无法读取权限配置。' },
])('opens the localized setup workspace from Agents in $language', async ({ language, title, jump, warning }) => {
  const location = { workspace: 'antigravity-acp', module: null, item: null } as const;
  expect(parseWorkspaceLocation('#antigravity-acp')).toEqual(location);
  expect(parseWorkspaceLocation('#antigravity-acp/pi')).toEqual(DEFAULT_LOCATION);
  expect(workspaceHash(location)).toBe('#antigravity-acp');
  await mount({
    initialLocale: resolveInitialLocale({ stored: null, language }),
    readAntigravityAcp: read({ ...installed, permission_mode: { configured: 'unreadable', effective: 'unknown', recommended: 'yolo' } }),
  }, '#agents');
  const link = document.querySelector<HTMLAnchorElement>('main a[href="#antigravity-acp"]')!;
  expect(link.textContent).toBe(jump);
  await click(link);
  expect(window.location.hash).toBe('#antigravity-acp');
  expect(page().querySelector('h1')?.textContent).toBe(title);
  expect(document.querySelector('[aria-labelledby="nav-group-setup"] [aria-current="page"]')?.textContent).toBe(title);
  expect(section('permission').textContent).toContain(warning);
});
