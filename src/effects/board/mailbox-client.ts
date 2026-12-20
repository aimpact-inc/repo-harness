import { spawnSync } from 'node:child_process';
import { SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { mailboxServicePaths } from './mailbox-paths';

export type MailboxClientResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string };

const CLIENT_TIMEOUT_MS = 3_000;
const SPAWN_TIMEOUT_GRACE_MS = 1_000;

const CLIENT_RUNNER = `
const fs = require('node:fs');
const net = require('node:net');
const fail = (error) => { try { fs.writeSync(1, JSON.stringify({ ok: false, error })); } finally { process.exit(0); } };
let payload;
try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { fail('mailbox_client_failed'); }
if (!payload || typeof payload.socketPath !== 'string' || typeof payload.key !== 'string' || !payload.request || typeof payload.request !== 'object') {
  fail('mailbox_client_failed');
}
let settled = false;
const finish = (value) => { if (settled) return; settled = true; try { fs.writeSync(1, JSON.stringify(value)); } finally { process.exit(0); } };
let socket;
try { socket = net.createConnection(payload.socketPath); } catch { finish({ ok: false, error: 'mailbox_daemon_unavailable' }); }
socket.setEncoding('utf8');
socket.setTimeout(typeof payload.timeoutMs === 'number' && payload.timeoutMs > 0 ? payload.timeoutMs : ${CLIENT_TIMEOUT_MS}, () => finish({ ok: false, error: 'mailbox_client_timeout' }));
socket.on('error', (error) => {
  const code = error && typeof error.code === 'string' ? error.code : '';
  finish({ ok: false, error: code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK' ? 'mailbox_daemon_unavailable' : 'mailbox_client_failed' });
});
let stage = 0;
let buffer = '';
socket.on('connect', () => {
  socket.write(JSON.stringify({ op: 'authenticate', key: payload.key }) + '\\n');
});
socket.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\\n');
    if (newline < 0) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    let message;
    try { message = JSON.parse(line); } catch { finish({ ok: false, error: 'mailbox_client_failed' }); return; }
    if (stage === 0) {
      if (!message || message.ok !== true) {
        finish({ ok: false, error: message && typeof message.error === 'string' ? message.error : 'mailbox_client_failed' });
        return;
      }
      stage = 1;
      socket.write(JSON.stringify({ id: 1, ...payload.request }) + '\\n');
      continue;
    }
    if (message && message.ok === true) finish({ ok: true, result: message.result });
    else finish({ ok: false, error: message && typeof message.error === 'string' ? message.error : 'mailbox_client_failed' });
    return;
  }
});
socket.on('close', () => { if (!settled) finish({ ok: false, error: 'mailbox_client_failed' }); });
`;

export interface MailboxClientOptions {
  readonly timeoutMs?: number;
}

/** One synchronous mailbox client used by the launch wrapper and the SessionStart hook. */
export function mailboxClientRequest(
  env: NodeJS.ProcessEnv,
  key: string,
  request: Readonly<Record<string, unknown>>,
  options: MailboxClientOptions = {},
): MailboxClientResponse {
  const timeoutMs = options.timeoutMs ?? CLIENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('mailbox_client_timeout_invalid');
  const childEnv = { ...env };
  delete childEnv[SEAT_MAILBOX_KEY_ENV];
  const result = spawnSync(process.execPath, ['-e', CLIENT_RUNNER], {
    env: childEnv,
    input: JSON.stringify({ socketPath: mailboxServicePaths(env).socketPath, key, request, timeoutMs }),
    encoding: 'utf8',
    timeout: timeoutMs + SPAWN_TIMEOUT_GRACE_MS,
    maxBuffer: 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    return { ok: false, error: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? 'mailbox_client_timeout' : 'mailbox_client_failed' };
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return { ok: false, error: 'mailbox_client_failed' };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'mailbox_client_failed' };
  }
  const response = value as Record<string, unknown>;
  if (response.ok === true) return { ok: true, result: response.result };
  return { ok: false, error: typeof response.error === 'string' ? response.error : 'mailbox_client_failed' };
}
