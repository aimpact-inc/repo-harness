import { execFile, spawnSync, type SpawnSyncReturns } from 'child_process';
import { isRecord } from '../../core/evidence/is-record';

export interface HcConnectRpcInput {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBuffer: number;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type HcConnectRpcOutcome =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly kind: 'spawn'; readonly error: NodeJS.ErrnoException }
  | { readonly ok: false; readonly kind: 'signal'; readonly signal: string }
  | { readonly ok: false; readonly kind: 'exit'; readonly status: number; readonly stderr: string }
  | { readonly ok: false; readonly kind: 'rpc_error'; readonly errorKind?: string; readonly message?: string }
  | { readonly ok: false; readonly kind: 'invalid'; readonly detail: string };

const requestLine = (input: HcConnectRpcInput) =>
  `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: input.method, params: input.params })}\n`;

/** Run one unframed JSON-RPC 2.0 request over `hc connect` stdin/stdout and decode the single reply line. */
export function runHcConnectRpc(input: HcConnectRpcInput): HcConnectRpcOutcome {
  const result: SpawnSyncReturns<Buffer> = spawnSync('hc', ['connect'], {
    env: input.env,
    input: requestLine(input),
    timeout: input.timeoutMs,
    killSignal: 'SIGKILL',
    shell: false,
    maxBuffer: input.maxBuffer,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error) return { ok: false, kind: 'spawn', error: result.error };
  if (result.signal) return { ok: false, kind: 'signal', signal: result.signal };
  if (result.status !== 0) return { ok: false, kind: 'exit', status: result.status as number, stderr: result.stderr.toString('utf8') };
  return decodeReply(result.stdout.toString('utf8'));
}

/** `runHcConnectRpc` without blocking the event loop, for long-running readers such as `operator serve`. */
export function runHcConnectRpcAsync(input: HcConnectRpcInput): Promise<HcConnectRpcOutcome> {
  return new Promise(resolve => {
    const child = execFile('hc', ['connect'], {
      env: input.env, timeout: input.timeoutMs, killSignal: 'SIGKILL', shell: false, maxBuffer: input.maxBuffer, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error === null) return resolve(decodeReply(stdout));
      // A string code is a spawn or buffer error; `killed` without one is the timeout's SIGKILL.
      if (typeof error.code === 'string') return resolve({ ok: false, kind: 'spawn', error: error as NodeJS.ErrnoException });
      if (error.killed) return resolve({ ok: false, kind: 'spawn', error: Object.assign(new Error('hc connect timed out'), { code: 'ETIMEDOUT' }) });
      if (error.signal) return resolve({ ok: false, kind: 'signal', signal: error.signal });
      return resolve({ ok: false, kind: 'exit', status: error.code as number, stderr });
    });
    // A child that ends before it reads the request closes the pipe; the exit status reports why.
    child.stdin?.on('error', () => {});
    child.stdin?.write(requestLine(input));
    // hc ends a `machine.exec` whose caller closes the input, so the input stays open until the reply line is complete.
    child.stdout?.on('data', (chunk: string) => { if (chunk.includes('\n')) child.stdin?.end(); });
  });
}

function decodeReply(stdout: string): HcConnectRpcOutcome {
  const lines = stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (lines.length !== 1) return { ok: false, kind: 'invalid', detail: `connect returned ${lines.length} JSON-RPC lines, expected 1` };

  let parsed: unknown;
  try { parsed = JSON.parse(lines[0]!); } catch { return { ok: false, kind: 'invalid', detail: 'output is not JSON' }; }
  if (!isRecord(parsed)) return { ok: false, kind: 'invalid', detail: 'output is not a JSON object' };
  if (parsed.jsonrpc !== '2.0' || parsed.id !== 1) return { ok: false, kind: 'invalid', detail: 'connect reply has an invalid jsonrpc envelope' };

  if (parsed.error !== undefined) {
    const error = isRecord(parsed.error) ? parsed.error : undefined;
    const data = error !== undefined && isRecord(error.data) ? error.data : undefined;
    const errorKind = data !== undefined && typeof data.kind === 'string' ? data.kind : undefined;
    const message = error !== undefined && typeof error.message === 'string' ? error.message : undefined;
    return { ok: false, kind: 'rpc_error', errorKind, message };
  }
  if (!isRecord(parsed.result)) return { ok: false, kind: 'invalid', detail: 'connect reply has no result object' };
  return { ok: true, result: parsed.result };
}
