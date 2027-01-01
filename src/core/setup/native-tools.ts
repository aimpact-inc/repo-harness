import { isRecord } from '../evidence/is-record';
import { containsSecret } from '../security/secret-patterns';

/** A bounded projection of standard global provider files, not a live capability inventory. */
export interface PluginDeclaration { readonly id:string; readonly enabled:boolean }
export interface ObservedPlugin { readonly id:string; readonly version:string|null }
export interface SetupNativeTools {
  readonly claude_plugins: readonly { readonly id: string; readonly version: string | null; readonly configured_enabled: boolean | null }[] | null;
  readonly codex_plugin_declarations: readonly PluginDeclaration[] | null;
  readonly antigravity_plugins: readonly ObservedPlugin[] | null;
  readonly claude_mcp: SetupNativeTools['codex_mcp'];
  readonly codex_mcp: readonly { readonly id: string; readonly hostname: string | null }[] | null;
  readonly antigravity_mcp: SetupNativeTools['codex_mcp'];
  readonly pi_mcp: readonly { readonly id: string; readonly hostname: string | null }[] | null;
}

export const unknownNativeTools = (): SetupNativeTools => ({ claude_plugins: null, codex_plugin_declarations:null, antigravity_plugins:null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null });
export const MAX_NATIVE_TOOLS = 256;
const safe = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && value.length <= 160 && pattern.test(value) && !containsSecret(value);
export const safeClaudePluginId = (value: unknown): value is string =>
  safe(value, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}@[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);
export const safeMcpServerId = (value: unknown): value is string =>
  safe(value, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);
export const safeNativeToolVersion = (value: unknown): value is string =>
  safe(value, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u)
  && (value.split('+')[0]!.match(/-(.+)$/u)?.[1]?.split('.').every(part => !/^0\d+$/u.test(part)) ?? true);

/** DNS names only. Never accept raw URL, userinfo, ports, IP addresses, paths or headers. */
export const safeNativeToolHostname = (value: unknown): value is string =>
  safe(value, /^(?:[a-z][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{0,62}$/u)
  && value.split('.').every(label => !label.endsWith('-'));

const closed = (value: unknown, keys: string): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).sort().join() === keys;

function rows<T extends {readonly id: string}>(value: unknown, decode: (row: unknown) => T | null): readonly T[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_NATIVE_TOOLS) return undefined;
  const result: T[] = [];
  for (const raw of value) {
    const row = decode(raw);
    if (row === null || (result.length > 0 && result.at(-1)!.id >= row.id)) return undefined;
    result.push(row);
  }
  return result;
}

export function decodePluginDeclarations(value:unknown):readonly PluginDeclaration[]|null|undefined {
  return rows(value, raw => closed(raw,'enabled,id')&&safeClaudePluginId(raw.id)&&typeof raw.enabled==='boolean' ? {id:raw.id,enabled:raw.enabled}:null);
}

export function decodeSetupNativeTools(value: unknown): SetupNativeTools | null {
  if (!closed(value,'antigravity_mcp,antigravity_plugins,claude_mcp,claude_plugins,codex_mcp,codex_plugin_declarations,pi_mcp')) return null;
  const claude = rows(value.claude_plugins, raw => closed(raw,'configured_enabled,id,version') && safeClaudePluginId(raw.id)
    && (raw.version === null || safeNativeToolVersion(raw.version))
    && (raw.configured_enabled === null || typeof raw.configured_enabled === 'boolean')
    ? {id:raw.id,version:raw.version,configured_enabled:raw.configured_enabled} : null);
  const mcp = (raw:unknown) => closed(raw,'hostname,id') && safeMcpServerId(raw.id)
    && (raw.hostname === null || safeNativeToolHostname(raw.hostname)) ? {id:raw.id,hostname:raw.hostname} : null;
  const codexPlugins=decodePluginDeclarations(value.codex_plugin_declarations);
  const agyPlugins=rows(value.antigravity_plugins, raw=>closed(raw,'id,version')&&safeMcpServerId(raw.id)&&(raw.version===null||safeNativeToolVersion(raw.version))?{id:raw.id,version:raw.version}:null);
  const claudeMcp = rows(value.claude_mcp,mcp), codex = rows(value.codex_mcp,mcp), pi = rows(value.pi_mcp,mcp), agy = rows(value.antigravity_mcp,mcp);
  if(pi&&new Set(pi.map(row=>row.id.replace(/-/g,'_'))).size!==pi.length)return null;
  return codexPlugins===undefined || agyPlugins===undefined || claude === undefined || claudeMcp === undefined || codex === undefined || pi === undefined || agy === undefined ? null : {claude_plugins:claude,codex_plugin_declarations:codexPlugins,antigravity_plugins:agyPlugins,claude_mcp:claudeMcp,codex_mcp:codex,pi_mcp:pi,antigravity_mcp:agy};
}
