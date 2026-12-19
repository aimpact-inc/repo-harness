import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';

import {
  checkEnvironmentDocContent,
  ENVIRONMENT_DOC_CONTENT_MAX_BYTES,
  environmentRepairPlan,
  ENVIRONMENT_CHAT_MCP_SERVER,
  mergeEnvironmentDocKeys,
  placeEnvironmentDoc,
  publicEnvironmentChatText,
  type EnvironmentChatToolCategory,
  type EnvironmentChatToolV1,
  type EnvironmentDocZone,
} from '../../core/operator/environment-chat';
import type { SetupSnapshotV2 } from '../../core/setup/types';
import { publishFileByRename } from '../atomic-append';
import type { ClaudeMcpServer } from './restricted-claude-session';

/**
 * The served rh tools of one environment chat session (G40). They are the only
 * tools the runtime has: the setup check, the setup repair actions, and the
 * read, write and key update of whitelisted config files. Credentials, login, permissions
 * and deletion are a hard boundary: a call that needs one gets the command for
 * the user, never an action. Each call lands in the ledger of the turn that
 * runs, so the view shows what the agent did without raw arguments.
 */

export type EnvironmentSetupRead =
  | { readonly ok: true; readonly snapshot: SetupSnapshotV2 }
  | { readonly ok: false };

export interface EnvironmentChatToolPorts {
  /** A fresh setup check: the setup collector's child, never the cache. */
  readonly check: (signal: AbortSignal) => Promise<EnvironmentSetupRead>;
  /** Runs `rh <argv>` with no shell; true when it exited 0. */
  readonly run_rh: (argv: readonly string[], signal: AbortSignal) => Promise<boolean>;
  /** The roots of the registered repositories; a write under one is refused. */
  readonly code_roots: () => readonly string[];
}

/** The turn that a call belongs to; null between turns, when every acting tool refuses. */
export interface EnvironmentChatTurnLedger {
  /** The one repair action that the user sent with this turn; null for a typed turn. */
  readonly action_id: string | null;
  readonly record: (entry: EnvironmentChatToolV1) => void;
}

export interface EnvironmentChatToolContext {
  readonly home: string;
  /** The private directory that keeps a copy of each file before the agent overwrites it. */
  readonly backup_dir: string;
  readonly ports: EnvironmentChatToolPorts;
  readonly turn: () => EnvironmentChatTurnLedger | null;
}

interface HostTool extends Tool {
  readonly handler: (input: Readonly<Record<string, unknown>>, context: { readonly signal: AbortSignal }) =>
    string | CallToolResult | Promise<string | CallToolResult>;
}

const OBJECT = (properties: Record<string, object>, required: string[]): Tool['inputSchema'] =>
  Object.freeze({ type: 'object', properties, required, additionalProperties: false });

function reply(value: unknown): string {
  return JSON.stringify(value);
}

/** The git work tree test reads no process: a `.git` entry in the directory or any parent. */
export function insideGitWorkTree(directory: string): boolean {
  for (let current = resolve(directory); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true;
    if (dirname(current) === current) return false;
  }
}

/** The real path of a requested file: the file itself when it exists, else its nearest existing parent plus the rest. */
function resolvedPath(absolute: string): string {
  const rest: string[] = [];
  let current = absolute;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    rest.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync(current), ...rest);
}

/** A native path in the `/` form that the whitelist rule reads: Windows `\\` separators become `/`. */
export function slashPath(path: string, separator: string = sep): string {
  return separator === '\\' ? path.replaceAll('\\', '/') : path;
}

function absoluteOf(home: string, requested: string): string {
  return requested.startsWith('~/') ? join(home, requested.slice(2)) : requested;
}

/** The place of a requested path; a refusal names its code. */
export function placeRequestedDoc(context: Pick<EnvironmentChatToolContext, 'home' | 'ports'>, requested: unknown) {
  if (typeof requested !== 'string') return { ok: false as const, code: 'path_invalid' as const };
  const absolute = absoluteOf(context.home, requested);
  if (!isAbsolute(absolute)) return { ok: false as const, code: 'path_invalid' as const };
  const resolved = resolvedPath(resolve(absolute));
  // The git test starts at the nearest existing directory of the target.
  let directory = dirname(resolved);
  while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
  return placeEnvironmentDoc({
    home: slashPath(realpathSync(context.home)),
    requested: requested.startsWith('~/') ? requested : slashPath(resolve(requested)),
    resolved: slashPath(resolved),
    code_roots: context.ports.code_roots().map(root => slashPath(root)),
    in_git_work_tree: insideGitWorkTree(directory),
  });
}

function readExisting(path: string): string | null {
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new Error('not_a_file');
  return readFileSync(path, 'utf8');
}

export function environmentChatTools(context: EnvironmentChatToolContext): readonly HostTool[] {
  const note = (category: EnvironmentChatToolCategory, name: string, state: EnvironmentChatToolV1['state'], file: string | null = null, refusal: string | null = null) => {
    context.turn()?.record(Object.freeze({ name, category, state, file, refusal }));
  };

  const setupCheck: HostTool = {
    name: 'setup_check',
    description: 'Runs `rh setup check` and returns the checks that are not ok: id, status, title, detail and the suggested command.',
    inputSchema: OBJECT({}, []),
    annotations: { readOnlyHint: true },
    handler: async (_input, { signal }) => {
      const read = await context.ports.check(signal);
      if (!read.ok) { note('check', 'setup_check', 'failed'); return { content: [{ type: 'text', text: reply({ error: 'setup_check_unavailable' }) }], isError: true }; }
      note('check', 'setup_check', 'ok');
      return reply({
        status: read.snapshot.status,
        checks: read.snapshot.checks.map(check => ({
          id: check.id, status: check.status, title: check.title,
          detail: publicEnvironmentChatText(check.detail, context.home), command: check.command,
        })),
      });
    },
  };

  const runRepair: HostTool = {
    name: 'run_repair_action',
    description: 'Runs the suggested command of the setup check that the user asked you to fix in this turn. Commands that touch credentials, login, permissions, deletion or a repository come back as text for the user to run.',
    inputSchema: OBJECT({ action_id: { type: 'string' } }, ['action_id']),
    handler: async (input, { signal }) => {
      const refuse = (code: string, extra: Readonly<Record<string, unknown>> = {}) => {
        note('repair', 'run_repair_action', 'refused', null, code);
        return { content: [{ type: 'text' as const, text: reply({ refused: code, ...extra }) }], isError: true };
      };
      const turn = context.turn();
      // The user's Send of a repair prefill authorizes that one action, in that turn only.
      if (turn === null || turn.action_id === null || input.action_id !== turn.action_id) return refuse('action_not_authorized');
      const read = await context.ports.check(signal);
      if (!read.ok) return refuse('setup_check_unavailable');
      const check = read.snapshot.checks.find(candidate => candidate.id === turn.action_id);
      if (check === undefined) { note('repair', 'run_repair_action', 'ok'); return reply({ result: 'already_passing' }); }
      const plan = environmentRepairPlan(check.command);
      if (plan.kind === 'command_only') return refuse(plan.reason, { command_for_user: check.command });
      const ok = await context.ports.run_rh(plan.argv, signal);
      note('repair', 'run_repair_action', ok ? 'ok' : 'failed');
      return ok ? reply({ result: 'ran' }) : { content: [{ type: 'text', text: reply({ result: 'command_failed' }) }], isError: true };
    },
  };

  const readConfig: HostTool = {
    name: 'read_config_file',
    description: 'Reads one whitelisted config file under the home directory (`~/...`): rh state and each runtime\'s hooks and skills. Secrets come back masked.',
    inputSchema: OBJECT({ path: { type: 'string' } }, ['path']),
    annotations: { readOnlyHint: true },
    handler: (input) => {
      const place = placeRequestedDoc(context, input.path);
      if (!place.ok) { note('read', 'read_config_file', 'refused', null, place.code); return { content: [{ type: 'text', text: reply({ refused: place.code }) }], isError: true }; }
      let text: string | null;
      try { text = readExisting(join(context.home, place.relative)); } catch { note('read', 'read_config_file', 'refused', place.display, 'not_a_file'); return { content: [{ type: 'text', text: reply({ refused: 'not_a_file' }) }], isError: true }; }
      note('read', 'read_config_file', 'ok', place.display);
      return reply({ path: place.display, exists: text !== null, content: text === null ? null : publicEnvironmentChatText(text, context.home) });
    },
  };

  /**
   * One write of a whitelisted file: the place rule, the content rule, a backup
   * of the old file, then an atomic rename. `contentOf` makes the new content
   * from the old file, or names the refusal.
   */
  const writeDoc = (
    name: string,
    path: unknown,
    contentOf: (zone: EnvironmentDocZone, before: string | null) => { readonly ok: true; readonly content: string } | { readonly ok: false; readonly code: string },
  ) => {
    const refuse = (code: string, file: string | null = null) => {
      note('write', name, 'refused', file, code);
      return { content: [{ type: 'text' as const, text: reply({ refused: code }) }], isError: true };
    };
    if (context.turn() === null) return refuse('no_active_turn');
    const place = placeRequestedDoc(context, path);
    if (!place.ok) return refuse(place.code);
    const target = join(realpathSync(context.home), place.relative);
    let before: string | null;
    try { before = readExisting(target); } catch { return refuse('not_a_file', place.display); }
    const next = contentOf(place.zone, before);
    if (!next.ok) return refuse(next.code, place.display);
    if (before !== null) {
      // The old file stays restorable: a copy goes to the session's private backup directory first.
      mkdirSync(context.backup_dir, { recursive: true, mode: 0o700 });
      publishFileByRename(join(context.backup_dir, `${randomUUID()}.bak`), Buffer.from(before), join(context.backup_dir, `.${randomUUID()}.tmp`));
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    publishFileByRename(target, Buffer.from(next.content), join(dirname(target), `.rh-environment-${randomUUID()}.tmp`));
    note('write', name, 'ok', place.display);
    return reply({ path: place.display, written: true });
  };

  const writeConfig: HostTool = {
    name: 'write_config_file',
    description: 'Writes the whole content of one whitelisted config file under the home directory (`~/...`). It never deletes a file, never writes in a code repository and never writes a secret or a read mask such as `[private path]`. For `~/.claude/settings.json` use update_config_keys.',
    inputSchema: OBJECT({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    handler: (input) => writeDoc('write_config_file', input.path, (zone, before) => {
      if (typeof input.content !== 'string') return { ok: false, code: 'content_invalid' };
      if (Buffer.byteLength(input.content) > ENVIRONMENT_DOC_CONTENT_MAX_BYTES) return { ok: false, code: 'content_too_large' };
      const refusal = checkEnvironmentDocContent(zone, before, input.content);
      return refusal === null ? { ok: true, content: input.content } : { ok: false, code: refusal };
    }),
  };

  const updateConfigKeys: HostTool = {
    name: 'update_config_keys',
    description: 'Replaces only the named top-level keys of one whitelisted JSON config file under the home directory (`~/...`) and keeps every other key as it is on disk. In `~/.claude/settings.json` only `hooks` may change. Send the whole new value of each key, without read masks such as `[private path]`.',
    inputSchema: OBJECT({ path: { type: 'string' }, values: { type: 'object' } }, ['path', 'values']),
    handler: (input) => writeDoc('update_config_keys', input.path, (zone, before) => mergeEnvironmentDocKeys(zone, before, input.values)),
  };

  return Object.freeze([setupCheck, runRepair, readConfig, writeConfig, updateConfigKeys]);
}

/** This endpoint exists only while the chat session owns the five tools. */
export async function serveEnvironmentChatTools(
  context: EnvironmentChatToolContext,
  instructions: string,
): Promise<{ readonly server: ClaudeMcpServer; readonly close: () => Promise<void> }> {
  const name = ENVIRONMENT_CHAT_MCP_SERVER;
  const tools = environmentChatTools(context);
  const mcp = new Server({ name, version: '1' }, { capabilities: { tools: {} }, instructions });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const closing = new AbortController();
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ handler: _handler, ...definition }) => definition),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const tool = tools.find(candidate => candidate.name === params.name);
    if (tool === undefined) return { content: [{ type: 'text', text: 'Unknown environment chat tool' }], isError: true };
    const answer = await tool.handler(params.arguments ?? {}, { signal: AbortSignal.any([signal, closing.signal]) });
    return typeof answer === 'string' ? { content: [{ type: 'text', text: answer }] } : answer;
  });
  await mcp.connect(transport);
  try {
    const http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: 1024 * 1024,
      async fetch(request, listener) {
        if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
        const origin = request.headers.get('origin');
        if (request.headers.get('host') !== listener.url.host || (origin !== null && origin !== listener.url.origin)) {
          return new Response(null, { status: 403 });
        }
        const received = Buffer.from(request.headers.get('authorization') ?? '');
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) return new Response(null, { status: 401 });
        return transport.handleRequest(request);
      },
    });
    return {
      server: { name, type: 'http', url: new URL('/mcp', http.url).href, headers: { Authorization: authorization } },
      async close() {
        closing.abort();
        try {
          await mcp.close();
        } finally {
          await http.stop(true);
        }
      },
    };
  } catch (error) {
    await mcp.close();
    throw error;
  }
}
