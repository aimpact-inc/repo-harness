import { decodePmStopTarget, type PmStopTarget } from '../../core/board/pm-input-result';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readbackDiagram, readbackExitCode, type RenderPassOptions, type RenderPassResult } from '../../effects/operator/diagram-readback';
import { hostConfigurationRoot } from '../installer/configuration-ownership';
import { SETUP_HOSTS } from '../../core/setup/types';
import { globalRuntimeContextHosts, preflightGlobalContextRefresh, setReportingLanguage, type GlobalContextHost } from '../installer/global-context';
import { readRecordedInstallState } from '../../effects/host-config/install-state';
import { PACKAGE_ROOT } from '../installer/package-root';
import { recordedAntigravityRules } from '../installer/targets/antigravity';
import { antigravityGlobalRulesPath, resolveUserConfigFile } from '../../effects/host-config/gate';
import { activateAuditSqlite } from '../../effects/operator/operator-audit-sqlite';
import { operatorAuditPathIn, prepareOperatorStateDir } from '../../effects/operator/write-audit';
import { OperatorWriteRefusal, runOperatorWrite } from '../../effects/operator/write-run';
import { decodePmChatMessage, PM_CHAT_TEXT_MAX_CHARS } from '../../core/board/mailbox';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { decodeProjectPmSettingsRequest } from '../../core/board/pm-configuration';
import { hasUniqueJsonMembers } from '../../core/evidence/json-object-update';
import { applyProjectPmSettings, readProjectPmSettings, PmConfigurationError } from '../../effects/board/pm-configuration';
import { createPmSupervisorClient, type PmSupervisorClient } from '../../effects/operator/pm-supervisor-client';
import { canonicalRepoPath, migrateOwnerRegistrations, readRepoHarnessRegistryStrictSnapshot, repoHarnessRepoIdFor } from '../../effects/repo-registry';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../../effects/git/runner';
import { acquireRuntimeTransactionLock, globalRuntimeScope } from '../../effects/locking/runtime-transaction-lock';
import { ExclusiveLockContentionError } from '../../effects/locking/exclusive-directory-lock';
import { OPERATOR_SERVER_PROTOCOL, OperatorServerError, startOperatorServer, type OperatorLanguageSettingsAdapter, type OperatorServerOptions } from '../../effects/operator/server';
import { OPERATOR_DEFAULT_HOST, OPERATOR_DEFAULT_MAX_CONCURRENCY, OPERATOR_DEFAULT_PORT, OPERATOR_DEFAULT_TIMEOUT_MS } from '../../core/review/operator-console-port';

export interface OperatorServeRawOptions {
  readonly host?: string;
  readonly port?: string;
  readonly maxConcurrency?: string;
  readonly timeoutMs?: string;
  readonly runtimeStatusConfig?: string;
  readonly exitOnStdinClose?: boolean;
}

export interface OperatorServeOptions extends OperatorServerOptions {
  readonly host: string;
  readonly port: number;
  readonly max_concurrency: number;
  readonly timeout_ms: number;
  /** Opt-in: shut down when stdin reaches EOF, so a killed parent cannot leave the server listening. */
  readonly exit_on_stdin_close: boolean;
}

export class OperatorArgumentError extends Error {
  readonly code = 'invalid_argument' as const;

  constructor(message: string) {
    super(message);
    this.name = 'OperatorArgumentError';
  }
}

function integerOption(
  value: string | undefined,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) {
    throw new OperatorArgumentError(`--${name} is required`);
  }
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new OperatorArgumentError(`--${name} must be an integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new OperatorArgumentError(`--${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

export function parseOperatorServeOptions(raw: OperatorServeRawOptions): OperatorServeOptions {
  const host = raw.host?.trim() || OPERATOR_DEFAULT_HOST;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new OperatorArgumentError('--host must be 127.0.0.1 or ::1');
  }
  const port = raw.port === undefined ? OPERATOR_DEFAULT_PORT : integerOption(raw.port, 'port', 0, 65_535);
  const maxConcurrency = raw.maxConcurrency === undefined
    ? OPERATOR_DEFAULT_MAX_CONCURRENCY
    : integerOption(raw.maxConcurrency, 'max-concurrency', 1, 16);
  const timeoutMs = raw.timeoutMs === undefined
    ? OPERATOR_DEFAULT_TIMEOUT_MS
    : integerOption(raw.timeoutMs, 'timeout-ms', 1_000, 30_000);
  if (raw.runtimeStatusConfig !== undefined && !isAbsolute(raw.runtimeStatusConfig)) throw new OperatorArgumentError('--runtime-status-config must be an absolute path');
  return {
    ...(raw.runtimeStatusConfig ? { runtime_status_config: raw.runtimeStatusConfig } : {}),
    host,
    port,
    max_concurrency: maxConcurrency,
    timeout_ms: timeoutMs,
    exit_on_stdin_close: raw.exitOnStdinClose === true,
  };
}

function outputOperatorError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const invalid = error instanceof OperatorArgumentError
    || (error instanceof OperatorServerError && error.code === 'invalid_argument');
  process.stderr.write(`${JSON.stringify({ ok: false, error: invalid ? 'invalid_argument' : 'operator_server_unavailable', message })}\n`);
  process.exitCode = invalid ? 2 : 1;
}

export function createOperatorLanguageSettings(
  env: NodeJS.ProcessEnv = process.env,
  sourceRoot = PACKAGE_ROOT,
): OperatorLanguageSettingsAdapter {
  const home = hostConfigurationRoot(env);
  const reportingHosts = (): GlobalContextHost[] => {
    const piSelected = readRecordedInstallState(env)?.plugins.some(({ id }) => id === 'pi') === true;
    const hosts: GlobalContextHost[] = [...globalRuntimeContextHosts('both', piSelected)];
    if (recordedAntigravityRules(env) && existsSync(resolveUserConfigFile(env, antigravityGlobalRulesPath(env)))) {
      hosts.push('antigravity');
    }
    return hosts;
  };
  return {
    readReportingLanguage() {
      const hosts = reportingHosts();
      const plan = preflightGlobalContextRefresh(sourceRoot, home, hosts, undefined);
      return { hosts: SETUP_HOSTS.map((host) => {
        const file = plan.files[hosts.indexOf(host)];
        if (file === undefined) return { host, state: 'not-set-up', preset: null };
        return { host, state: file.state, preset: file.language?.preset ?? null };
      }) };
    },
    setReportingLanguage(host, preset) {
      if (!reportingHosts().includes(host)) return null;
      return withOperatorRuntimeLock(env, 'Wait for rh update or install to finish, then save again.',
        () => setReportingLanguage(home, sourceRoot, [host], preset));
    },
  };
}

function withOperatorRuntimeLock<T>(env: NodeJS.ProcessEnv, nextAction: string, action: () => T): T {
  let lock;
  try { lock = acquireRuntimeTransactionLock(globalRuntimeScope(env), { waitTimeoutMs: 1 }); }
  catch (error) {
    if (!(error instanceof ExclusiveLockContentionError)) throw error;
    throw new OperatorWriteRefusal(409, 'runtime_busy', 'An install or update holds the runtime transaction lock.', nextAction);
  }
  try { return action(); }
  finally { lock.release(); }
}

/**
 * Start the local server and keep the CLI alive until an interrupt signal, or
 * until stdin reaches EOF when `exit_on_stdin_close` is set: a parent that is
 * killed leaves the child one last signal to read, its own closed pipe.
 * `serve` owns the background Dev Activity, setup, notify, Bot access, docs
 * and tests collectors; the server stops them on close.
 */
export async function runOperatorServe(options: OperatorServeOptions): Promise<void> {
  try { migrateOwnerRegistrations({ env: options.env }); }
  catch { process.stderr.write('registered_project_migration_unavailable\n'); }
  const server = await startOperatorServer({
    ...options,
    // Desktop's entry is only an operator/worktrees facade. The same installed
    // package includes the full CLI that owns `board supervisor`; keep its Bun.
    pm_queue: options.pm_queue ?? createPmSupervisorClient({ env: options.env ?? process.env, cliArgv: [process.execPath, resolve(PACKAGE_ROOT, 'src', 'cli', 'index.ts')] }),
    language_settings: createOperatorLanguageSettings(options.env),
    runtime_collector: true,
    dev_activity_collector: true,
    setup_collector: true,
    bot_access_collector: true,
    docs_collector: true,
    tests_collector: true,
    direction_collector: true,
    architecture_map_collector: true,
    on_demand_collectors: true,
  });
  process.stdout.write(`${JSON.stringify({ url: server.url, write_token: server.write_token, protocol: OPERATOR_SERVER_PROTOCOL })}\n`);
  const stdin = process.stdin;
  let shutdown: (() => void) | undefined;
  const onStdinClose = () => shutdown?.();
  try {
    await new Promise<void>((resolve, reject) => {
      let shuttingDown = false;
      shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        void server.close().then(resolve, reject);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      if (options.exit_on_stdin_close) {
        // `end` is EOF; `close` is also an ended or destroyed pipe. Without the flag stdin stays unread.
        stdin.once('end', onStdinClose);
        stdin.once('close', onStdinClose);
        stdin.resume();
      }
    });
  } finally {
    if (shutdown !== undefined) {
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
    }
    if (options.exit_on_stdin_close) {
      stdin.removeListener('end', onStdinClose);
      stdin.removeListener('close', onStdinClose);
      stdin.pause();
    }
  }
}

export async function serve(raw: OperatorServeRawOptions): Promise<void> {
  try {
    await runOperatorServe(parseOperatorServeOptions(raw));
  } catch (error) {
    outputOperatorError(error);
  }
}

type RenderPassFn = (options: RenderPassOptions) => Promise<RenderPassResult>;

const READBACK_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Prints one JSON result: the PNG path, or the errors that name the element. The render
 * child is detached, so a termination signal aborts the render and the command waits for
 * its cleanup (browser group, scratch directory) before it returns.
 */
export async function diagram(file: string, deps: { readonly env?: NodeJS.ProcessEnv; readonly render?: RenderPassFn } = {}): Promise<void> {
  let text: string;
  try { text = readFileSync(file === '-' ? 0 : file, 'utf8'); }
  catch { process.stderr.write(`${JSON.stringify({ ok: false, error: 'input_unreadable' })}\n`); process.exitCode = 2; return; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const name of READBACK_SIGNALS) process.on(name, abort);
  try {
    const result = await readbackDiagram(text, { label: file === '-' ? 'stdin' : file, env: deps.env ?? process.env, signal: controller.signal, render: deps.render });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = readbackExitCode(result);
  } finally {
    for (const name of READBACK_SIGNALS) process.off(name, abort);
  }
}

interface Common { readonly project?: string }
type CliPorts = { readonly env: NodeJS.ProcessEnv; readonly cwd: string; readonly client: PmSupervisorClient };

/** Select the exact registered local checkout, never a guessed GitHub name or another clone. */
function registration(project: string | undefined, ports: CliPorts): string {
  const cwd = resolve(ports.cwd, project ?? '.');
  const root = canonicalRepoPath(gitExecFileSync(['-C', cwd, 'rev-parse', '--show-toplevel'], {
    env: withoutRepositorySelectingGitEnv(ports.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim());
  const id = repoHarnessRepoIdFor(root);
  const entries = readRepoHarnessRegistryStrictSnapshot({ env: ports.env }).repos.filter(repo => repo.id === id && repo.path === root);
  if (entries.length !== 1) throw new Error('pm_project_not_registered');
  return id;
}

export type OperatorPmCommand =
  | { readonly action: 'send'; readonly project?: string; readonly text: string; readonly quotes: readonly string[]; readonly requestId: string }
  | { readonly action: 'status'; readonly project?: string; readonly requestId: string }
  | { readonly action: 'stop'; readonly project?: string; readonly target: PmStopTarget; readonly operationId: string }
  | {readonly action:'cutover-preview';readonly project?:string}
  | {readonly action:'cutover';readonly project?:string;readonly previewSha256:string;readonly operationId:string;readonly attest:boolean}
  | { readonly action: 'history'; readonly project?: string; readonly beforeSeq: number | null };

export async function performOperatorPm(command: OperatorPmCommand, ports: CliPorts) {
  const id = registration(command.project, ports);
  if(command.action==='cutover-preview')return {status:200,body:await ports.client.cutoverPreview(id)};
  if(command.action==='cutover'){
    if(command.attest!==true||!parseOperatorRequestId(command.operationId)||!/^sha256:[0-9a-f]{64}$/u.test(command.previewSha256))throw new Error('pm_cutover_attestation_invalid');
    return runOperatorWrite(command.operationId,ports.client.cutoverOperation(id,command.previewSha256),ports.env);
  }
  if (command.action === 'send') {
    if (!parseOperatorRequestId(command.requestId)) throw new Error('pm_request_id_invalid');
    const message = decodePmChatMessage({ text: command.text, quotes: command.quotes });
    if ([...message.text].length > PM_CHAT_TEXT_MAX_CHARS) throw new Error('pm_input_too_long');
    return runOperatorWrite(command.requestId, ports.client.inputOperation(id, message), ports.env);
  }
  if (command.action === 'stop') {
    if (!parseOperatorRequestId(command.operationId) || !decodePmStopTarget(command.target)) throw new Error('pm_stop_target_invalid');
    return runOperatorWrite(command.operationId, ports.client.stopOperation(id, command.target), ports.env);
  }
  if (command.action === 'status') {
    if (!parseOperatorRequestId(command.requestId)) throw new Error('pm_request_id_invalid');
    return { status: 200, body: await ports.client.status(id, command.requestId) };
  }
  if (command.beforeSeq !== null && (!Number.isSafeInteger(command.beforeSeq) || command.beforeSeq < 1)) throw new Error('pm_cursor_invalid');
  return { status: 200, body: await ports.client.thread(id, command.beforeSeq) };
}

function actualPorts(): CliPorts {
  const env = process.env;
  return { env, cwd: process.cwd(), client: createPmSupervisorClient({ env, cliArgv: [process.execPath, process.argv[1]!] }) };
}

async function run(command: OperatorPmCommand) {
  const result = await performOperatorPm(command, actualPorts());
  console.log(JSON.stringify(result.body));
  if (result.status >= 400) process.exitCode = 1;
}

export async function pmSend(file: string, raw: Common & { readonly requestId?: string }) {
  const requestId = raw.requestId ?? randomUUID();
  if (!parseOperatorRequestId(requestId)) throw new Error('pm_request_id_invalid');
  // The caller has the exact retry ID even if the response is lost. Content is stdin/file, not shell argv.
  process.stderr.write(`PM request: ${requestId}\n`);
  const text = readFileSync(file === '-' ? 0 : file, 'utf8');
  await run({ action: 'send', text, quotes: [], project: raw.project, requestId });
}
export async function pmStatus(requestId: string, raw: Common) {
  await run({ action: 'status', project: raw.project, requestId });
}
export async function pmStop(requestId: string, raw: Common & { readonly seq: string; readonly revision: string; readonly attemptId?: string; readonly operationId?: string }) {
  const operationId = raw.operationId ?? randomUUID();
  const target = decodePmStopTarget({ target_request_id: requestId, expected_seq: Number(raw.seq),
    expected_config_revision: raw.revision, expected_attempt_id: raw.attemptId ?? null });
  if (!target || !parseOperatorRequestId(operationId)) throw new Error('pm_stop_target_invalid');
  process.stderr.write(`PM stop operation: ${operationId}\n`);
  await run({ action: 'stop', project: raw.project, target, operationId });
}
export async function pmCutoverPreview(raw:Common){
  await run({action:'cutover-preview',project:raw.project});
}
export async function pmCutover(raw:Common & {previewSha256:string;operationId?:string;attestExitedAndCleared?:boolean}){
  const operationId=raw.operationId??randomUUID();
  if(raw.attestExitedAndCleared!==true)throw new Error('pm_cutover_attestation_required');
  process.stderr.write(`PM owner cutover operation: ${operationId}
`);
  await run({action:'cutover',project:raw.project,previewSha256:raw.previewSha256,operationId,attest:true});
}
export async function pmHistory(raw: Common & { readonly beforeSeq?: string }) {
  const beforeSeq = raw.beforeSeq === undefined ? null : Number(raw.beforeSeq);
  await run({ action: 'history', project: raw.project, beforeSeq });
}

/** Explicit owner configuration; use the read token on the same registered clone. */
async function runPmConfig(raw:Common,file?:string) {
  const ports=actualPorts();
  const controller=new AbortController();
  const abort=()=>controller.abort();
  process.once('SIGINT',abort);process.once('SIGTERM',abort);
  try {
    const id=registration(raw.project,ports);
    if(file===undefined){
      console.log(JSON.stringify(await readProjectPmSettings(id,ports.env,controller.signal)));
      return;
    }
    let request:ReturnType<typeof decodeProjectPmSettingsRequest>=null;
    try{
      const text=readFileSync(file==='-'?0:file,'utf8');
      if(hasUniqueJsonMembers(text))request=decodeProjectPmSettingsRequest(JSON.parse(text));
    }catch{/* Do not disclose malformed input or file contents. */}
    if(request===null)throw new PmConfigurationError('invalid_request','Provide settings JSON with the expected revision and ordered Brain choices.');
    console.log(JSON.stringify(await applyProjectPmSettings(id,request,ports.env,controller.signal)));
  }catch(error){
    const refusal=error instanceof PmConfigurationError?error:new PmConfigurationError('project_unverified','Project settings could not be verified.');
    process.stderr.write(JSON.stringify({ok:false,error:refusal.code,message:refusal.message})+'\n');
    process.exitCode=refusal.code==='invalid_request'?2:1;
  }finally{process.off('SIGINT',abort);process.off('SIGTERM',abort);}
}
export const pmConfigRead=(raw:Common)=>runPmConfig(raw);
export const pmConfigApply=(file:string,raw:Common)=>runPmConfig(raw,file);

/** Explicit local owner maintenance; no background auto-import or bypass. */
export function auditActivate(raw:{attestAllOldWritersStopped?:boolean;attestNewAccountNoPriorAudit?:boolean}):void {
  if(raw.attestAllOldWritersStopped!==true) throw new OperatorArgumentError('Offline owner attestation is required');
  const path=operatorAuditPathIn(prepareOperatorStateDir());
  const receipt=activateAuditSqlite(path,true,raw.attestNewAccountNoPriorAudit===true);
  process.stdout.write(JSON.stringify({ok:true,...receipt})+'\n');
}
