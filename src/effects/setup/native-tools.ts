import { parseDocument } from 'yaml';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parseJsonText, parseTomlText } from '../../core/evidence/file-syntax';
import { isRecord } from '../../core/evidence/is-record';
import { hasUniqueJsonMembers } from '../../core/evidence/json-object-update';
import { unknownProjectToolDeclarations, type PiProjectMcpDeclaration, type ProjectToolDeclarations, type ProjectToolsV1 } from '../../core/setup/project-tools';
import { MAX_NATIVE_TOOLS, safeClaudePluginId, safeMcpServerId, safeNativeToolHostname, safeNativeToolVersion, unknownNativeTools, type SetupNativeTools } from '../../core/setup/native-tools';

import { safeNativeSubagentModel, isNativeSubagentEffort, unknownNativeSubagents, type NativeSubagentParameters, type NativeSubagent, type NativeSubagentDeclarations } from '../../core/setup/native-subagents';

const MAX_CONFIG_BYTES = 1024 * 1024;

/** Existing, standard, regular files only; never open plugin paths, commands, profiles or credential stores. */
function readToolMetadata(home: string, parts: readonly string[]): string | null {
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

function claudePlugins(text: string | null, settings: string | null): SetupNativeTools['claude_plugins'] {
  if (text === null) return null;
  try {
    const root = parseJsonText(text,null);
    if (!hasUniqueJsonMembers(text) || !isRecord(root) || root.version !== 2 || !isRecord(root.plugins)) return null;
    const keys = Object.keys(root.plugins);
    if (keys.length > MAX_NATIVE_TOOLS) return null;
    const enabled = new Map(claudePluginDeclarations(settings)?.map(row => [row.id, row.enabled]));
    const rows: NonNullable<SetupNativeTools['claude_plugins']>[number][] = [];
    for (const id of keys.sort()) {
      const entries = root.plugins[id];
      if (!Array.isArray(entries) || !entries.every(entry => isRecord(entry) && ['user','project','local','managed'].includes(String(entry.scope)))) return null;
      const user = entries.filter(entry => entry.scope === 'user');
      if (user.length === 0) continue;
      if (user.length !== 1 || !safeClaudePluginId(id)) return null;
      // Native versions can be hashes or other labels. Only expose verified SemVer shape.
      rows.push({id,version:safeNativeToolVersion(user[0].version) ? user[0].version : null, configured_enabled: enabled.get(id) ?? null});
    }
    return rows;
  } catch { return null; }
}

/** Claude allows environment substitution in declared MCP URLs. The reader must never resolve it. */
function claudeEndpointTemplate(value:string):boolean {
  if(!value.includes('${')||/[\u0000-\u001f\u007f]/u.test(value))return false;
  const stripped=value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^{}\r\n]*)?\}/gu,'');
  return stripped!==value&&!/[{}]/u.test(stripped);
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

function mcpRows(servers:unknown,mode:'codex'|'pi'|'antigravity'|'claude'='codex'):SetupNativeTools['codex_mcp'] {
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
    if(mode==='claude') {
      if(!piDescriptorShape(server))return null;
      if(server.type!==undefined&&(command?server.type!=='stdio':server.type!=='http'&&server.type!=='sse'))return null;
    }
    if(mode==='pi'){
      if(!piDescriptorShape(server))return null;
      // Pi 1.9 normalizes hyphens to underscores in MCP namespaces; ambiguous IDs are not a reliable inventory.
      const namespace=id.replace(/-/g,'_');
      if(namespaces.has(namespace))return null;
      namespaces.add(namespace);
      if(server.type!==undefined&&(command?server.type!=='stdio':server.type!=='http'&&server.type!=='streamable-http'))return null;
    }
    // Never guess the effective hostname of a declared environment template.
    const template=mode==='claude'&&url&&(endpoint as string).includes('${');
    if(template&&!claudeEndpointTemplate(endpoint as string))return null;
    const remote=url?(template?{hostname:null}:remoteHostname(endpoint as string)):{hostname:null};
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

/** A declared plugin choice is not installed/effective status or an account connection. */
function codexPluginDeclarations(text:string|null):SetupNativeTools['codex_plugin_declarations'] {
  if(text===null)return null;
  try{
    const root=parseTomlText(text,null);
    if(!isRecord(root))return null;
    if(!Object.hasOwn(root,'plugins'))return [];
    if(!isRecord(root.plugins)||Object.keys(root.plugins).length>MAX_NATIVE_TOOLS)return null;
    const rows:NonNullable<SetupNativeTools['codex_plugin_declarations']>[number][]=[];
    for(const id of Object.keys(root.plugins).sort()){
      const entry=root.plugins[id];
      if(!safeClaudePluginId(id)||!isRecord(entry)||typeof entry.enabled!=='boolean')return null;
      rows.push({id,enabled:entry.enabled});
    }
    return rows;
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
  const codexConfig=env.CODEX_HOME!==undefined?null:readToolMetadata(home,['.codex','config.toml']);
  return {
    codex_plugin_declarations:codexPluginDeclarations(codexConfig),
    antigravity_plugins:readAntigravityPlugins(home),
    claude_plugins: env.CLAUDE_CONFIG_DIR !== undefined ? null : claudePlugins(readToolMetadata(home,['.claude','plugins','installed_plugins.json']), readToolMetadata(home,['.claude','settings.json'])),
    // Claude's documented user scope is top-level mcpServers in ~/.claude.json.
    // Ignore other members; never inspect a custom profile or invoke a native loader.
    claude_mcp: env.CLAUDE_CONFIG_DIR !== undefined ? null : parseClaudeMcp(readToolMetadata(home,['.claude.json'])),
    codex_mcp: codexMcp(codexConfig),
    antigravity_mcp: antigravityMcp(readToolMetadata(home,['.gemini','config','mcp_config.json'])),
    pi_mcp: env.PI_CODING_AGENT_DIR !== undefined ? null : piMcp(readToolMetadata(home,['.pi','agent','mcp.json'])),
  };
}

interface DirectoryObservation {
  readonly path: string;
  readonly canonical: string;
  readonly dev: number;
  readonly ino: number;
}

/** Two path observations around canonical resolution; a detectable replacement is not evidence. */
function observeDirectory(path: string, expectedCanonical?: string): DirectoryObservation | null {
  try {
    const before = lstatSync(path);
    if (!before.isDirectory() || before.isSymbolicLink()) return null;
    const canonical = realpathSync(path);
    if (expectedCanonical !== undefined && canonical !== expectedCanonical) return null;
    const after = lstatSync(path);
    if (!after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) return null;
    return { path, canonical, dev: before.dev, ino: before.ino };
  } catch { return null; }
}
function directoryCurrent(observed: DirectoryObservation): boolean {
  const current = observeDirectory(observed.path, observed.canonical);
  return current !== null && current.dev === observed.dev && current.ino === observed.ino;
}
interface ProjectObservation<T> {
  readonly rows: T;
  readonly directories: readonly DirectoryObservation[];
}

/** The fixed provider source's actual parent chain, never a custom profile or resolved arbitrary path. */
function observeProjectParents(root: DirectoryObservation, parts: readonly string[]): readonly DirectoryObservation[] | null {
  const parents = [root];
  for (const part of parts) {
    const parent = parents.at(-1)!;
    if (!parents.every(directoryCurrent)) return null;
    const observed = observeDirectory(join(parent.path, part), join(parent.canonical, part));
    if (observed === null) return null;
    parents.push(observed);
  }
  return parents.every(directoryCurrent) ? parents : null;
}
function currentRows<T>(observed: ProjectObservation<T> | null): T | null {
  return observed !== null && observed.directories.every(directoryCurrent) ? observed.rows : null;
}

/** Project skill declarations: folder identity only; never open SKILL.md contents or follow links. */
function projectSkillFolders(root: DirectoryObservation, parts: readonly string[]): ProjectObservation<readonly string[]> | null {
  try {
    const parents = observeProjectParents(root, parts);
    if (parents === null) return null;
    const directory = parents.at(-1)!;
    const entries = opendirSync(directory.path);
    try {
      const rows: string[] = [];
      const candidates: DirectoryObservation[] = [];
      let scanned = 0;
      for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
        if (++scanned > MAX_NATIVE_TOOLS || entry.isSymbolicLink() || !parents.every(directoryCurrent)) return null;
        if (!entry.isDirectory()) continue;
        const folder = observeDirectory(join(directory.path, entry.name), join(directory.canonical, entry.name));
        if (folder === null) return null;
        candidates.push(folder);
        let file;
        try { file = lstatSync(join(folder.path, 'SKILL.md')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; return null; }
        if (!file.isFile() || file.isSymbolicLink() || !safeMcpServerId(entry.name)) return null;
        rows.push(entry.name);
      }
      const directories = [...parents, ...candidates];
      return directories.every(directoryCurrent) ? { rows: rows.sort(), directories } : null;
    } finally { entries.closeSync(); }
  } catch { return null; }
}

/** Documented plugin manifests only; no component files, activation or connection probes. */
function readAntigravityPlugins(home:string):SetupNativeTools['antigravity_plugins'] {
  try{
    const root=observeDirectory(home);
    if(!root)return null;
    const parents=observeProjectParents(root,['.gemini','config','plugins']);
    if(!parents)return null;
    const directory=parents.at(-1)!;
    const entries=opendirSync(directory.path),rows:NonNullable<SetupNativeTools['antigravity_plugins']>[number][]=[];
    const observed=[...parents];
    try{
      let scanned=0;
      for(let entry=entries.readSync();entry!==null;entry=entries.readSync()){
        if(++scanned>MAX_NATIVE_TOOLS||!observed.every(directoryCurrent)||entry.isSymbolicLink())return null;
        if(!entry.isDirectory())continue;
        if(!safeMcpServerId(entry.name))return null;
        const folder=observeDirectory(join(directory.path,entry.name),join(directory.canonical,entry.name));
        if(!folder)return null;
        observed.push(folder);
        let parts=['plugin.json'];
        try{
          lstatSync(join(folder.path,'.antigravity-plugin'));
          const nested=observeProjectParents(folder,['.antigravity-plugin']);
          if(!nested)return null;
          observed.push(...nested);
          try{lstatSync(join(folder.path,'.antigravity-plugin','plugin.json'));parts=['.antigravity-plugin','plugin.json'];}
          catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return null;}
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return null;}
        const text=readToolMetadata(folder.path,parts);
        if(text===null||!hasUniqueJsonMembers(text))return null;
        const manifest=parseJsonText(text,null);
        if(!isRecord(manifest)||manifest.name!==entry.name)return null;
        rows.push({id:entry.name,version:safeNativeToolVersion(manifest.version)?manifest.version:null});
      }
      return observed.every(directoryCurrent)?rows.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0):null;
    }finally{entries.closeSync();}
  }catch{return null;}
}

function parseClaudeMcp(text: string | null): SetupNativeTools['claude_mcp'] {
  if (text === null) return null;
  try {
    const raw = parseJsonText(text, null);
    return hasUniqueJsonMembers(text) && isRecord(raw) ? (Object.hasOwn(raw, 'mcpServers') ? mcpRows(raw.mcpServers, 'claude') : []) : null;
  } catch { return null; }
}
/** Explicit plugin settings declarations do not prove native activation or project-effective enablement. */
function claudePluginDeclarations(text: string | null): ProjectToolsV1['claude_plugin_declarations'] {
  if (text === null) return null;
  try {
    const raw = parseJsonText(text, null);
    if (!hasUniqueJsonMembers(text) || !isRecord(raw)) return null;
    if (!Object.hasOwn(raw,'enabledPlugins')) return [];
    if (!isRecord(raw.enabledPlugins) || Object.keys(raw.enabledPlugins).length > MAX_NATIVE_TOOLS) return null;
    const rows: NonNullable<ProjectToolsV1['claude_plugin_declarations']>[number][] = [];
    for (const id of Object.keys(raw.enabledPlugins).sort()) {
      const enabled = raw.enabledPlugins[id];
      if (!safeClaudePluginId(id) || typeof enabled !== 'boolean') return null;
      rows.push({id,enabled});
    }
    return rows;
  } catch { return null; }
}
/** Pi 1.9 project-only overrides are declarations, not independent endpoints; do not resolve their user-level bases. */
function piProjectMcp(text: string | null): ProjectToolsV1['pi_mcp'] {
  if (text === null) return null;
  try {
    const raw = parseJsonText(text, null);
    if (!hasUniqueJsonMembers(text) || !isRecord(raw)) return null;
    if (!Object.hasOwn(raw,'mcpServers')) return [];
    if (!isRecord(raw.mcpServers) || Object.keys(raw.mcpServers).length > MAX_NATIVE_TOOLS) return null;
    const definitions: Record<string, unknown> = Object.create(null);
    const overrides: PiProjectMcpDeclaration[] = [];
    const namespaces = new Set<string>();
    const exposure = (value: unknown) => typeof value === 'string' && ['codemode','deferred','direct','hidden','codemode-deferred'].includes(value);
    for (const [id, entry] of Object.entries(raw.mcpServers)) {
      if (!safeMcpServerId(id) || !isRecord(entry) || namespaces.has(id.replace(/-/g,'_')) || Object.hasOwn(entry,'auth')) return null;
      namespaces.add(id.replace(/-/g,'_'));
      if (['command','url','type'].some(key => Object.hasOwn(entry,key))) { definitions[id] = entry; continue; }
      if (Object.keys(entry).some(key => !['enabled','exposure','toolExposure'].includes(key))
        || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')
        || (entry.exposure !== undefined && !exposure(entry.exposure))
        || (entry.toolExposure !== undefined && (!isRecord(entry.toolExposure) || !Object.values(entry.toolExposure).every(exposure)))) return null;
      overrides.push({id,kind:'override',hostname:null});
    }
    const declared = mcpRows(definitions,'pi');
    if (declared === null) return null;
    return [...declared.map(row => ({...row,kind:'definition' as const})), ...overrides].sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  } catch { return null; }
}
function projectMetadata<T>(root: DirectoryObservation, parts: readonly string[], parse: (text: string | null) => T): ProjectObservation<T> | null {
  const directories = observeProjectParents(root, parts.slice(0,-1));
  if (directories === null) return null;
  const text = readToolMetadata(root.path, parts);
  if (!directories.every(directoryCurrent)) return null;
  return { rows: parse(text), directories };
}

/** Read exactly registered checkout's standard declarations; not race-proof native validation, trust, or enablement. */
export function readProjectToolDeclarations(root: string): ProjectToolDeclarations {
  const unknown = unknownProjectToolDeclarations();
  if (!isAbsolute(root)) return unknown;
  const observedRoot = observeDirectory(root);
  if (observedRoot === null) return unknown;
  const claudeSkills = projectSkillFolders(observedRoot, ['.claude','skills']);
  const claudeMcp = projectMetadata(observedRoot, ['.mcp.json'], parseClaudeMcp);
  const claudePlugins = projectMetadata(observedRoot, ['.claude','settings.json'], claudePluginDeclarations);
  const agentSkills = projectSkillFolders(observedRoot, ['.agents','skills']);
  const codexMetadata=projectMetadata(observedRoot,['.codex','config.toml'],text=>({mcp:codexMcp(text),plugins:codexPluginDeclarations(text)}));
  const codex=currentRows(codexMetadata);
  const piSkills = projectSkillFolders(observedRoot, ['.pi','skills']);
  const piConfiguredMcp = projectMetadata(observedRoot, ['.pi','mcp.json'], piProjectMcp);
  const agyConfiguredMcp = projectMetadata(observedRoot, ['.agents','mcp_config.json'], antigravityMcp);
  const declarations = {
    claude_skill_folders: currentRows(claudeSkills), claude_plugin_declarations: currentRows(claudePlugins), claude_mcp: currentRows(claudeMcp),
    agent_skill_folders: currentRows(agentSkills), codex_mcp: codex?.mcp??null,codex_plugin_declarations:codex?.plugins??null,
    pi_skill_folders: currentRows(piSkills), pi_mcp: currentRows(piConfiguredMcp), antigravity_mcp: currentRows(agyConfiguredMcp),
  };
  return directoryCurrent(observedRoot) ? declarations : unknown;
}

/** Only inspect the documented standard folder, never a config_file reference or native loader. */
function nativeAgentFiles(root:DirectoryObservation,provider:'.claude'|'.codex'):readonly Record<string,unknown>[]|null {
  try {
    const parts=[provider,'agents'];
    const parents=observeProjectParents(root,parts);
    if(!parents){
      // A missing standard directory is an empty declaration set, not a failed read.
      let path=root.path;
      for(const part of parts){
        path=join(path,part);
        try { const stat=lstatSync(path); if(stat.isSymbolicLink()||!stat.isDirectory())return null; }
        catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'&&directoryCurrent(root)?[]:null;}
      }
      return null;
    }
    const directory=parents.at(-1)!;
    const entries=opendirSync(directory.path);
    const result:Record<string,unknown>[]=[];
    let scanned=0;
    try {
      for(let entry=entries.readSync();entry!==null;entry=entries.readSync()){
        if(++scanned>MAX_NATIVE_TOOLS||!parents.every(directoryCurrent))return null;
        if(!entry.name.endsWith(provider==='.claude'?'.md':'.toml'))continue;
        if(entry.isSymbolicLink()||!entry.isFile())return null;
        const text=readToolMetadata(root.path,[...parts,entry.name]);
        if(text===null)return null;
        let data:unknown;
        if(provider==='.claude'){
          const frontmatter=/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
          if(!frontmatter)return null;
          const doc=parseDocument(frontmatter[1]!,{uniqueKeys:true});
          if(doc.errors.length||doc.warnings.length)return null;
          data=doc.toJS({maxAliasCount:0});
        }else data=parseTomlText(text,null);
        if(!isRecord(data)||!safeMcpServerId(data.name)||typeof data.description!=='string'
          ||(provider==='.codex'&&typeof data.developer_instructions!=='string'))return null;
        result.push(data);
      }
      return parents.every(directoryCurrent)?result:null;
    }finally {entries.closeSync();}
  }catch{return null;}
}

function claudeAgentDeclarations(root:DirectoryObservation,project:boolean):{ rows:NativeSubagentDeclarations['claude']; parameters:NativeSubagentParameters['claude'] } {
  const files=nativeAgentFiles(root,'.claude');
  const deny=new Set<string>();
  const sources:('settings.json'|'settings.local.json')[]= [];
  let parsed=false, uncertain=false;
  let agent_teams_enabled:boolean|null=null, agent_teams_source:typeof sources[number]|null=null;
  const names=project?['settings.json','settings.local.json'] as const:['settings.json'] as const;
  for(const name of names){
    const text=currentRows(projectMetadata(root,['.claude',name],value=>value));
    if(text===null){
      // An absent optional file is not an invalid native policy.
      try{lstatSync(join(root.path,'.claude',name));uncertain=true;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')uncertain=true;}
      continue;
    }
    try{
      const data=parseJsonText(text,null);
      if(!hasUniqueJsonMembers(text)||!isRecord(data)){uncertain=true;continue;}
      // Explicit settings-file value only, not shell/launch overrides or managed policy.
      const flag=isRecord(data.env)?data.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS:undefined;
      if(flag==='1'||flag==='0'){agent_teams_enabled=flag==='1';agent_teams_source=name;}
      const permissions=data.permissions;
      if(permissions!==undefined&&!isRecord(permissions)){uncertain=true;continue;}
      const denied=permissions?.deny;
      if(denied!==undefined&&(!Array.isArray(denied)||!denied.every(rule=>typeof rule==='string'))){uncertain=true;continue;}
      parsed=true;
      for(const rule of denied??[])deny.add(rule);
      if(denied?.includes('Agent'))sources.push(name);
    }catch{uncertain=true;}
  }
  const parameters=parsed||agent_teams_source?{agent_tool_denied:sources.length?true:uncertain?null:false,deny_sources:sources,agent_teams_enabled,agent_teams_source}:null;
  const rows=files?.map((data):NativeSubagent=>({
    id:data.name as string,source:'agent_file',model:safeNativeSubagentModel(data.model)&&data.model!=='inherit'?data.model:null,
    configured_state:deny.has('Agent')||deny.has(`Agent(${data.name})`)?'disabled':'unknown',
    description_configured:typeof data.description==='string'&&data.description.trim().length>0,
  }));
  return {rows:rows?uniqueAgentRows(rows):null,parameters};
}
function uniqueAgentRows(rows:NativeSubagent[]):readonly NativeSubagent[]|null {
  return rows.length<=MAX_NATIVE_TOOLS&&new Set(rows.map(row=>row.id)).size===rows.length
    ?rows.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0):null;
}
type CodexAgentConfig = { readonly state:'absent'|'unknown' } | { readonly state:'observed'; readonly agents:Record<string,unknown> };

/** A missing optional source is empty; a failed observation is not. Never follow an unsafe parent. */
function codexAgentConfig(root:DirectoryObservation):CodexAgentConfig {
  const directoryPath=join(root.path,'.codex');
  if(!directoryCurrent(root))return {state:'unknown'};
  try{lstatSync(directoryPath);}
  catch(error){return {state:(error as NodeJS.ErrnoException).code==='ENOENT'&&directoryCurrent(root)?'absent':'unknown'};}
  const parents=observeProjectParents(root,['.codex']);
  if(!parents)return {state:'unknown'};
  try{lstatSync(join(directoryPath,'config.toml'));}
  catch(error){return {state:(error as NodeJS.ErrnoException).code==='ENOENT'&&parents.every(directoryCurrent)?'absent':'unknown'};}
  const text=readToolMetadata(root.path,['.codex','config.toml']);
  if(text===null||!parents.every(directoryCurrent))return {state:'unknown'};
  try{
    const data=parseTomlText(text,null);
    if(data.agents===undefined)return {state:'observed',agents:{}};
    if(isRecord(data.agents))return {state:'observed',agents:data.agents};
  }catch{/* Invalid configuration cannot prove a complete declaration inventory. */}
  return {state:'unknown'};
}
function codexAgentDeclarations(root:DirectoryObservation):{rows:NativeSubagentDeclarations['codex'];parameters:NativeSubagentParameters['codex']} {
  const config=codexAgentConfig(root);
  if(config.state==='unknown')return {rows:null,parameters:null};
  const files=nativeAgentFiles(root,'.codex');
  const agents=config.state==='observed'?config.agents:null;
  const count=(v:unknown):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0?v:null;
  const parameters=agents?{
    enabled:typeof agents.enabled==='boolean'?agents.enabled:null,
    max_concurrent_threads_per_session:count(agents.max_concurrent_threads_per_session),
    max_threads:count(agents.max_threads),
    default_subagent_model:safeNativeSubagentModel(agents.default_subagent_model)?agents.default_subagent_model:null,
    default_subagent_reasoning_effort:isNativeSubagentEffort(agents.default_subagent_reasoning_effort)?agents.default_subagent_reasoning_effort:null,
  }:null;
  if(files===null)return {rows:null,parameters};
  const configured_state=parameters?.enabled===true?'enabled':parameters?.enabled===false?'disabled':'unknown';
  const rows=files.map((data):NativeSubagent=>({
    id:data.name as string,source:'agent_file',model:safeNativeSubagentModel(data.model)?data.model:null,configured_state,
    description_configured:typeof data.description==='string'&&data.description.trim().length>0,
  }));
  // Previous native config role table uses named declarations and a config_file.
  // Do not open that path (it can refer outside the inspected scope).
  if(agents)for(const [id,data] of Object.entries(agents)){
    if(!isRecord(data)||typeof data.config_file!=='string')continue;
    if(!safeMcpServerId(id))return {rows:null,parameters};
    rows.push({id,source:'config_declaration',model:null,configured_state,description_configured:typeof data.description==='string'&&data.description.trim().length>0});
  }
  return {rows:uniqueAgentRows(rows),parameters};
}

/** Metadata only, no commands, state cache, or configuration writes. Explicit alternate home is not scanned. */
export function readNativeSubagentDeclarations(env:NodeJS.ProcessEnv,projectRoot?:string):NativeSubagentDeclarations {
  const rootPath=projectRoot??env.HOME??env.USERPROFILE;
  if(!rootPath||!isAbsolute(rootPath))return unknownNativeSubagents();
  const root=observeDirectory(rootPath);
  if(!root)return unknownNativeSubagents();
  const claude=projectRoot===undefined&&env.CLAUDE_CONFIG_DIR!==undefined?null:claudeAgentDeclarations(root,projectRoot!==undefined);
  const codex=projectRoot===undefined&&env.CODEX_HOME!==undefined?null:codexAgentDeclarations(root);
  return directoryCurrent(root)?{claude:claude?.rows??null,codex:codex?.rows??null,parameters:{claude:claude?.parameters??null,codex:codex?.parameters??null}}:unknownNativeSubagents();
}
