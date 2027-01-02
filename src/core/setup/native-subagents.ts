import { isRecord } from '../evidence/is-record';
import { containsSecret } from '../security/secret-patterns';
import { MAX_NATIVE_TOOLS, safeMcpServerId } from './native-tools';

/** RH inventories native definitions; Seats and PM are its only orchestration roles.
 * Native Claude swarm, Codex parallel and Antigravity orchestration stay with their hosts.
 * A Claude Agent deny prevents future spawn (not a running-task stop); Codex agents.enabled
 * controls the harness as a whole (not an individual declaration). RH does not mutate those
 * permissions or stop native subagents. Use the host's own configuration/session interface.
 * https://code.claude.com/docs/en/sub-agents#disable-specific-subagents
 * https://developers.openai.com/codex/subagents
 * https://code.claude.com/docs/en/agent-teams (interactive teammates only; SDK/print mode uses subagents).
 */
export interface NativeSubagent {
  readonly id: string;
  readonly source: 'agent_file' | 'config_declaration';
  /** Explicit declaration in this file scope, not runtime availability or effective permissions. */
  readonly configured_state: 'enabled' | 'disabled' | 'unknown';
  readonly model: string | null;
  readonly description_configured: boolean;
}
export interface NativeSubagentParameters {
  readonly claude: { readonly agent_tool_denied:boolean|null; readonly agent_teams_enabled:boolean|null; readonly agent_teams_source:'settings.json'|'settings.local.json'|null; readonly deny_sources:readonly ('settings.json'|'settings.local.json')[] }|null;
  readonly codex: {
    readonly enabled:boolean|null;
    readonly max_concurrent_threads_per_session:number|null;
    readonly max_threads:number|null;
    readonly default_subagent_model:string|null;
    readonly default_subagent_reasoning_effort:string|null;
  }|null;
}
export interface NativeSubagentsV1 {
  readonly protocol: 1;
  readonly kind: 'native_subagents';
  readonly scope: 'global' | 'project';
  readonly repository_id: string | null;
  readonly claude: readonly NativeSubagent[] | null;
  readonly codex: readonly NativeSubagent[] | null;
  readonly parameters: NativeSubagentParameters;
}
export type NativeSubagentDeclarations = Pick<NativeSubagentsV1, 'claude' | 'codex' | 'parameters'>;
export const unknownNativeSubagents = (): NativeSubagentDeclarations => ({claude:null,codex:null,parameters:{claude:null,codex:null}});
export const NATIVE_SUBAGENTS_GLOBAL_PATH = '/api/v1/settings/native-subagents';
export const NATIVE_SUBAGENTS_PROJECT_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/native-subagents$/u;
export const nativeSubagentsProjectPath = (id:string):string => `/api/v1/repositories/${encodeURIComponent(id)}/native-subagents`;
export const safeNativeSubagentModel = (value:unknown): value is string =>
  typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(value) && !containsSecret(value);

export const isNativeSubagentEffort = (value:unknown):value is string => typeof value==='string' && ['none','minimal','low','medium','high','xhigh','max','ultra'].includes(value);

export function decodeNativeSubagents(raw:unknown):NativeSubagentsV1 {
  const invalid = ():never => { throw new Error('native_subagents_invalid'); };
  if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'claude,codex,kind,parameters,protocol,repository_id,scope'
    || raw.protocol !== 1 || raw.kind !== 'native_subagents'
    || (raw.scope !== 'global' && raw.scope !== 'project')
    || (raw.scope === 'global' ? raw.repository_id !== null : typeof raw.repository_id!=='string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(raw.repository_id) || containsSecret(raw.repository_id))) return invalid();
  const rows=(value:unknown, claude:boolean):readonly NativeSubagent[]|null=>{
    if(value===null)return null;
    if(!Array.isArray(value)||value.length>MAX_NATIVE_TOOLS)return invalid();
    const out:NativeSubagent[]=[];
    for(const row of value){
      if(!isRecord(row)||Object.keys(row).sort().join()!=='configured_state,description_configured,id,model,source'
        || !safeMcpServerId(row.id) || (row.source!=='agent_file'&&(claude||row.source!=='config_declaration'))
        || (row.configured_state!=='enabled'&&row.configured_state!=='disabled'&&row.configured_state!=='unknown')
        || (row.model!==null&&!safeNativeSubagentModel(row.model)) || typeof row.description_configured!=='boolean'
        || (out.length>0&&out.at(-1)!.id>=row.id)) return invalid();
      out.push({id:row.id,source:row.source,configured_state:row.configured_state,model:row.model,description_configured:row.description_configured});
    }
    return out;
  };
  const parameters=raw.parameters;
  if(!isRecord(parameters)||Object.keys(parameters).sort().join()!=='claude,codex')return invalid();
  const claude=parameters.claude;
  if(claude!==null&&(!isRecord(claude)||Object.keys(claude).sort().join()!=='agent_teams_enabled,agent_teams_source,agent_tool_denied,deny_sources'
    ||(claude.agent_teams_enabled!==null&&typeof claude.agent_teams_enabled!=='boolean')
    ||(claude.agent_teams_source!==null&&claude.agent_teams_source!=='settings.json'&&(raw.scope!=='project'||claude.agent_teams_source!=='settings.local.json'))
    ||(claude.agent_teams_enabled===null)!==(claude.agent_teams_source===null)
    ||(claude.agent_tool_denied!==null&&typeof claude.agent_tool_denied!=='boolean')||!Array.isArray(claude.deny_sources)
    ||claude.deny_sources.length>2||new Set(claude.deny_sources).size!==claude.deny_sources.length
    ||claude.deny_sources.some(source=>source!=='settings.json'&&(raw.scope!=='project'||source!=='settings.local.json'))
    ||(claude.agent_tool_denied===true)!==(claude.deny_sources.length>0)))return invalid();
  const codex=parameters.codex;
  const count=(v:unknown)=>v===null||(typeof v==='number'&&Number.isSafeInteger(v)&&v>0);
  if(codex!==null&&(!isRecord(codex)||Object.keys(codex).sort().join()!=='default_subagent_model,default_subagent_reasoning_effort,enabled,max_concurrent_threads_per_session,max_threads'
    ||(codex.enabled!==null&&typeof codex.enabled!=='boolean')
    ||!count(codex.max_concurrent_threads_per_session)||!count(codex.max_threads)
    ||(codex.default_subagent_model!==null&&!safeNativeSubagentModel(codex.default_subagent_model))
    ||(codex.default_subagent_reasoning_effort!==null&&!isNativeSubagentEffort(codex.default_subagent_reasoning_effort))))return invalid();
  return {protocol:1,kind:'native_subagents' ,scope:raw.scope,repository_id:raw.repository_id as string|null,claude:rows(raw.claude,true),codex:rows(raw.codex,false),parameters:parameters as unknown as NativeSubagentParameters};
}
