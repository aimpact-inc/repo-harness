import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parseJsonText, parseTomlText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import { hasUniqueJsonMembers } from '../../core/evidence/json-object-update';
import { MAX_NATIVE_TOOLS, safeClaudePluginId, safeMcpServerId, safeNativeToolHostname, safeNativeToolVersion, unknownNativeTools, type SetupNativeTools } from '../../core/setup/native-tools';

const MAX_CONFIG_BYTES = 1024 * 1024;

/** Existing, standard, regular files only; never open plugin paths, commands, profiles or credential stores. */
function readGlobalMetadata(home: string, parts: readonly string[]): string | null {
  try {
    let path = home;
    for (const part of parts.slice(0,-1)) {
      path = join(path,part);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    path = join(path,parts.at(-1)!);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null;
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_CONFIG_BYTES || opened.ino !== stat.ino || opened.dev !== stat.dev) return null;
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES+1);
      let end = 0;
      while (end < bytes.length) {
        const count = readSync(fd,bytes,end,bytes.length-end,null);
        if (count === 0) break;
        end += count;
      }
      if (end > MAX_CONFIG_BYTES) return null;
      return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,end));
    } finally { closeSync(fd); }
  } catch { return null; }
}

function claudePlugins(text: string | null): SetupNativeTools['claude_plugins'] {
  if (text === null) return null;
  try {
    const root = parseJsonText(text,null);
    if (!hasUniqueJsonMembers(text) || !isRecord(root) || root.version !== 2 || !isRecord(root.plugins)) return null;
    const keys = Object.keys(root.plugins);
    if (keys.length > MAX_NATIVE_TOOLS) return null;
    const rows: NonNullable<SetupNativeTools['claude_plugins']>[number][] = [];
    for (const id of keys.sort()) {
      const entries = root.plugins[id];
      if (!Array.isArray(entries) || !entries.every(entry => isRecord(entry) && ['user','project','local','managed'].includes(String(entry.scope)))) return null;
      const user = entries.filter(entry => entry.scope === 'user');
      if (user.length === 0) continue;
      if (user.length !== 1 || !safeClaudePluginId(id)) return null;
      // Native versions can be hashes or other labels. Only expose verified SemVer shape.
      rows.push({id,version:safeNativeToolVersion(user[0].version) ? user[0].version : null});
    }
    return rows;
  } catch { return null; }
}

function remoteHostname(value: string): { readonly hostname: string | null } | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname) return null;
    return { hostname: !url.username && !url.password && safeNativeToolHostname(url.hostname) ? url.hostname : null };
  } catch { return null; }
}

/** Basic shape of the pinned Pi descriptor. This is metadata, not native OAuth/config validation. */
function piDescriptorShape(server:Record<string,unknown>):boolean {
  const stringRecord=(value:unknown)=>isRecord(value)&&Object.values(value).every(entry=>typeof entry==='string');
  return (server.enabled===undefined||typeof server.enabled==='boolean')
    &&(server.timeout===undefined||(typeof server.timeout==='number'&&server.timeout>0))
    &&(server.description===undefined||typeof server.description==='string')
    &&(server.cwd===undefined||typeof server.cwd==='string')
    &&(server.args===undefined||(Array.isArray(server.args)&&server.args.every(arg=>typeof arg==='string')))
    &&(server.env===undefined||stringRecord(server.env))
    &&(server.headers===undefined||stringRecord(server.headers));
}

/** Documented standard AGY metadata shape, not validation by the native parser. */
function agyDescriptorShape(server:Record<string,unknown>):boolean {
  const stringRecord=(value:unknown)=>isRecord(value)&&Object.values(value).every(entry=>typeof entry==='string');
  const stringArray=(value:unknown)=>Array.isArray(value)&&value.every(entry=>typeof entry==='string');
  return (server.disabled===undefined||typeof server.disabled==='boolean')
    &&(server.timeoutSeconds===undefined||(typeof server.timeoutSeconds==='number'&&Number.isInteger(server.timeoutSeconds)))
    &&(server.cwd===undefined||typeof server.cwd==='string')
    &&(server.args===undefined||stringArray(server.args))
    &&(server.env===undefined||stringRecord(server.env))
    &&(server.headers===undefined||stringRecord(server.headers))
    &&(server.oauth===undefined||isRecord(server.oauth))
    &&(server.authProviderType===undefined||typeof server.authProviderType==='string')
    &&(server.enabledTools===undefined||stringArray(server.enabledTools))
    &&(server.disabledTools===undefined||stringArray(server.disabledTools))
    &&(server.tools===undefined||isRecord(server.tools));
}

function mcpRows(servers:unknown,mode:'codex'|'pi'|'antigravity'='codex'):SetupNativeTools['codex_mcp'] {
  if(!isRecord(servers)||Object.keys(servers).length>MAX_NATIVE_TOOLS)return null;
  const rows:NonNullable<SetupNativeTools['codex_mcp']>[number][]=[];
  const namespaces=new Set<string>();
  for(const id of Object.keys(servers).sort()) {
    const server=servers[id];
    if(!safeMcpServerId(id)||!isRecord(server))return null;
    const command=typeof server.command==='string'&&server.command.trim().length>0;
    if(mode==='antigravity'&&(Object.hasOwn(server,'httpUrl')||Object.hasOwn(server,'sseUrl')
      ||(Object.hasOwn(server,'serverUrl')&&Object.hasOwn(server,'url'))||!agyDescriptorShape(server)))return null;
    const urlKey=mode==='antigravity'&&Object.hasOwn(server,'serverUrl')?'serverUrl':'url';
    const endpoint=server[urlKey];
    const url=typeof endpoint==='string'&&endpoint.trim().length>0;
    if(command===url||(Object.hasOwn(server,'command')&&!command)||(Object.hasOwn(server,urlKey)&&!url))return null;
    if(mode==='pi'){
      if(!piDescriptorShape(server))return null;
      // Pi 1.9 normalizes hyphens to underscores in MCP namespaces; ambiguous IDs are not a reliable inventory.
      const namespace=id.replace(/-/g,'_');
      if(namespaces.has(namespace))return null;
      namespaces.add(namespace);
      if(server.type!==undefined&&(command?server.type!=='stdio':server.type!=='http'&&server.type!=='streamable-http'))return null;
    }
    const remote=url?remoteHostname(endpoint as string):{hostname:null};
    if(remote===null)return null;
    rows.push({id,hostname:remote.hostname});
  }
  return rows;
}

function codexMcp(text:string|null):SetupNativeTools['codex_mcp'] {
  if(text===null)return null;
  try{
    const root=parseTomlText(text,null);
    return !isRecord(root)?null:!Object.hasOwn(root,'mcp_servers')?[]:mcpRows(root.mcp_servers);
  }catch{return null;}
}

function piMcp(text:string|null):SetupNativeTools['pi_mcp'] {
  if(text===null)return null;
  try{
    const root=parseJsonText(text,null);
    return !hasUniqueJsonMembers(text)||!isRecord(root)?null:!Object.hasOwn(root,'mcpServers')?[]:mcpRows(root.mcpServers,'pi');
  }catch{return null;}
}

function antigravityMcp(text:string|null):SetupNativeTools['antigravity_mcp'] {
  if(text===null)return null;
  try{
    const root=parseJsonText(text,null);
    return !hasUniqueJsonMembers(text)||!isRecord(root)?null:!Object.hasOwn(root,'mcpServers')?[]:mcpRows(root.mcpServers,'antigravity');
  }catch{return null;}
}

/** Standard global scope only. An explicit config override is not an invitation to inspect another profile. */
export function readSetupNativeTools(env: NodeJS.ProcessEnv): SetupNativeTools {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home || !isAbsolute(home)) return unknownNativeTools();
  return {
    claude_plugins: env.CLAUDE_CONFIG_DIR !== undefined ? null : claudePlugins(readGlobalMetadata(home,['.claude','plugins','installed_plugins.json'])),
    codex_mcp: env.CODEX_HOME !== undefined ? null : codexMcp(readGlobalMetadata(home,['.codex','config.toml'])),
    antigravity_mcp: antigravityMcp(readGlobalMetadata(home,['.gemini','config','mcp_config.json'])),
    pi_mcp: env.PI_CODING_AGENT_DIR !== undefined ? null : piMcp(readGlobalMetadata(home,['.pi','agent','mcp.json'])),
  };
}
