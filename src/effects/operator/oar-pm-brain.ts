// The same deterministic PM attempt uses actual OAR registry/probe and one isolated session.
import { randomUUID } from 'node:crypto';
import {
  appRequestKind, defaultRuntimes, installedSessionCapabilities, promptAndWait,
  type AvailableInstallation, type Runtime, type RawEvent, type Session, type PromptRun,
} from '@botiverse/oar';
import type { PiPmBrainInput, PiPmBrainResult } from './pi-pm-brain';
import { serveHostTools } from './host-tools';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { publicPmText } from '../../core/security/public-board-text';

type RuntimePort = Pick<Runtime, 'id' | 'execution' | 'installation' | 'refusedSessionOptions' | 'manualCompaction' | 'sessionCapabilities' | 'withPlacement'>;
interface OarPmInput extends PiPmBrainInput { readonly harness: string }
interface OarPmPorts {
  readonly registry: { get(id: string): RuntimePort | undefined };
  readonly capabilities: (runtime: RuntimePort, installation: AvailableInstallation) => ReturnType<typeof installedSessionCapabilities>;
  readonly serve: typeof serveHostTools;
  readonly prompt: (session: Session, context: string, options: { inputId: string; signal: AbortSignal; timeoutMs: number }) => Promise<PromptRun>;
  readonly open_ms?: number;
  readonly cleanup_ms?: number;
}
const defaultPorts: OarPmPorts = {
  registry: defaultRuntimes, capabilities: installedSessionCapabilities, serve: serveHostTools, prompt: promptAndWait,
};
const prior = (reason: string): PiPmBrainResult => ({ outcome: 'not_submitted', cleanup: 'confirmed', reason, reply: '' });
const unknown = (reason: string): PiPmBrainResult => ({ outcome: 'unknown', cleanup: 'unknown', reason, reply: '' });

/** Pass only actual differences from the owning Supervisor environment; never invent login credentials. */
function scopedOverlay(env: NodeJS.ProcessEnv): Record<string, string | null> {
  const keys = new Set([...Object.keys(process.env), ...Object.keys(env)]);
  return Object.fromEntries([...keys].flatMap(key => env[key] === process.env[key] ? [] : [[key, env[key] ?? null]]));
}

/** The runtime registry is real; unsupported or unknown verified capabilities aren't invented. */
export async function eligibleOarPmRuntime(input: OarPmInput, ports: OarPmPorts = defaultPorts) {
  const runtime = ports.registry.get(input.harness);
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
    if (!caps.mcpTransports?.includes('http')) return { reason: 'oar_mcp_transport_unverified' } as const;
    if (['appendSystemPrompt', 'mcpServers', 'mcpServerCredentials', ...(Object.keys(env).length ? ['env'] : [])].some(option => Object.hasOwn(caps.refusedSessionOptions ?? {}, option)))
      return { reason: 'oar_required_option_refused' } as const;
    return { runtime, installation } as const;
  } catch { return { reason: 'oar_capability_unavailable' } as const; }
}

const rootRecord = (session: Session, record: RawEvent) => record.sessionId === session.id && record.agentPath.length === 0;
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

export async function runOarPmBrain(input: OarPmInput, ports: OarPmPorts = defaultPorts): Promise<PiPmBrainResult> {
  if (!parseOperatorRequestId(input.attempt_id)) return prior('oar_input_identity_invalid');
  if (input.signal.aborted) return prior('cancelled_before_launch');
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
  const ask = new AbortController();
  try {
    served = await ports.serve(`rh_pm_${randomUUID().replaceAll('-', '').slice(0, 12)}`, input.tools, 'Project PM tools for this turn only.');
    openingUnknown = true;
    const overlay = scopedOverlay(input.env ?? process.env);
    const open = eligible.runtime.withPlacement('isolated').session(eligible.installation, {
      cwd: input.cwd, model: input.model, appendSystemPrompt: input.system_prompt,
      mcpServers: [served.server], retainedBytes: 1024 * 1024,
      ...(Object.keys(overlay).length ? { env: overlay } : {}),
      // Owner selected OAR's native default policy. Never inject a different profile or reply to a native ask.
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
          && appRequestKind(record.body.type, record.body.native) !== 'service') markedAsk();
      }
      unsubscribe = owned.events(event => {
        if (event.kind === 'app_request' && appRequestKind(event.type) !== 'service') markedAsk();
      }, { cursor: { sessionId: owned.id, afterSeq: -1 } });
      if (nativeAsk) result = unknown('oar_native_request_observed');
      else if (owned.placement !== 'isolated') result = unknown('oar_owned_placement_unverified');
      else if (owned.model().value !== input.model || owned.status().value.kind !== 'idle') result = prior('oar_model_or_idle_unverified');
      else {
        while (!opening.aborted && !served.listed() && !nativeAsk) await Bun.sleep(20);
        if (nativeAsk) result = unknown('oar_native_request_observed');
        else if (opening.aborted || !served.listed()) result = prior('oar_tool_binding_unverified');
        else if (input.before_submit !== undefined && !input.before_submit()) result = prior('pm_scope_changed');
        else {
          invoked = true;
          const turn = AbortSignal.any([input.signal, ask.signal, AbortSignal.timeout(input.timeout_ms ?? 15 * 60_000)]);
          const run = await within(ports.prompt(owned, input.context, { inputId: input.attempt_id, signal: turn, timeoutMs: input.timeout_ms ?? 15 * 60_000 }), turn);
          if (nativeAsk) result = unknown('oar_native_request_observed');
          else if (run?.kind === 'ended' && run.outcome.kind === 'completed') result = { outcome: 'completed', cleanup: 'unknown', reason: 'native_settled', reply: publicPmText(run.text) };
          else result = unknown('oar_turn_outcome_unknown');
        }
      }
    }
  } catch { result = invoked || session !== null || openingUnknown ? unknown('oar_attempt_unknown') : prior('oar_start_unavailable'); }
  finally {
    let cleaned = !openingUnknown && session === null;
    if (session !== null) {
      const disposed = await within(session.dispose().then(() => true), AbortSignal.timeout(ports.cleanup_ms ?? 30_000));
      cleaned = disposed === true && oarCleanupConfirmed(session);
    }
    unsubscribe?.();
    if (served !== null) try { await served.close(); } catch { cleaned = false; }
    if (!cleaned) result = { ...result, outcome: 'unknown', cleanup: 'unknown', reason: 'oar_cleanup_unverified' };
    else result = { ...result, cleanup: 'confirmed' };
  }
  return result;
}
