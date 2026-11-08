/**
 * The pure parts of the startup contract with the installed CLI: the login
 * shell environment, the `operator serve` URL line and the `/healthz`
 * protocol. Each decoder accepts one exact shape and rejects everything else.
 */

/** The desktop integration protocol this shell supports (repo-harness `/healthz.protocol`). */
export const SUPPORTED_PROTOCOL = 3;
export const OPERATOR_SERVICE = 'repo-harness-operator';

/** The shell prints the marker before and after `env -0`, so `.zshrc` output on either side is dropped. */
export function loginShellCommand(marker: string): string {
  return `printf '%s' '${marker}'; /usr/bin/env -0; printf '%s' '${marker}'`;
}

export type LoginShellParse =
  | { readonly ok: true; readonly env: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly code: 'login_shell_marker_missing' | 'login_shell_output_invalid' };

/** `null` while the closing marker has not arrived yet. */
export function parseLoginShellOutput(stdout: string, marker: string): LoginShellParse | null {
  const start = stdout.indexOf(marker);
  if (start === -1) return null;
  const end = stdout.indexOf(marker, start + marker.length);
  if (end === -1) return null;
  const env: Record<string, string> = {};
  for (const entry of stdout.slice(start + marker.length, end).split('\0')) {
    if (entry === '') continue;
    const equals = entry.indexOf('=');
    if (equals <= 0) return { ok: false, code: 'login_shell_output_invalid' };
    env[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  return { ok: true, env };
}

/** The first stdout line of `operator serve --port 0` is exactly `http://127.0.0.1:<port>`. */
export function parseServeUrl(line: string): string | null {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/u.exec(line);
  if (match === null) return null;
  const port = Number(match[1]);
  return port >= 1 && port <= 65_535 ? line : null;
}

/** Renderer navigation may stay on the server or send an http(s) URL to the browser. */
export function navigationTarget(url: string, origin: string): 'server' | 'external' | 'deny' {
  const target = URL.parse(url);
  if (target === null || (target.protocol !== 'http:' && target.protocol !== 'https:')) return 'deny';
  return target.origin === origin ? 'server' : 'external';
}

export type HealthCheck =
  | { readonly kind: 'supported'; readonly version: string }
  | { readonly kind: 'server_older' | 'server_newer'; readonly protocol: number; readonly version: string | null }
  | { readonly kind: 'invalid' };

/** Exact protocol match only: no range and no older protocol path. */
export function checkHealth(body: unknown): HealthCheck {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { kind: 'invalid' };
  const health = body as Record<string, unknown>;
  if (health.ok !== true || health.service !== OPERATOR_SERVICE || !Number.isInteger(health.protocol)) return { kind: 'invalid' };
  const protocol = health.protocol as number;
  const version = typeof health.version === 'string' ? health.version : null;
  if (protocol === SUPPORTED_PROTOCOL) return version === null ? { kind: 'invalid' } : { kind: 'supported', version };
  return { kind: protocol < SUPPORTED_PROTOCOL ? 'server_older' : 'server_newer', protocol, version };
}
