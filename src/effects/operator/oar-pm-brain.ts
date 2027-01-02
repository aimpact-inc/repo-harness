import { verifyPmAttachments } from '../board/pm-attachment-files';
// The same deterministic PM attempt uses actual OAR registry/probe and one isolated session.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { AvailableInstallation, Runtime, RawEvent, Session, PromptRun } from '@botiverse/oar';
import type { PmBrainInput, PmBrainResult } from './pm-brain';
import { decodePmBrainIdentity } from '../../core/board/pm-configuration';
import type { PmBrainChoice } from '../../core/operator/pm-configuration';
import { seatRuntimeForAgent, type PmAgentBrainInventory, type PmAgentRuntimeObservation } from '../../core/operator/pm-default-brain';
import { isAgentRuntimeId } from '../../core/board/seats-dispatch/agents-settings';
import { containsSecret } from '../../core/security/secret-patterns';
import { resolvePiPathTarget } from '../pi-executable';
import { runHostProbe } from '../board/host-catalog-reader';
import { isPiPmModel } from './pi-pm-brain';
import { serveHostTools } from './host-tools';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import type { PmApprovalDecision, PmApprovalOffer } from '../../core/board/pm-native-approval';
import type { PmApprovalLive } from '../board/pm-approval-relay';
import { publicPmText } from '../../core/security/public-board-text';

type OarProcessBundle = Pick<typeof import('@botiverse/oar'),
  'appRequestKind' | 'approvalOf' | 'initialSessionView' | 'reduceSessionView' | 'defaultRuntimes' | 'installedSessionCapabilities' | 'promptAndWait'>;
let processBundle: Promise<OarProcessBundle> | undefined;
/** Load only the packed process bundle; missing artifacts never select a dev SDK. */
export function loadOarProcessBundle(): Promise<OarProcessBundle> {
  if (processBundle) return processBundle;
  // A missing artifact has not begun module evaluation, so a later build may recover.
  // Retain the actual import promise (including rejection): evaluation may have had side effects.
  if (!existsSync(new URL('../../../dist/oar-process.js', import.meta.url))) return Promise.reject(new Error('OAR process bundle not built'));
  // @ts-expect-error Generated at pack time; the pinned SDK supplies its type contract.
  return processBundle = import('../../../dist/oar-process.js');
}

type RuntimePort = Pick<Runtime, 'id' | 'execution' | 'installation' | 'refusedSessionOptions' | 'manualCompaction' | 'sessionCapabilities' | 'withPlacement'>;
interface OarPmPorts {
  readonly registry: { get(id: string): RuntimePort | undefined };
  readonly capabilities: (runtime: RuntimePort, installation: AvailableInstallation) => ReturnType<OarProcessBundle['installedSessionCapabilities']>;
  readonly serve: typeof serveHostTools;
  readonly prompt: (session: Session, context: string, options: { inputId: string; signal: AbortSignal; timeoutMs: number; images?: readonly {path:string;mediaType?:string}[] }) => Promise<PromptRun>;
  readonly open_ms?: number;
  readonly cleanup_ms?: number;
}
/** Pi's native --list-models table is the authenticated model list; the packed
 * OAR process registry intentionally excludes its in-process SDK. No SDK or
 * session is started here, and unfamiliar/partial output is not a capability. */
export function decodeNativePiModels(stdout: string): readonly PmBrainChoice[] {
  const lines = stdout.trim().split(/\r?\n/u);
  const header = lines.findIndex(line => /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/u.test(line));
  if (header < 0) return [];
  const choices: PmBrainChoice[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!line.trim()) continue;
    const match = /^(\S+)\s+(\S+)\s+\d+(?:\.\d+)?[KM]?\s+\d+(?:\.\d+)?[KM]?\s+(?:yes|no)\s+(?:yes|no)\s*$/u.exec(line);
    if (!match) return [];
    const model = `${match[1]}/${match[2]}`;
    const identity = decodePmBrainIdentity({ harness: 'pi', model });
    if (identity !== null && isPiPmModel(model)) choices.push({ ...identity, preferred: false });
  }
  return choices;
}

async function discoverNativePi(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const row: PmAgentRuntimeObservation = { harness:'pi', installation:'not_found', pm_connectable:false, seat_runtime:'pi', seat_models:[] };
  const target = resolvePiPathTarget(env, { repoRoot: cwd, requireDirectLaunch: true });
  if (!target || signal.aborted) return { row, choices: [] as readonly PmBrainChoice[] };
  const installed = { ...row, installation:'installed' as const };
  const unverified = { ...row, installation:'unverified' as const };
  try {
    const output = await runHostProbe(target.command, [...target.args, '--list-models'], {cwd,env}, 7_000);
    if (signal.aborted || output.status !== 0) return { row: unverified, choices: [] as readonly PmBrainChoice[] };
    const choices = decodeNativePiModels(output.stdout);
    const verified = choices.length > 0 || /^No models available\.?\s*$/iu.test(output.stdout.trim());
    return { row: { ...(verified ? installed : unverified), pm_connectable: choices.length > 0, seat_models: [...new Set(choices.map(choice => choice.model))].slice(0,128) }, choices };
  } catch { return { row: unverified, choices: [] as readonly PmBrainChoice[] }; }
}

/** Only local adapter installation probes and native model listing. No model prompt, session, install, or new credentials. */
export async function discoverPmBrainInventory(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  sdk?: OarProcessBundle): Promise<PmAgentBrainInventory> {
  sdk ??= await loadOarProcessBundle();
  if (signal.aborted) return { choices: [], runtimes: [] };
  const overlay = scopedOverlay(env);
  const pi = resolvePiPathTarget(env, { repoRoot: cwd, requireDirectLaunch: true }) !== null;
  const runtimes = sdk.defaultRuntimes.list().filter(runtime => isAgentRuntimeId(runtime.id) && !containsSecret(runtime.id));
  const listed = await Promise.all([...runtimes.map(async runtime => {
    const seat_runtime = seatRuntimeForAgent(runtime.id);
    const observation: PmAgentRuntimeObservation = { harness: runtime.id, installation: 'unverified', pm_connectable: false, seat_runtime, seat_models: [] };
    const none = (row: PmAgentRuntimeObservation = observation) => ({ row, choices: [] as PmBrainChoice[] });
    if (signal.aborted || !runtime.installation) return none();
    let installation: Awaited<ReturnType<NonNullable<Runtime['installation']>>>;
    try { installation = await runtime.installation({ env: overlay, timeoutMs: 5_000 }); }
    catch { return none(); }
    if (signal.aborted) return none();
    if (installation.kind !== 'available') return none({ ...observation, installation: installation.kind });
    const row: PmAgentRuntimeObservation = { ...observation, installation: installation.via === 'executable' ? 'installed' : 'bundled' };
    const seatAvailable = seat_runtime !== null && (installation.via === 'executable' || runtime.id === 'pi' && pi);
    let pmCapable = runtime.id === 'pi' ? pi : runtime.execution === 'process';
    if (pmCapable && runtime.id !== 'pi') {
      try {
        const caps = sdk.installedSessionCapabilities(runtime, installation);
        pmCapable = Boolean(caps.mcpTransports?.includes('http')) &&
          !['appendSystemPrompt', 'mcpServers', 'mcpServerCredentials', ...(Object.keys(overlay).length ? ['env'] : [])]
            .some(option => Object.hasOwn(caps.refusedSessionOptions ?? {}, option));
      } catch { pmCapable = false; }
    }
    if ((!pmCapable && !seatAvailable) || !runtime.listModels) return none(row);
    try {
      const models = await runtime.listModels(installation, { cwd, env: overlay, timeoutMs: 7_000 });
      if (signal.aborted || models.kind !== 'ok') return none(row);
      const available = models.models.filter(model => !model.disabled);
      const identities = available.flatMap(model => {
        const identity = decodePmBrainIdentity({ harness: runtime.id, model: model.id });
        return identity === null ? [] : [{ ...identity, preferred: model.default === true }];
      });
      const choices = pmCapable ? identities.filter(model => runtime.id !== 'pi' || isPiPmModel(model.model)) : [];
      return { row: { ...row, pm_connectable: choices.length > 0,
        seat_models: seatAvailable ? [...new Set(identities.map(model => model.model))].slice(0, 128) : [] }, choices };
    } catch { return none(row); }
  }), ...(runtimes.some(runtime => runtime.id === 'pi') ? [] : [discoverNativePi(cwd, env, signal)])]);
  if (signal.aborted) return { choices: [], runtimes: [] };
  const seen = new Set<string>();
  const choices = listed.flatMap(entry => entry.choices).filter(choice => {
    const key = JSON.stringify([choice.harness, choice.model]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((left, right) => Number(right.preferred) - Number(left.preferred)).slice(0, 128);
  // Flags describe only the actual published selectable choices, including the bound.
  return { choices, runtimes: listed.map(({ row }) => ({ ...row, pm_connectable: choices.some(choice => choice.harness === row.harness) })) };
}

export async function discoverPmBrainChoices(cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  sdk?: OarProcessBundle): Promise<readonly PmBrainChoice[]> {
  return (await discoverPmBrainInventory(cwd, env, signal, sdk)).choices;
}

const defaultPorts = (sdk: OarProcessBundle): OarPmPorts => ({
  registry: sdk.defaultRuntimes, capabilities: sdk.installedSessionCapabilities, serve: serveHostTools, prompt: sdk.promptAndWait,
});
const prior = (reason: string): PmBrainResult => ({ outcome: 'not_submitted', cleanup: 'confirmed', reason, reply: '' });
const unknown = (reason: string): PmBrainResult => ({ outcome: 'unknown', cleanup: 'unknown', reason, reply: '' });

/** Pass only actual differences from the owning Supervisor environment; never invent login credentials. */
function scopedOverlay(env: NodeJS.ProcessEnv): Record<string, string | null> {
  const keys = new Set([...Object.keys(process.env), ...Object.keys(env)]);
  return Object.fromEntries([...keys].flatMap(key => env[key] === process.env[key] ? [] : [[key, env[key] ?? null]]));
}

/** The runtime registry is real; unsupported or unknown verified capabilities aren't invented. */
export async function eligibleOarPmRuntime(input: PmBrainInput, ports?: OarPmPorts) {
  if (!ports) {
    try { ports = defaultPorts(await loadOarProcessBundle()); }
    catch { return { reason: 'oar_bundle_unavailable' } as const; }
  }
  const runtime = ports.registry.get(input.harness);
  if (input.approvals === 'host' && !input.holdApproval) return { reason: 'oar_approval_relay_unavailable' } as const;
  if (!runtime || runtime.id !== input.harness) return { reason: 'oar_runtime_unregistered' } as const;
  // Pi has an existing process-owned adapter. OAR in-process placement does not prove process release.
  if (runtime.execution !== 'process' || !runtime.installation) return { reason: 'oar_owned_placement_unverified' } as const;
  const env = scopedOverlay(input.env ?? process.env);
  let installation: Awaited<ReturnType<NonNullable<RuntimePort['installation']>>>;
  try { installation = await runtime.installation({ env, timeoutMs: ports.open_ms ?? 30_000 }); }
  catch { return { reason: 'oar_installation_probe_unavailable' } as const; }
  if (installation.kind !== 'available') return { reason: installation.kind === 'not_found' ? 'oar_installation_not_found' : 'oar_installation_unsupported' } as const;
  try {
    const caps = ports.capabilities(runtime, installation);
    if (input.attachments?.some(file=>/\.(?:png|jpe?g|gif|webp)$/iu.test(file.name)) && caps.images!==true) return { reason: 'oar_image_input_unsupported' } as const;
    if (!caps.mcpTransports?.includes('http')) return { reason: 'oar_mcp_transport_unverified' } as const;
    if (['appendSystemPrompt', 'mcpServers', 'mcpServerCredentials', ...(input.approvals==='host'?['approvals']:[]), ...(Object.keys(env).length ? ['env'] : [])].some(option => Object.hasOwn(caps.refusedSessionOptions ?? {}, option)))
      return { reason: 'oar_required_option_refused' } as const;
    return { runtime, installation } as const;
  } catch { return { reason: 'oar_capability_unavailable' } as const; }
}

const rootRecord = (session: Session, record: RawEvent) => record.sessionId === session.id && record.agentPath.length === 0;
/** Re-fold real OAR records; a native request ID alone may be reused. No persistent native option is exposed. */
function exactPendingApproval(sdk: OarProcessBundle, session: Session, requestId: string, requestSeq: number, harness: string, model: string): PmApprovalOffer | null {
  try {
    const view=sdk.reduceSessionView(sdk.initialSessionView(session.id),session.records());
    const pending=view.pendingRequests.filter(item=>item.sessionId===session.id&&item.agentPath.length===0&&item.requestId===requestId&&item.seq===requestSeq);
    if(pending.length!==1)return null;
    const request=pending[0]!;
    if(sdk.appRequestKind(request.type,request.body)!=='approval')return null;
    const prompt=sdk.approvalOf(request.type,request.body);
    if(!prompt)return null;
    const raw=canonicalize({type:request.type,body:request.body});
    const safe=publicPmText(raw);
    const title=publicPmText(prompt.action.title??prompt.action.toolName??'Native approval request');
    const allowKinds=new Set(['allow_once','allow','accept','approved','proceed_once']);
    const denyKinds=new Set(['reject_once','deny','decline','rejected','cancel']);
    const allow=prompt.options.filter(option=>allowKinds.has(option.kind)), reject=prompt.options.filter(option=>denyKinds.has(option.kind));
    const unique=(options: readonly {optionId:string}[])=>options.length===1&&prompt.options.filter(item=>item.optionId===options[0]!.optionId).length===1;
    const decisions: PmApprovalDecision[]=[];
    // Approval is meaningful only when the whole exact request is displayed unredacted and the action has actual structured details.
    if(unique(allow)&&raw===safe&&raw.length<=6000&&title.length<=300&&prompt.action.input!==undefined)decisions.push('allow_once');
    if(reject.length>0&&new Set(prompt.options.map(option=>option.optionId)).size===prompt.options.length)decisions.push('reject');
    if(decisions.length===0)return null;
    return {harness,model,native_session_sha256:sha256Prefixed(session.id),native_request_sha256:sha256Prefixed(requestId),native_seq:requestSeq,
      action_sha256:sha256Prefixed(raw),title:title.slice(0,300)||'Native approval request',details:publicPmText(safe.slice(0,6000)),decisions};
  }catch{return null;}
}

/** Isolated dispose must have its own exit receipt. A released/accepted session is not an exited process. */
export function oarCleanupConfirmed(session: Session): boolean {
  if (session.placement !== 'isolated') return false;
  const records = session.records().filter(record => rootRecord(session, record));
  return records.some(record => record.kind === 'request' && record.direction === 'toRuntime' && record.body.kind === 'dispose'
    && records.some(response => response.seq > record.seq && response.kind === 'response' && response.requestId === record.id
      && response.body.kind === 'exited' && response.body.reason === undefined));
}
function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) { void work.catch(() => {}); return Promise.resolve(null); }
  return new Promise(resolve => {
    const abort = () => resolve(null);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, () => resolve(null)).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function runOarPmBrain(input: PmBrainInput, ports?: OarPmPorts): Promise<PmBrainResult> {
  if (!parseOperatorRequestId(input.attempt_id)) return prior('oar_input_identity_invalid');
  if (input.signal.aborted) return prior('cancelled_before_launch');
  let files:ReturnType<typeof verifyPmAttachments>;
  try {files=verifyPmAttachments(input.env??process.env,input.attachments??[]);}catch{return prior('pm_attachment_unavailable');}
  const refreshAttachments=()=>{try{files=verifyPmAttachments(input.env??process.env,input.attachments??[]);return true;}catch{return false;}};
  let sdk: OarProcessBundle;
  try { sdk = await loadOarProcessBundle(); } catch { return prior('oar_bundle_unavailable'); }
  ports ??= defaultPorts(sdk);
  const eligible = await eligibleOarPmRuntime(input, ports);
  if (eligible.reason !== undefined) return prior(eligible.reason);
  if (input.signal.aborted) return prior('cancelled_before_launch');
  let served: Awaited<ReturnType<typeof serveHostTools>> | null = null;
  let session: Session | null = null;
  let result = prior('oar_start_unavailable');
  let openingUnknown = false;
  let invoked = false;
  let unsubscribe: (() => void) | undefined;
  let nativeAsk = false;
  const holds=new Map<string,{offer:PmApprovalOffer;answering:boolean;answerSeq:number|null;done:Promise<void>}>();
  const relayLifetime=new AbortController();
  const ask = new AbortController();
  try {
    served = await ports.serve(`rh_pm_${randomUUID().replaceAll('-', '').slice(0, 12)}`, input.tools, 'Project PM tools for this turn only.');
    openingUnknown = true;
    const overlay = scopedOverlay(input.env ?? process.env);
    const open = eligible.runtime.withPlacement('isolated').session(eligible.installation, {
      cwd: input.cwd, model: input.model, appendSystemPrompt: input.system_prompt,
      mcpServers: [served.server], retainedBytes: 1024 * 1024,
      ...(Object.keys(overlay).length ? { env: overlay } : {}),
      // Only the explicit owner-selected Brain enables this adapter capability; no default/profile changes.
      ...(input.approvals==='host'?{approvals:'host' as const}:{}),
    });
    const opening = AbortSignal.any([input.signal, AbortSignal.timeout(ports.open_ms ?? 30_000)]);
    session = await within(open, opening);
    if (session === null) {
      // A missing open result cannot prove an owned process was reclaimed. Never try a second Brain.
      openingUnknown = true;
      result = unknown('oar_open_outcome_unknown');
      void open.then(late => late.dispose(), () => {}).catch(() => {});
    } else {
      openingUnknown = false;
      const owned = session;
      const markedAsk = () => { nativeAsk = true; ask.abort(); };
      // OAR may already have answered a native request during open. Observe
      // retained records as well as future events, not an imagined live relay.
      for (const record of owned.records()) {
        if (record.kind === 'request' && record.direction === 'toApp' && record.body.kind === 'native'
          && sdk.appRequestKind(record.body.type, record.body.native) !== 'service') markedAsk();
      }
      unsubscribe = owned.events(event=>{
        if (event.kind==='app_request') {
          if(sdk.appRequestKind(event.type)==='service')return;
          if(input.approvals!=='host'||!input.holdApproval||!owned.answerApproval||!invoked||!rootRecord(owned,event as unknown as RawEvent)){markedAsk();return;}
          const offer=exactPendingApproval(sdk,owned,event.requestId,event.seq,input.harness,input.model);
          if(!offer){markedAsk();return;}
          const key=`${event.requestId}\0${event.seq}`;
          if(holds.has(key))return;
          const current=()=>!relayLifetime.signal.aborted&&!input.signal.aborted&&!ask.signal.aborted&&
            exactPendingApproval(sdk,owned,event.requestId,event.seq,input.harness,input.model)?.action_sha256===offer.action_sha256;
          const entry={offer,answering:false,answerSeq:null as number|null,done:Promise.resolve()};
          holds.set(key,entry);
          const live: PmApprovalLive={pending:current,async answer(decision){
            if(!current()||!offer.decisions.includes(decision))return null;
            entry.answering=true;
            const outcome=await owned.answerApproval!(event.requestId,{kind:decision});
            if(outcome.kind!=='answered'||outcome.requestId!==event.requestId||outcome.seq<=event.seq
              ||!rootRecord(owned,outcome.response)||outcome.response.requestId!==event.requestId||outcome.response.seq!==outcome.seq||outcome.response.body.kind!=='answered'
              ||!owned.records().some(record=>rootRecord(owned,record)&&record.kind==='response'&&record.requestId===event.requestId&&record.seq===outcome.seq&&record.body.kind==='answered'))return null;
            entry.answerSeq=outcome.seq;
            return outcome.seq;
          }};
          entry.done=input.holdApproval(offer,live,AbortSignal.any([input.signal,relayLifetime.signal,ask.signal])).then(receipt=>{
            if(receipt?.state!=='answered'||receipt.answer_seq!==entry.answerSeq)markedAsk();
          },()=>markedAsk()).finally(()=>holds.delete(key));
        } else if(event.kind==='app_request_cancelled'||event.kind==='app_answered') {
          const related=[...holds.entries()].filter(([key])=>key.startsWith(`${event.requestId}\0`));
          // An unexpected automatic answer/withdrawal is not our owner's proven decision.
          if(related.some(([,entry])=>event.kind==='app_request_cancelled'||!entry.answering))markedAsk();
        }
      },{cursor:{sessionId:owned.id,afterSeq:-1}});
      if (nativeAsk) result = unknown('oar_native_request_observed');
      else if (input.approvals==='host' && typeof owned.answerApproval!=='function') result = prior('oar_approval_control_unavailable');
      else if (owned.placement !== 'isolated') result = unknown('oar_owned_placement_unverified');
      else if (owned.model().value !== input.model || owned.status().value.kind !== 'idle') result = prior('oar_model_or_idle_unverified');
      else {
        while (!opening.aborted && !served.listed() && !nativeAsk) await Bun.sleep(20);
        if (nativeAsk) result = unknown('oar_native_request_observed');
        else if (opening.aborted || !served.listed()) result = prior('oar_tool_binding_unverified');
        else if (files.some(file=>file.mime!==null) && owned.capabilities.images!==true) result=prior('oar_image_input_unsupported');
        else if (!refreshAttachments()) result=prior('pm_attachment_unavailable');
        else if (input.before_submit !== undefined && !input.before_submit()) result = prior('pm_scope_changed');
        else {
          const images=files.flatMap(file=>file.mime===null?[]:[{path:file.path,mediaType:file.mime}]);
          invoked = true;
          const turn = AbortSignal.any([input.signal, ask.signal, AbortSignal.timeout(input.timeout_ms ?? 15 * 60_000)]);
          const run = await within(ports.prompt(owned, input.context, { inputId: input.attempt_id, signal: turn, timeoutMs: input.timeout_ms ?? 15 * 60_000, ...(images.length?{images}:{}) }), turn);
          if (run?.kind==='ended' && holds.size>0) {
            // A turn cannot complete around an outstanding approval. A verified answer callback may still be writing its durable receipt.
            if([...holds.values()].some(entry=>!entry.answering))markedAsk();
            else await within(Promise.all([...holds.values()].map(entry=>entry.done)),turn);
          }
          if (nativeAsk||holds.size>0) result = unknown('oar_native_request_observed');
          else if (run?.kind === 'ended' && run.outcome.kind === 'completed') result = { outcome: 'completed', cleanup: 'unknown', reason: 'native_settled', reply: publicPmText(run.text) };
          else result = unknown('oar_turn_outcome_unknown');
        }
      }
    }
  } catch { result = invoked || session !== null || openingUnknown ? unknown('oar_attempt_unknown') : prior('oar_start_unavailable'); }
  finally {
    relayLifetime.abort();
    const relayDone=within(Promise.allSettled([...holds.values()].map(entry=>entry.done)),AbortSignal.timeout(ports.cleanup_ms??30_000));
    let cleaned = !openingUnknown && session === null;
    if (session !== null) {
      const disposed = await within(session.dispose().then(() => true), AbortSignal.timeout(ports.cleanup_ms ?? 30_000));
      cleaned = disposed === true && oarCleanupConfirmed(session);
    }
    unsubscribe?.();
    if (served !== null) try { await served.close(); } catch { cleaned = false; }
    if(await relayDone===null)result=unknown('oar_approval_relay_unverified');
    if (!cleaned) result = { ...result, outcome: 'unknown', cleanup: 'unknown', reason: 'oar_cleanup_unverified' };
    else result = { ...result, cleanup: 'confirmed' };
  }
  return result;
}
