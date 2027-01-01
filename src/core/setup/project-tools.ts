import { isRecord } from '../evidence/is-record';
import { containsSecret } from '../security/secret-patterns';
import { MAX_NATIVE_TOOLS, decodePluginDeclarations, type PluginDeclaration, safeMcpServerId, safeNativeToolHostname } from './native-tools';

export type PiProjectMcpDeclaration =
  | { readonly id: string; readonly kind: 'definition'; readonly hostname: string | null }
  | { readonly id: string; readonly kind: 'override'; readonly hostname: null };

/** Static project declarations only. No assertion of native enablement or availability. */
export interface ProjectToolsV1 {
  readonly protocol: 1;
  readonly kind: 'project_tool_declarations';
  readonly repository_id: string;
  readonly claude_skill_folders: readonly string[] | null;
  readonly claude_plugin_declarations: readonly PluginDeclaration[] | null;
  readonly codex_plugin_declarations: readonly PluginDeclaration[] | null;
  readonly claude_mcp: readonly { readonly id: string; readonly hostname: string | null }[] | null;
  readonly agent_skill_folders: ProjectToolsV1['claude_skill_folders'];
  readonly codex_mcp: ProjectToolsV1['claude_mcp'];
  readonly pi_skill_folders: ProjectToolsV1['claude_skill_folders'];
  readonly pi_mcp: readonly PiProjectMcpDeclaration[] | null;
  readonly antigravity_mcp: ProjectToolsV1['claude_mcp'];
}
export type ProjectToolDeclarations = Omit<ProjectToolsV1, 'protocol' | 'kind' | 'repository_id'>;
export const unknownProjectToolDeclarations = (): ProjectToolDeclarations => ({ claude_skill_folders: null, claude_plugin_declarations: null, codex_plugin_declarations:null, claude_mcp: null, agent_skill_folders: null, codex_mcp: null, pi_skill_folders: null, pi_mcp: null, antigravity_mcp: null });
export const PROJECT_TOOLS_ROUTE = /^\/api\/v1\/repositories\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/tool-declarations$/u;
export const projectToolsPath = (id: string) => `/api/v1/repositories/${encodeURIComponent(id)}/tool-declarations`;

export function decodeProjectTools(value: unknown): ProjectToolsV1 {
  const invalid = (): never => { throw new Error('project_tool_declarations_invalid'); };
  if (!isRecord(value) || Object.keys(value).sort().join() !== 'agent_skill_folders,antigravity_mcp,claude_mcp,claude_plugin_declarations,claude_skill_folders,codex_mcp,codex_plugin_declarations,kind,pi_mcp,pi_skill_folders,protocol,repository_id'
    || value.protocol !== 1 || value.kind !== 'project_tool_declarations'
    || typeof value.repository_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.repository_id) || containsSecret(value.repository_id)) return invalid();
  const rows = <T>(raw: unknown, decode: (row: unknown) => T | null, key: (row: T) => string): readonly T[] | null => {
    if (raw === null) return null;
    if (!Array.isArray(raw) || raw.length > MAX_NATIVE_TOOLS) return invalid();
    const result: T[] = [];
    for (const entry of raw) {
      const row = decode(entry);
      if (row === null || (result.length > 0 && key(result.at(-1)!) >= key(row))) return invalid();
      result.push(row);
    }
    return result;
  };
  const skills = (raw: unknown) => rows(raw, raw => safeMcpServerId(raw) ? raw : null, row => row);
  const mcp = (raw: unknown) => rows(raw, raw => isRecord(raw) && Object.keys(raw).sort().join() === 'hostname,id' && safeMcpServerId(raw.id)
    && (raw.hostname === null || safeNativeToolHostname(raw.hostname)) ? { id: raw.id, hostname: raw.hostname } : null, row => row.id);
  const plugins=decodePluginDeclarations(value.claude_plugin_declarations),codexPlugins=decodePluginDeclarations(value.codex_plugin_declarations);
  if(plugins===undefined||codexPlugins===undefined)return invalid();
  const pi = rows<PiProjectMcpDeclaration>(value.pi_mcp, raw => {
    if (!isRecord(raw) || Object.keys(raw).sort().join() !== 'hostname,id,kind' || !safeMcpServerId(raw.id)) return null;
    if (raw.kind === 'override' && raw.hostname === null) return { id: raw.id, kind: 'override', hostname: null };
    return raw.kind === 'definition' && (raw.hostname === null || safeNativeToolHostname(raw.hostname)) ? { id: raw.id, kind: 'definition', hostname: raw.hostname } : null;
  }, row => row.id);
  if (pi !== null && new Set(pi.map(row => row.id.replace(/-/g, '_'))).size !== pi.length) return invalid();
  return { protocol: 1, kind: 'project_tool_declarations', repository_id: value.repository_id, claude_skill_folders: skills(value.claude_skill_folders), claude_plugin_declarations: plugins, codex_plugin_declarations:codexPlugins, claude_mcp: mcp(value.claude_mcp), agent_skill_folders: skills(value.agent_skill_folders), codex_mcp: mcp(value.codex_mcp), pi_skill_folders: skills(value.pi_skill_folders), pi_mcp: pi, antigravity_mcp: mcp(value.antigravity_mcp) };
}
