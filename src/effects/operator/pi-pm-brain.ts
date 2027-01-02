import { readVerifiedPmAttachment, verifyPmAttachments } from '../board/pm-attachment-files';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { pmAttachmentImageMime } from '../../core/board/pm-attachment';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../../core/evidence/is-record';
import { publicPmText } from '../../core/security/public-board-text';
import { resolvePiPathTarget } from '../pi-executable';
import { processGroupExists, terminateProcessGroup } from '../process-group-termination';
import { serveHostTools } from './host-tools';
import type { PmBrainInput, PmBrainResult } from './pm-brain';

/** Pi RPC diagnostics are specific to this path; the executor consumes the neutral outcome. */
interface PiPmResult extends PmBrainResult {
  /** Native ask was observed; no relay is attached, and the stopped attempt must be reconciled. */
  readonly pending_permission?: { readonly request_id: string; readonly method: 'confirm' | 'select' | 'input' | 'editor' };
}
export const isPiPmModel = (model: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._+-]*\/[A-Za-z0-9][A-Za-z0-9._:/+-]*$/u.test(model);

const MAX_LINE = 4 * 1024 * 1024;
const OPEN_MS = 30_000;
const DEFAULT_TURN_MS = 15 * 60_000;
const CLOSE_MS = 2_000;
const EXTENSION = fileURLToPath(new URL('./pm-pi-extension.mjs', import.meta.url));

/** Strict LF framing, including UTF-8 splits and Unicode separators inside a JSON string. */
export class PiPmRpcLines {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private tail = '';
  push(chunk: Uint8Array): Record<string, unknown>[] {
    const lines = (this.tail + this.decoder.decode(chunk, { stream: true })).split('\n');
    this.tail = lines.pop()!;
    if (this.tail.length > MAX_LINE) throw new Error('pi_rpc_record_too_large');
    return lines.map(line => {
      if (line.length > MAX_LINE) throw new Error('pi_rpc_record_too_large');
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || typeof parsed.type !== 'string') throw new Error('pi_rpc_invalid_record');
      return parsed;
    });
  }
}

/** One fresh session can correlate a single exact prompt, never a queued input or another extension's run. */
export class PiPmTurnObservation {
  private accepted = false;
  private invoked = false;
  private matching = false;
  private settled = false;
  private ended = false;
  private stopped = false;
  private last: { stop: string; text: string } | null = null;
  constructor(private readonly request: string, private readonly context: string, private readonly images: readonly {sha256:string;mimeType:string}[]=[]) {}
  invoke(): void { this.invoked = true; }
  record(record: Record<string, unknown>): 'waiting' | 'completed' | 'unknown' {
    if (record.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor'].includes(String(record.method))) this.stopped = true;
    if (record.type === 'response' && record.id === this.request) {
      if (record.command !== 'prompt' || !this.invoked || record.success !== true || !isRecord(record.data) || record.data.disposition !== 'started') this.stopped = true;
      else this.accepted = true;
    }
    if (this.settled && ['agent_start', 'turn_start', 'message_end', 'agent_settled'].includes(String(record.type))) this.stopped = true;
    if (record.type === 'agent_start') {
      if (!this.invoked) this.stopped = true;
      this.ended = false;
    }
    if (record.type === 'message_end' && isRecord(record.message)) {
      const message = record.message;
      if (message.role === 'user') {
        const content = message.content;
        const parts=Array.isArray(content)?content:[];
        const text=typeof content==='string'&&this.images.length===0?content: Array.isArray(content)&&parts.every(item=>isRecord(item)&&((item.type==='text'&&typeof item.text==='string')||(item.type==='image'&&typeof item.data==='string'&&typeof item.mimeType==='string')))?parts.filter(item=>item.type==='text').map(item=>item.text).join(''):null;
        const images=parts.filter(item=>item?.type==='image');
        const exactImages=images.length===this.images.length&&images.every((item,index)=>isRecord(item)&&typeof item.data==='string'&&item.mimeType===this.images[index]!.mimeType&&sha256Prefixed(Buffer.from(item.data,'base64'))===this.images[index]!.sha256);
        if (!this.invoked || this.matching || text !== this.context || !exactImages) this.stopped = true;
        else this.matching = true;
      } else if (message.role === 'assistant') {
        if (!this.matching || !Array.isArray(message.content) || typeof message.stopReason !== 'string') this.stopped = true;
        else this.last = { stop: message.stopReason, text: message.content.filter(item => isRecord(item) && item.type === 'text' && typeof item.text === 'string').map(item => (item as Record<string, unknown>).text).join('') };
      }
    }
    // agent_end is not completion: retries and queued work can still follow.
    if (record.type === 'agent_end') this.ended = record.willRetry === false;
    if (record.type === 'agent_settled') {
      if (!this.invoked || record.aborted !== false) this.stopped = true;
      else this.settled = true;
    }
    if (this.stopped) return 'unknown';
    return this.accepted && this.settled ? this.matching && this.ended && this.last?.stop === 'stop' ? 'completed' : 'unknown' : 'waiting';
  }
  get reply(): string { return this.last?.text ?? ''; }
}

const modelMatches = (data: unknown, model: string): boolean => isRecord(data) && typeof data.sessionId === 'string' && data.sessionId.length > 0 && data.isStreaming === false && data.isCompacting === false && data.messageCount === 0 && data.pendingMessageCount === 0
  && isRecord(data.model) && typeof data.model.provider === 'string' && typeof data.model.id === 'string' && `${data.model.provider}/${data.model.id}` === model;

/** Starts exactly one user's native Pi process, with its own settings and native permissions intact. */
export async function runPiPmBrain(input: PmBrainInput): Promise<PiPmResult> {
  const prior = (reason: string): PiPmResult => ({ outcome: 'not_submitted', cleanup: 'confirmed', reply: '', reason });
  if (input.harness !== 'pi') return prior('pi_runtime_mismatch');
  if (input.approvals === 'host') return prior('native_approval_relay_unavailable');
  // Windows requires a verified job-owned process tree, not merely observing a child exit.
  if (process.platform === 'win32') return prior('windows_cleanup_unverified');
  if (!isPiPmModel(input.model)) return prior('model_identity_unavailable');
  if (input.signal.aborted) return prior('cancelled_before_launch');
  if (input.tools.length === 0) return prior('tool_binding_unconfigured');
  const env = input.env ?? process.env;
  const target = resolvePiPathTarget(env, { repoRoot: input.cwd, requireDirectLaunch: true });
  if (target === null || target.launchError) return prior('pi_unavailable');
  // Pi's LF RPC decoder has a 4 MiB bound and echoes the full base64 image.
  // This transport-specific limit must not constrain snapshots or OAR.
  const estimatedImageBytes=(input.attachments??[]).filter(file=>pmAttachmentImageMime(file.name)!==null).reduce((n,file)=>n+4*Math.ceil(file.bytes/3),0);
  if(estimatedImageBytes>MAX_LINE-4096)return prior('pi_image_input_too_large');
  const images:{type:'image';mimeType:string;data:string}[]=[];
  const expected:{sha256:string;mimeType:string}[]=[];
  try {
    for(const descriptor of input.attachments??[]){
      const mime=pmAttachmentImageMime(descriptor.name);
      const file=readVerifiedPmAttachment(env,descriptor,mime!==null);
      if(mime!==null){images.push({type:'image',mimeType:mime,data:file.bytes!.toString('base64')});expected.push({sha256:descriptor.sha256,mimeType:mime});}
    }
    if(images.length&&Buffer.byteLength(JSON.stringify({message:input.context,images}))>MAX_LINE-4096)return prior('pi_image_input_too_large');
  }catch{return prior('pm_attachment_unavailable');}
  const documentsCurrent=()=>{try{verifyPmAttachments(env,(input.attachments??[]).filter(file=>pmAttachmentImageMime(file.name)===null));return true;}catch{return false;}};
  const name = `rh_pm_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let directory: string | null = null;
  let served: Awaited<ReturnType<typeof serveHostTools>> | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  let invoked = false;
  let result: PiPmResult = prior('startup_unavailable');
  let processMayHaveRun = false;
  let unexpected = false;
  let permissionPending: PiPmResult['pending_permission'];
  let nativeAsk = false;
  try {
    directory = await mkdtemp(join(tmpdir(), 'rh-pm-brain-'));
    const systemPrompt = join(directory, 'instructions.md');
    await writeFile(systemPrompt, input.system_prompt, { mode: 0o600 });
    served = await serveHostTools(name, input.tools, 'Project PM tools for this turn only.');
    const { server } = served;
    const promptId = input.attempt_id;
    const stateId = randomUUID();
    const observed = new PiPmTurnObservation(promptId, input.context,expected);
    const lines = new PiPmRpcLines();
    const state = Promise.withResolvers<Record<string, unknown> | null>();
    const finished = Promise.withResolvers<'completed' | 'unknown'>();
    const failed = () => { state.resolve(null); finished.resolve('unknown'); };
    input.signal.throwIfAborted(); // A stop during local setup never launches a new Brain.
    child = spawn(target.command, [...target.args, '--mode', 'rpc', '--no-session', '--model', input.model, '-e', EXTENSION, '--append-system-prompt', systemPrompt], {
      cwd: input.cwd, env: { ...env, RH_PM_MCP_NAME: name, RH_PM_MCP_URL: server.url, RH_PM_MCP_AUTH: server.headers.Authorization },
      detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
    });
    processMayHaveRun = child.pid !== undefined;
    child.once('error', failed);
    child.once('close', failed);
    child.stdin!.on('error', failed);
    child.stdout!.on('data', (chunk: Buffer) => {
      try {
        for (const record of lines.push(chunk)) {
          if (record.type === 'extension_ui_request' && ['confirm', 'select', 'input', 'editor'].includes(String(record.method))) nativeAsk = true;
          if (record.type === 'extension_ui_request' && typeof record.id === 'string' && record.id.length > 0 && record.id.length <= 128
            && (record.method === 'confirm' || record.method === 'select' || record.method === 'input' || record.method === 'editor')) {
            permissionPending = { request_id: record.id, method: record.method };
          }
          if (record.type === 'response' && record.id === stateId) state.resolve(record.command === 'get_state' && record.success === true && isRecord(record.data) ? record.data : null);
          const decision = observed.record(record);
          if (decision !== 'waiting') finished.resolve(decision);
          if (decision === 'unknown') { unexpected = true; state.resolve(null); }
        }
      } catch { unexpected = true; failed(); }
    });
    const startup = AbortSignal.any([input.signal, AbortSignal.timeout(OPEN_MS)]);
    const pending = (signal: AbortSignal): Promise<null> => new Promise(resolve => { if (signal.aborted) resolve(null); else signal.addEventListener('abort', () => resolve(null), { once: true }); });
    const send = (value: Record<string, unknown>) => child!.stdin!.write(`${JSON.stringify(value)}\n`);
    send({ id: stateId, type: 'get_state' });
    const actual = await Promise.race([state.promise, pending(startup)]);
    if (unexpected) result = { ...prior('native_activity_before_prompt'), outcome: 'unknown' };
    else if (!modelMatches(actual, input.model)) result = prior('native_startup_or_model_unverified');
    else {
      while (!startup.aborted && !served.listed() && !child.killed && child.exitCode === null) {
        const ready = await Promise.race([Bun.sleep(20).then(() => 'continue' as const), finished.promise]);
        if (ready !== 'continue') break;
      }
      if (!startup.aborted && served.listed() && !child.killed && child.exitCode === null) {
        const early = await Promise.race([finished.promise, Promise.resolve('waiting' as const)]);
        if (unexpected || early !== 'waiting') result = { ...prior('native_activity_before_prompt'), outcome: 'unknown' };
        else if (!documentsCurrent()) result=prior('pm_attachment_unavailable');
        else if (input.before_submit !== undefined && !input.before_submit()) result = prior('pm_scope_changed');
        else {
          invoked = true; observed.invoke(); // Before writing: transport failure cannot prove non-submission.
          send({ id: promptId, type: 'prompt', message: input.context, ...(images.length?{ images }:{}) });
          const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeout_ms ?? DEFAULT_TURN_MS)]);
          const outcome = await Promise.race([finished.promise, pending(deadline)]);
          result = { outcome: outcome === 'completed' ? 'completed' : 'unknown', cleanup: 'unknown', reply: publicPmText(observed.reply), reason: outcome === 'completed' ? 'native_settled' : 'native_outcome_unknown' };
        }
      } else result = unexpected ? { ...prior('native_activity_before_prompt'), outcome: 'unknown' } : prior('tool_binding_unverified');
    }
  } catch { result = invoked ? { outcome: 'unknown', cleanup: 'unknown', reply: '', reason: 'native_transport_unknown' } : prior('native_start_failed'); }
  finally {
    let clean = !processMayHaveRun;
    if (child?.pid !== undefined) {
      try {
        child.stdin?.end();
        const leaderAlive = () => child!.exitCode === null && child!.signalCode === null;
        // A blocked native question is never answered and should not be allowed to time out into its own default.
        if (nativeAsk && leaderAlive()) clean = (await terminateProcessGroup(child.pid, 500, { initialSignal: 'SIGKILL' })).confirmed;
        else {
          const until = Date.now() + CLOSE_MS;
          while (processGroupExists(child.pid) && Date.now() < until) await Bun.sleep(20);
          // Once the owned leader has exited we cannot prove remaining group members' identities. Do not signal them.
          clean = !processGroupExists(child.pid) || (leaderAlive() && (await terminateProcessGroup(child.pid, 500)).confirmed);
        }
      } catch { clean = false; }
    }
    if (served !== null) {
      const closed = await Promise.race([served.close().then(() => true, () => false), Bun.sleep(CLOSE_MS).then(() => false)]);
      if (!closed) clean = false;
    }
    try { if (directory !== null) await rm(directory, { recursive: true, force: true }); } catch { clean = false; }
    result = { ...result, cleanup: clean ? 'confirmed' : 'unknown', outcome: clean && !unexpected && !nativeAsk ? result.outcome : 'unknown', reason: nativeAsk ? 'native_permission_pending' : unexpected && result.outcome === 'completed' ? 'native_activity_after_settlement' : result.reason, ...(permissionPending ? { pending_permission: permissionPending } : {}) };
  }
  return result;
}
