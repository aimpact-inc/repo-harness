export type MailboxClientResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string };

export interface MailboxClientSocket {
  setEncoding(encoding: string): unknown;
  setTimeout(ms: number, callback: () => void): unknown;
  on(event: string, listener: (value: never) => void): unknown;
  write(data: string): unknown;
  destroy(): unknown;
}

export interface MailboxClientTransport {
  createConnection(path: string): MailboxClientSocket;
}

export interface MailboxClientProtocolInput {
  readonly socketPath: string;
  readonly key: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly net: MailboxClientTransport;
}

/**
 * The one socket protocol implementation. The synchronous client embeds this
 * function's source in its helper process and the async client calls it
 * directly, so both use the same framing and error mapping.
 */
export function mailboxClientProtocol(args: MailboxClientProtocolInput): Promise<MailboxClientResponse> {
  const { socketPath, key, request, timeoutMs, net } = args;
  return new Promise<MailboxClientResponse>((resolve) => {
    let settled = false;
    let stage = 0;
    let buffer = '';
    let socket: MailboxClientSocket | null = null;
    const finish = (value: MailboxClientResponse): void => {
      if (settled) return;
      settled = true;
      if (socket !== null) socket.destroy();
      resolve(value);
    };
    const onData = (chunk: unknown): void => {
      buffer += typeof chunk === 'string' ? chunk : String(chunk);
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
          if (socket !== null) socket.write(`${JSON.stringify({ id: 1, ...request })}\n`);
          continue;
        }
        if (record.ok === true) finish({ ok: true, result: record.result });
        else finish({ ok: false, error: typeof record.error === 'string' ? record.error : 'mailbox_client_failed' });
        return;
      }
    };
    try {
      socket = net.createConnection(socketPath);
    } catch {
      finish({ ok: false, error: 'mailbox_daemon_unavailable' });
      return;
    }
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'mailbox_client_timeout' }));
    socket.on('error', (error: unknown) => {
      const code = error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : '';
      finish({
        ok: false,
        error: code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK'
          ? 'mailbox_daemon_unavailable'
          : 'mailbox_client_failed',
      });
    });
    socket.on('connect', () => {
      if (socket !== null) socket.write(`${JSON.stringify({ op: 'authenticate', key })}\n`);
    });
    socket.on('data', onData);
    socket.on('close', () => {
      if (!settled) finish({ ok: false, error: 'mailbox_client_failed' });
    });
  });
}
