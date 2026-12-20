import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { SEAT_MAILBOX_KEY_ENV } from '../../core/board/seats-dispatch/seat-reset';
import { mailboxServicePaths } from './mailbox-paths';
import {
  mailboxClientProtocol,
  type MailboxClientResponse,
  type MailboxClientTransport,
} from './mailbox-client-protocol';

export type { MailboxClientResponse } from './mailbox-client-protocol';

const CLIENT_TIMEOUT_MS = 3_000;
const SPAWN_TIMEOUT_GRACE_MS = 1_000;

export interface MailboxClientOptions {
  readonly timeoutMs?: number;
}

export function mailboxClientTimeoutMs(options: MailboxClientOptions = {}): number {
  const timeoutMs = options.timeoutMs ?? CLIENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError('mailbox_client_timeout_invalid');
  return timeoutMs;
}

function helperSource(): string {
  return `
const fs = require('node:fs');
const net = require('node:net');
const protocol = (${mailboxClientProtocol.toString()});
const finish = (value) => { try { fs.writeSync(1, JSON.stringify(value)); } finally { process.exit(0); } };
let input;
try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { finish({ ok: false, error: 'mailbox_client_failed' }); }
if (!input || typeof input.socketPath !== 'string' || typeof input.key !== 'string' || !input.request || typeof input.request !== 'object'
  || typeof input.timeoutMs !== 'number' || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) {
  finish({ ok: false, error: 'mailbox_client_failed' });
}
protocol({ socketPath: input.socketPath, key: input.key, request: input.request, timeoutMs: input.timeoutMs, net })
  .then(finish, () => finish({ ok: false, error: 'mailbox_client_failed' }));
`;
}

/** Async client for long-lived hosts (Pi extension and the MCP Channel). */
export function mailboxClientRequestAsync(
  env: NodeJS.ProcessEnv,
  key: string,
  request: Readonly<Record<string, unknown>>,
  options: MailboxClientOptions = {},
): Promise<MailboxClientResponse> {
  return mailboxClientProtocol({
    socketPath: mailboxServicePaths(env).socketPath,
    key,
    request,
    timeoutMs: mailboxClientTimeoutMs(options),
    net: net as unknown as MailboxClientTransport,
  });
}

/** Synchronous client used by the launch wrapper and the SessionStart hook. */
export function mailboxClientRequest(
  env: NodeJS.ProcessEnv,
  key: string,
  request: Readonly<Record<string, unknown>>,
  options: MailboxClientOptions = {},
): MailboxClientResponse {
  const timeoutMs = mailboxClientTimeoutMs(options);
  const childEnv = { ...env };
  delete childEnv[SEAT_MAILBOX_KEY_ENV];
  const result = spawnSync(process.execPath, ['-e', helperSource()], {
    env: childEnv,
    input: JSON.stringify({ socketPath: mailboxServicePaths(env).socketPath, key, request, timeoutMs }),
    encoding: 'utf8',
    timeout: timeoutMs + SPAWN_TIMEOUT_GRACE_MS,
    maxBuffer: 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    return {
      ok: false,
      error: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
        ? 'mailbox_client_timeout'
        : 'mailbox_client_failed',
    };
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
