import net from 'node:net';
import { mailboxServicePaths } from '../../effects/board/mailbox-paths';
import type { MailboxClientResponse } from '../../effects/board/mailbox-client';

const CLIENT_TIMEOUT_MS = 3_000;

/** Async mailbox RPC for long-lived hosts (Pi extension and the MCP Channel). */
export function mailboxClientRequestAsync(
  env: NodeJS.ProcessEnv,
  key: string,
  request: Readonly<Record<string, unknown>>,
  timeoutMs = CLIENT_TIMEOUT_MS,
): Promise<MailboxClientResponse> {
  const socketPath = mailboxServicePaths(env).socketPath;
  return new Promise((resolve) => {
    let settled = false;
    let stage = 0;
    let buffer = '';
    let socket: net.Socket | null = null;
    const finish = (value: MailboxClientResponse) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      resolve(value);
    };
    try {
      socket = net.createConnection(socketPath);
    } catch {
      finish({ ok: false, error: 'mailbox_daemon_unavailable' });
      return;
    }
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'mailbox_client_timeout' }));
    socket.on('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      finish({ ok: false, error: code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK' ? 'mailbox_daemon_unavailable' : 'mailbox_client_failed' });
    });
    socket.on('connect', () => {
      socket?.write(`${JSON.stringify({ op: 'authenticate', key })}\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          finish({ ok: false, error: 'mailbox_client_failed' });
          return;
        }
        const record = message !== null && typeof message === 'object' && !Array.isArray(message)
          ? message as Record<string, unknown>
          : null;
        if (record === null) {
          finish({ ok: false, error: 'mailbox_client_failed' });
          return;
        }
        if (stage === 0) {
          if (record.ok !== true) {
            finish({ ok: false, error: typeof record.error === 'string' ? record.error : 'mailbox_client_failed' });
            return;
          }
          stage = 1;
          socket?.write(`${JSON.stringify({ id: 1, ...request })}\n`);
          continue;
        }
        if (record.ok === true) finish({ ok: true, result: record.result });
        else finish({ ok: false, error: typeof record.error === 'string' ? record.error : 'mailbox_client_failed' });
        return;
      }
    });
    socket.on('close', () => {
      if (!settled) finish({ ok: false, error: 'mailbox_client_failed' });
    });
  });
}
