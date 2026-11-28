import { isRecord } from '../evidence/is-record';
import { HC_LOCAL_ADDRESS } from '../terminal/hc-address';

export const OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH = '/api/v1/settings/antigravity-acp';
export const OPERATOR_SETTINGS_ANTIGRAVITY_ACP_INSTALL_ROUTE = /^\/api\/v1\/settings\/antigravity-acp\/install$/u;
export const OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PERMISSIONS_ROUTE = /^\/api\/v1\/settings\/antigravity-acp\/permissions$/u;
export const OPERATOR_SETTINGS_ANTIGRAVITY_ACP_TOOL_ACTIVITY_ROUTE = /^\/api\/v1\/settings\/antigravity-acp\/tool-activity$/u;
export const OPERATOR_SETTINGS_ANTIGRAVITY_ACP_LOGIN_ROUTE = /^\/api\/v1\/settings\/antigravity-acp\/login$/u;

export const ANTIGRAVITY_ACP_PACKAGE_URL = 'https://pi.dev/packages/pi-antigravity-acp-provider';
export const ANTIGRAVITY_ACP_LOGIN_COMMAND = '/login antigravity-acp';
const PERMISSION_MODES = ['yolo', 'auto_edit', 'default'] as const;
const TOOL_ACTIVITY_MODES = ['off', 'compact', 'full'] as const;
export type AntigravityAcpPermissionMode = typeof PERMISSION_MODES[number];
export type AntigravityAcpToolActivityMode = typeof TOOL_ACTIVITY_MODES[number];

function invalid(field: string): never {
  throw new Error(`Invalid Antigravity ACP ${field}.`);
}

function closed(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isRecord(value) || required.some(key => !Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) return invalid('fields');
  return value;
}

function literal<const T extends string | number | boolean>(value: unknown, ...choices: readonly T[]): T {
  return choices.find(choice => choice === value) ?? invalid('value');
}

function flag(value: unknown): boolean {
  return literal(value, true, false);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : invalid('text');
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function textList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map(text) : invalid('list');
}

export function decodeAntigravityAcpPermissionMode(value: unknown): AntigravityAcpPermissionMode {
  return literal(value, ...PERMISSION_MODES);
}

export function decodeAntigravityAcpToolActivityMode(value: unknown): AntigravityAcpToolActivityMode {
  return literal(value, ...TOOL_ACTIVITY_MODES);
}

export function decodeAntigravityAcpStatus(value: unknown) {
  const status = closed(value, ['protocol', 'package_url', 'pi', 'package', 'acp_runtime', 'permission_mode', 'tool_activity', 'auth', 'login']);
  const pi = closed(status.pi, ['installed', 'version']);
  const pkg = closed(status.package, ['installed', 'configured', 'version', 'pinned_version', 'source', 'configured_source', 'pin_matches', 'managed_by_rh']);
  const runtime = closed(status.acp_runtime, ['installed', 'version', 'source']);
  const permission = closed(status.permission_mode, ['configured', 'effective', 'recommended']);
  const toolActivity = closed(status.tool_activity, ['configured', 'effective', 'recommended']);
  const auth = closed(status.auth, ['status', 'model_count', 'models', 'detail']);
  const login = closed(status.login, ['herdr_available', 'commands']);
  const commands = closed(login.commands, ['install', 'login', 'setup']);
  const models = textList(auth.models);
  if (auth.model_count !== models.length) return invalid('model count');
  return {
    protocol: literal(status.protocol, 1),
    package_url: literal(status.package_url, ANTIGRAVITY_ACP_PACKAGE_URL),
    pi: { installed: flag(pi.installed), version: nullableText(pi.version) },
    package: {
      installed: flag(pkg.installed), configured: flag(pkg.configured), version: nullableText(pkg.version),
      pinned_version: text(pkg.pinned_version), source: text(pkg.source), configured_source: nullableText(pkg.configured_source),
      pin_matches: flag(pkg.pin_matches), managed_by_rh: flag(pkg.managed_by_rh),
    },
    acp_runtime: { installed: flag(runtime.installed), version: nullableText(runtime.version), source: literal(runtime.source, 'managed', 'env', 'path', 'missing') },
    permission_mode: {
      configured: literal(permission.configured, ...PERMISSION_MODES, 'unrecognized', 'unreadable', 'absent'),
      effective: literal(permission.effective, ...PERMISSION_MODES, 'unknown'),
      recommended: literal(permission.recommended, 'yolo'),
    },
    tool_activity: {
      configured: literal(toolActivity.configured, ...TOOL_ACTIVITY_MODES, 'unrecognized', 'unreadable', 'absent'),
      effective: literal(toolActivity.effective, ...TOOL_ACTIVITY_MODES, 'unknown'),
      recommended: literal(toolActivity.recommended, 'full'),
    },
    auth: { status: literal(auth.status, 'authenticated', 'unauthenticated', 'unknown'), model_count: models.length, models, detail: nullableText(auth.detail) },
    login: { herdr_available: flag(login.herdr_available), commands: { install: text(commands.install), login: textList(commands.login), setup: textList(commands.setup) } },
  };
}

export type AntigravityAcpStatusV1 = ReturnType<typeof decodeAntigravityAcpStatus>;

export function decodeAntigravityAcpInstallRequest(value: unknown): Record<string, never> {
  closed(value, []);
  return {};
}

export function decodeAntigravityAcpPermissionsRequest(value: unknown) {
  return { mode: decodeAntigravityAcpPermissionMode(closed(value, ['mode']).mode) };
}

export function decodeAntigravityAcpToolActivityRequest(value: unknown) {
  return { mode: decodeAntigravityAcpToolActivityMode(closed(value, ['mode']).mode) };
}

export function decodeAntigravityAcpLoginRequest(value: unknown): { space?: string } {
  const body = closed(value, [], ['space']);
  if (!Object.hasOwn(body, 'space')) return {};
  const space = text(body.space);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(space)) return invalid('space ID');
  return { space };
}

export function decodeAntigravityAcpInstallResponse(value: unknown) {
  const body = closed(value, ['status', 'step']);
  const step = closed(body.step, ['status', 'detail', 'created', 'source']);
  return {
    status: decodeAntigravityAcpStatus(body.status),
    step: { status: literal(step.status, 'ok', 'skipped', 'failed'), detail: text(step.detail), created: flag(step.created), source: text(step.source) },
  };
}

export function decodeAntigravityAcpPermissionsResponse(value: unknown) {
  return { status: decodeAntigravityAcpStatus(closed(value, ['status']).status) };
}

export function decodeAntigravityAcpToolActivityResponse(value: unknown) {
  return { status: decodeAntigravityAcpStatus(closed(value, ['status']).status) };
}

export function decodeAntigravityAcpLoginResponse(value: unknown) {
  const body = closed(value, ['launched', 'terminal', 'command']);
  const terminal = text(body.terminal);
  if (!HC_LOCAL_ADDRESS.test(terminal)) return invalid('terminal ID');
  return { launched: literal(body.launched, true), terminal, command: literal(body.command, ANTIGRAVITY_ACP_LOGIN_COMMAND) };
}

export type AntigravityAcpInstallResponse = ReturnType<typeof decodeAntigravityAcpInstallResponse>;
export type AntigravityAcpPermissionsResponse = ReturnType<typeof decodeAntigravityAcpPermissionsResponse>;
export type AntigravityAcpToolActivityResponse = ReturnType<typeof decodeAntigravityAcpToolActivityResponse>;
export type AntigravityAcpLoginResponse = ReturnType<typeof decodeAntigravityAcpLoginResponse>;
