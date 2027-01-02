import { closeSync, constants, fstatSync, fchmodSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../../core/evidence/is-record';
import { parseJsonText, parseTomlText } from '../../core/evidence/file-syntax';
import { hasUniqueJsonMembers, renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { safeMcpServerId } from '../../core/setup/native-tools';
import { retryWindowsSharingRace, syncDirectoryDurably } from '../atomic-append';
import { writeAllSync } from '../write-all-sync';

export type McpProvider = 'claude' | 'codex';
export class McpRemovalRefusal extends Error {}
const refuse = (): never => { throw new McpRemovalRefusal('The selected standard MCP declaration could not be safely removed. Nothing was changed.'); };
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Refuse unsupported TOML spellings instead of serializing the whole native config. */
export function removeCodexMcpMember(raw: string, id: string): string {
  if (!safeMcpServerId(id)) return refuse();
  const expected = parseTomlText(raw, null);
  if (!isRecord(expected.mcp_servers) || !Object.hasOwn(expected.mcp_servers, id)) return refuse();
  delete expected.mcp_servers[id];
  // Match only this named table and its subtables. Keep standalone comments and whitespace,
  // including comments preceding the next unrelated header. An exact parsed comparison below
  // rejects ambiguous headers inside multiline strings or unsupported dotted/inline spellings.
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const target = new RegExp(`^\\s*\\[mcp_servers\\.(?:${escaped}|"${escaped}"|'${escaped}')(?:\\.[^\\]]+)?\\]\\s*(?:#.*)?$`, 'u');
  let selected = false;
  let found = false;
  const next = raw.split(/(?<=\n)/u).map(line => {
    const value = line.replace(/\r?\n$/u, '');
    if (/^[ \t]*\[/u.test(value)) {
      selected = target.test(value);
      found ||= selected;
      return selected ? '' : line;
    }
    return selected && !/^[ \t]*(?:#|$)/u.test(value) ? '' : line;
  }).join('');
  if (!found) return refuse();
  const parsed = parseTomlText(next, null);
  // An implicit table disappears with its last child; an explicit empty table may remain.
  if (isRecord(expected.mcp_servers) && Object.keys(expected.mcp_servers).length === 0 && !Object.hasOwn(parsed, 'mcp_servers')) delete expected.mcp_servers;
  if (!isDeepStrictEqual(parsed, expected)) return refuse();
  return next;
}

export function removeClaudeMcpMember(raw: string, id: string): string {
  if (!safeMcpServerId(id)) return refuse();
  const expected = parseJsonText(raw, null);
  if (!hasUniqueJsonMembers(raw) || !isRecord(expected) || !isRecord(expected.mcpServers) || !Object.hasOwn(expected.mcpServers,id)) return refuse();
  delete expected.mcpServers[id];
  const next = renderJsonObjectUpdate(raw, expected);
  if (!isDeepStrictEqual(parseJsonText(next,null), expected)) return refuse();
  return next;
}

function source(root: string, parts: readonly string[]) {
  if (!isAbsolute(root)) return refuse();
  let path = root;
  const parent = (p: string) => { const st = lstatSync(p); if (st.isSymbolicLink() || !st.isDirectory()) return refuse(); return {path:p, dev:st.dev, ino:st.ino, canonical:realpathSync(p)}; };
  const parents = [parent(root)];
  for (const part of parts.slice(0,-1)) {
    path = join(path,part); parents.push(parent(path));
  }
  const unchangedParents = () => parents.every(p => isDeepStrictEqual(parent(p.path),p));
  path = join(path,parts.at(-1)!);
  const read = () => {
    if (!unchangedParents()) return refuse();
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_CONFIG_BYTES || (process.getuid && before.uid !== process.getuid())) return refuse();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino || st.size > MAX_CONFIG_BYTES) return refuse();
      const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1); let end = 0;
      while (end < bytes.length) { const count = readSync(fd,bytes,end,bytes.length-end,null); if (!count) break; end += count; }
      if (end > MAX_CONFIG_BYTES || !unchangedParents()) return refuse();
      return { text: new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,end)), dev: st.dev, ino: st.ino, mode: st.mode & 0o777, mtime: st.mtimeMs, ctime: st.ctimeMs };
    } finally { closeSync(fd); }
  };
  return { path, read };
}

/** Explicit user-selected declaration only. No binary, project-enable state or unrelated profile is touched. */
export function removeNativeMcp(provider: McpProvider, id: string, env: NodeJS.ProcessEnv, projectRoot?: string): void {
  if (!safeMcpServerId(id) || (provider !== 'claude' && provider !== 'codex')) return refuse();
  if (projectRoot === undefined && (provider === 'claude' ? env.CLAUDE_CONFIG_DIR !== undefined : env.CODEX_HOME !== undefined)) return refuse();
  const root = projectRoot ?? env.HOME ?? env.USERPROFILE;
  if (!root) return refuse();
  const parts = provider === 'codex' ? ['.codex','config.toml'] : projectRoot === undefined ? ['.claude.json'] : ['.mcp.json'];
  let target: ReturnType<typeof source>, current: ReturnType<ReturnType<typeof source>['read']>, next: string;
  try {
    target = source(root,parts); current = target.read();
    next = provider === 'claude' ? removeClaudeMcpMember(current.text,id) : removeCodexMcpMember(current.text,id);
  } catch { return refuse(); }
  const temporary = join(dirname(target.path),`.rh-mcp-${randomUUID()}.tmp`);
  let replaced = false, created = false;
  try {
    // The temporary contains the same sensitive config. Never expose its bytes, and honor existing mode.
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    created = true;
    try { writeAllSync(fd,next); if(process.platform !== 'win32') fchmodSync(fd,current.mode); fsyncSync(fd); } finally { closeSync(fd); }
    retryWindowsSharingRace(() => {
      if (!isDeepStrictEqual(target.read(),current)) return refuse();
      renameSync(temporary,target.path); replaced = true;
    });
    syncDirectoryDurably(dirname(target.path));
    if (target.read().text !== next) throw new Error('MCP removal readback did not match.');
  } catch {
    // Once rename succeeds a later failure is unknown, not a no-write refusal or success.
    if (replaced) throw new Error('MCP removal may have applied; read the native configuration before retrying.');
    return refuse();
  } finally { if (created && !replaced) try { unlinkSync(temporary); } catch { /* no secret output */ } }
}
