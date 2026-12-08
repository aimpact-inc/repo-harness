import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  VERSION, getPackageDir,
  type ContextEvent, type ContextEventResult, type ExtensionAPI, type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { probePiCapability, type PiCapability } from './compat';
import { PiHookBridge, type PiHookRequest } from './hook-bridge';
import type { BridgeHookOutput } from '../cli/hook/hook-protocol';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../effects/git/runner';

const REPO_PROBE_FAILED = 'PI_HOST_REPO_PROBE_FAILED' as const;

/** Keep the newest 12 messages verbatim to preserve active reasoning and recent tool pairs. */
export const PI_PRUNE_PROTECTED_TAIL_MESSAGES = 12;
/** Trigger a single pruning batch only once prunable stale toolResult payloads reach 64 KiB. */
export const PI_PRUNE_BATCH_THRESHOLD_BYTES = 64 * 1024;
/** Ignore individual stale toolResult payloads smaller than 8 KiB. */
export const PI_PRUNE_RESULT_MIN_BYTES = 8 * 1024;

export interface PiContextPruneStats {
  readonly prunedBytes: number;
  readonly prunedCount: number;
  readonly batchCount: number;
}

type PiContextMessage = ContextEvent['messages'][number];
type PiAssistantMessage = Extract<PiContextMessage, { readonly role: 'assistant' }>;
type PiToolResultMessage = Extract<PiContextMessage, { readonly role: 'toolResult' }>;
type PiToolCallBlock = Extract<PiAssistantMessage['content'][number], { readonly type: 'toolCall' }>;

type Session = {
  readonly id: string;
  readonly bridge: PiHookBridge;
  capability: PiCapability | { readonly state: 'inactive' } | { readonly state: 'unknown'; readonly code: typeof REPO_PROBE_FAILED };
  start: Promise<BridgeHookOutput | null>;
  contextDelivered: boolean;
  stopBlocked: boolean;
  stopSettled: boolean;
  runId: string | null;
  readonly calls: Map<string, string>;
  prunedBytes: number;
  prunedCount: number;
  pruneBatches: number;
  readonly prunedPlaceholders: Map<string, string>;
};

const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const READ_ONLY_SHELL_BINS = new Set([
  'cat', 'head', 'tail', 'ls', 'll', 'rg', 'grep', 'egrep', 'fgrep', 'fd', 'wc', 'stat', 'file',
  'tree', 'pwd', 'which', 'type', 'readlink', 'realpath', 'diff', 'cmp', 'shasum', 'sha256sum',
  'md5sum', 'du', 'df', 'env', 'printenv', 'jq', 'uniq', 'cut', 'tr',
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'describe', 'merge-base',
  'blame', 'shortlog', 'check-ignore', 'merge-tree', 'cat-file', 'rev-list', 'for-each-ref',
  'name-rev', 'show-ref',
]);
const FIND_MUTATING_FLAGS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fls', '-fprint', '-fprint0', '-fprintf',
]);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  '-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream',
]);
const GIT_TAG_MUTATING_FLAGS = new Set(['-d', '-a', '-s', '-u', '-f', '-m', '--delete', '--annotate', '--sign', '--force']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(',')}}`;
}

function splitShellSegments(command: string): string[][] | null {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  const flushToken = () => {
    if (!hasToken) return;
    currentSegment.push(currentToken);
    currentToken = '';
    hasToken = false;
  };
  const flushSegment = (): boolean => {
    flushToken();
    if (currentSegment.length === 0) return false;
    segments.push(currentSegment);
    currentSegment = [];
    return true;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else currentToken += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        currentToken += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else if (ch === '`' || (ch === '$' && next === '(')) {
        return null;
      } else {
        currentToken += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      currentToken += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if (ch === '`' || (ch === '$' && next === '(') || ((ch === '<' || ch === '>') && next === '(')) {
      return null;
    }
    if (ch === '>') {
      const boundary = (offset: number) => command[offset] === undefined || /[\s|&;]/u.test(command[offset]!);
      if ((currentToken === '2' || currentToken === '1') && next === '&' && (command[i + 2] === '1' || command[i + 2] === '2') && boundary(i + 3)) {
        currentToken = '';
        hasToken = false;
        i += 2;
        continue;
      }
      if (currentToken === '2' && command.slice(i + 1).startsWith('/dev/null') && boundary(i + 10)) {
        currentToken = '';
        hasToken = false;
        i += 9;
        continue;
      }
      return null;
    }
    if (ch === ';' || ch === '\n') {
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === '|') {
      if (next === '|') i += 1;
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        i += 1;
        if (!flushSegment()) return null;
        continue;
      }
      return null;
    }
    if (/\s/u.test(ch)) {
      flushToken();
      continue;
    }
    currentToken += ch;
    hasToken = true;
  }
  if (quote !== null || !flushSegment()) return null;
  return segments;
}

function isReadOnlyGitArgs(args: readonly string[]): boolean {
  if (args.some(arg => arg === '--output' || arg.startsWith('--output='))) return false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (GIT_VALUE_FLAGS.has(arg)) {
      index += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = args[index];
  if (!subcommand) return false;
  if (READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return true;
  const subArgs = args.slice(index + 1);
  if (subcommand === 'worktree') return subArgs[0] === 'list';
  if (subcommand === 'remote') return subArgs.length === 0 || subArgs[0] === '-v' || subArgs[0] === '--verbose' || subArgs[0] === 'show';
  if (subcommand === 'branch') {
    if (subArgs.some(arg => GIT_BRANCH_MUTATING_FLAGS.has(arg))) return false;
    return subArgs.length === 0 || subArgs.every(arg => arg.startsWith('-')) || subArgs.includes('--list') || subArgs.includes('-l');
  }
  if (subcommand === 'tag') {
    if (subArgs.some(arg => GIT_TAG_MUTATING_FLAGS.has(arg))) return false;
    return subArgs.length === 0 || subArgs.every(arg => arg.startsWith('-')) || subArgs.includes('--list') || subArgs.includes('-l');
  }
  return false;
}

function isReadOnlySegment(tokens: readonly string[]): boolean {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index]!)) index += 1;
  const rawCommand = tokens[index];
  if (!rawCommand) return false;
  const command = rawCommand.split('/').at(-1)!;
  const args = tokens.slice(index + 1);
  if (READ_ONLY_SHELL_BINS.has(command)) return true;
  if (command === 'sort') return !args.some(arg => arg === '-o' || arg.startsWith('--output'));
  if (command === 'find') return !args.some(arg => FIND_MUTATING_FLAGS.has(arg));
  if (command === 'git') return isReadOnlyGitArgs(args);
  if (command === 'gh') {
    const [noun, verb] = args;
    if ((noun === 'issue' || noun === 'pr') && verb !== undefined) {
      return ['view', 'list', 'status', 'diff', 'checks'].includes(verb);
    }
    if (noun === 'run' || noun === 'repo' || noun === 'release') {
      return verb === 'view' || verb === 'list';
    }
    return false;
  }
  if (command === 'rh') {
    const [noun, verb, sub] = args;
    if (noun === 'quota' || noun === 'status' || noun === 'doctor') return true;
    if (noun === 'board' && verb !== undefined) return ['read', 'parents', 'status', 'cluster', 'seats', 'triage-check'].includes(verb);
    if (noun === 'rules') return verb === 'status' || verb === 'check';
    if (noun === 'seats' && verb !== undefined) return ['ls', 'list', 'status', 'argv'].includes(verb);
    if (noun === 'state') return verb === 'status' || verb === 'read';
    if (noun === 'arch') return verb === 'debt' || (verb === 'projection' && sub === 'status');
    return false;
  }
  if (command === 'hc') {
    const [noun, verb] = args;
    return (noun !== undefined && ['ls', 'get', 'read', 'templates'].includes(noun)) || (noun === 'machine' && verb === 'ls');
  }
  return false;
}

function isReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellSegments(trimmed);
  return segments !== null && segments.every(isReadOnlySegment);
}

function readOnlyCommandKey(call: PiToolCallBlock): string | null {
  if (READ_ONLY_TOOLS.has(call.name)) {
    return `${call.name}:${canonicalJson(call.arguments)}`;
  }
  if (call.name === 'bash' || call.name === 'powershell') {
    const command = typeof call.arguments?.command === 'string' ? call.arguments.command.trim() : '';
    return isReadOnlyShellCommand(command) ? `${call.name}:${command}` : null;
  }
  return null;
}

function toolResultPayloadBytes(message: PiToolResultMessage): number {
  if (!Array.isArray(message.content)) return 0;
  let bytes = 0;
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      bytes += Buffer.byteLength(block.text, 'utf8');
    } else if (block.type === 'image' && typeof block.data === 'string') {
      bytes += Buffer.byteLength(block.data, 'utf8');
    }
  }
  return bytes;
}

function formatPrunedPlaceholder(toolName: string, bytes: number): string {
  return `[pruned stale toolResult: ${toolName.replace(/[\r\n]+/gu, ' ')}, ${bytes} bytes]`;
}

function alreadyMatchesPlaceholder(message: PiToolResultMessage, placeholder: string): boolean {
  return Array.isArray(message.content)
    && message.content.length === 1
    && message.content[0]?.type === 'text'
    && message.content[0].text === placeholder;
}

function applyContextBatchPruning(
  messages: readonly PiContextMessage[],
  state: Pick<Session, 'prunedBytes' | 'prunedCount' | 'pruneBatches' | 'prunedPlaceholders'>,
): ContextEventResult | undefined {
  const prunableEnd = messages.length - PI_PRUNE_PROTECTED_TAIL_MESSAGES;
  if (prunableEnd <= 0) return undefined;

  const assistantCallIds = new Map<number, string[]>();
  const callInfoById = new Map<string, { readonly assistantIndex: number; readonly call: PiToolCallBlock }>();
  const callOccurrences = new Map<string, number>();
  const resultIndicesById = new Map<string, number[]>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const ids: string[] = [];
      for (const block of message.content) {
        if (block.type !== 'toolCall' || typeof block.id !== 'string' || block.id.length === 0) continue;
        ids.push(block.id);
        callOccurrences.set(block.id, (callOccurrences.get(block.id) ?? 0) + 1);
        callInfoById.set(block.id, { assistantIndex: index, call: block });
      }
      if (ids.length > 0) assistantCallIds.set(index, ids);
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string' && message.toolCallId.length > 0) {
      const indices = resultIndicesById.get(message.toolCallId) ?? [];
      indices.push(index);
      resultIndicesById.set(message.toolCallId, indices);
    }
  }

  // Only prune toolResults whose originating assistant turn has every toolCall matched cleanly.
  const closedAssistants = new Set<number>();
  for (const [assistantIndex, ids] of assistantCallIds) {
    const allMatched = ids.every(id => {
      if (callOccurrences.get(id) !== 1) return false;
      const resultIndices = resultIndicesById.get(id);
      return resultIndices !== undefined && resultIndices.length === 1 && resultIndices[0]! > assistantIndex;
    });
    if (allMatched) closedAssistants.add(assistantIndex);
  }

  const matchedCallsByIndex = new Map<number, PiToolCallBlock>();
  const newestReadOnlySuccessIndex = new Map<string, number>();
  const newestReadOnlyAnyIndex = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'toolResult' || typeof message.toolCallId !== 'string') continue;
    const info = callInfoById.get(message.toolCallId);
    if (!info || !closedAssistants.has(info.assistantIndex) || info.assistantIndex >= index) continue;
    matchedCallsByIndex.set(index, info.call);
    const key = readOnlyCommandKey(info.call);
    if (key !== null) {
      newestReadOnlyAnyIndex.set(key, index);
      if (!message.isError) newestReadOnlySuccessIndex.set(key, index);
    }
  }

  const protectedReadOnlyIndex = (key: string): number | undefined =>
    newestReadOnlySuccessIndex.get(key) ?? newestReadOnlyAnyIndex.get(key);

  const replayIndices: number[] = [];
  const newCandidates: Array<{ readonly index: number; readonly toolCallId: string; readonly toolName: string; readonly bytes: number }> = [];
  let newPrunableBytes = 0;

  for (let index = 0; index < prunableEnd; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'toolResult') continue;
    const matchedCall = matchedCallsByIndex.get(index);
    if (!matchedCall) continue;
    const key = readOnlyCommandKey(matchedCall);
    if (key !== null && protectedReadOnlyIndex(key) === index) continue;
    const existingPlaceholder = state.prunedPlaceholders.get(message.toolCallId);
    if (existingPlaceholder !== undefined) {
      if (!alreadyMatchesPlaceholder(message, existingPlaceholder)) {
        replayIndices.push(index);
      }
      continue;
    }
    const bytes = toolResultPayloadBytes(message);
    if (bytes < PI_PRUNE_RESULT_MIN_BYTES) continue;
    newCandidates.push({ index, toolCallId: message.toolCallId, toolName: message.toolName, bytes });
    newPrunableBytes += bytes;
  }

  const triggerNewBatch = newPrunableBytes >= PI_PRUNE_BATCH_THRESHOLD_BYTES;
  if (!triggerNewBatch && replayIndices.length === 0) return undefined;

  const nextMessages = messages.slice();
  for (const index of replayIndices) {
    const message = messages[index] as PiToolResultMessage;
    const placeholder = state.prunedPlaceholders.get(message.toolCallId)!;
    nextMessages[index] = { ...message, content: [{ type: 'text', text: placeholder }] };
  }
  if (triggerNewBatch) {
    for (const candidate of newCandidates) {
      const placeholder = formatPrunedPlaceholder(candidate.toolName, candidate.bytes);
      state.prunedPlaceholders.set(candidate.toolCallId, placeholder);
      const original = messages[candidate.index] as PiToolResultMessage;
      nextMessages[candidate.index] = { ...original, content: [{ type: 'text', text: placeholder }] };
    }
    state.prunedBytes += newPrunableBytes;
    state.prunedCount += newCandidates.length;
    state.pruneBatches += 1;
  }
  return { messages: nextMessages };
}

function probeRepoOptIn(cwd: string): 'opted-in' | 'inactive' | 'unknown' {
  try {
    const root = gitExecFileSync(['-C', cwd, 'rev-parse', '--show-toplevel'], {
      // Exit 128 has both inactive and unknown outcomes, so keep its diagnostics stable.
      env: { ...withoutRepositorySelectingGitEnv(), LC_ALL: 'C' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3_000,
    }).replace(/\r?\n$/, '');
    if (!isAbsolute(root) || /[\r\n\0]/.test(root)) return 'unknown';
    return existsSync(join(root, '.ai/harness/workflow-contract.json')) ? 'opted-in' : 'inactive';
  } catch (error) {
    const failure = error as { status?: number; stderr?: unknown } | null | undefined;
    const stderr = failure?.stderr;
    if (failure?.status === 128 && (typeof stderr === 'string' || Buffer.isBuffer(stderr))
      && /not a git repository|detected dubious ownership/.test(stderr.toString())) return 'inactive';
    return 'unknown';
  }
}

type HookCaller = (state: Session, ctx: ExtensionContext, event: PiHookRequest['event'], routeId: PiHookRequest['routeId'], payload?: Record<string, unknown>) => Promise<BridgeHookOutput>;

async function guardQuestionCall(
  state: Session | undefined,
  ctx: ExtensionContext,
  toolCallId: string,
  parentToolCallId: string | undefined,
  active: (state: Session, ctx: ExtensionContext) => boolean,
  call: HookCaller,
): Promise<{ block: true; reason: string } | undefined> {
  if (!state || !active(state, ctx) || state.capability.state !== 'ready' || !state.runId) return;
  const runId = state.runId;
  state.calls.set(toolCallId, runId);
  try {
    const output = await call(state, ctx, 'PreToolUse', 'question', {
      tool_name: 'ask_user_question',
      tool_call_id: toolCallId,
      parent_tool_call_id: parentToolCallId ?? null,
      tool_input: {},
    });
    if (active(state, ctx) && state.runId === runId && state.calls.get(toolCallId) === runId && output.decision === 'block') {
      return { block: true, reason: output.diagnostics || output.reason };
    }
  } catch { /* Question guard is non-I1/I2 and fails open on bridge errors. */ }
  finally { state.calls.delete(toolCallId); }
}

/** Options supply deterministic capability and transport seams for SDK fixtures. */
export function registerPiHooks(pi: ExtensionAPI, options: {
  readonly probe?: () => Promise<PiCapability>;
  readonly bridge?: () => PiHookBridge;
  readonly onPruneStats?: (read: () => PiContextPruneStats) => void;
} = {}): void {
  let current: Session | undefined;
  const active = (state: Session, ctx: ExtensionContext) => current === state && state.id === ctx.sessionManager.getSessionId();
  const call = (state: Session, ctx: ExtensionContext, event: PiHookRequest['event'], routeId: PiHookRequest['routeId'], payload: Record<string, unknown> = {}) =>
    state.bridge.call({ event, routeId, cwd: ctx.cwd, payload: {
      cwd: ctx.cwd, session_id: state.id, run_id: state.runId, ...payload,
    } });
  options.onPruneStats?.(() => (current
    ? { prunedBytes: current.prunedBytes, prunedCount: current.prunedCount, batchCount: current.pruneBatches }
    : { prunedBytes: 0, prunedCount: 0, batchCount: 0 }));

  pi.on('session_start', async (event, ctx) => {
    current?.bridge.close();
    const state: Session = {
      id: ctx.sessionManager.getSessionId(), bridge: options.bridge?.() ?? new PiHookBridge(),
      capability: { state: 'inactive' }, start: Promise.resolve(null), contextDelivered: false,
      stopBlocked: false, stopSettled: false, runId: null, calls: new Map(),
      prunedBytes: 0, prunedCount: 0, pruneBatches: 0, prunedPlaceholders: new Map(),
    };
    current = state;
    const repoProbe = probeRepoOptIn(ctx.cwd);
    if (repoProbe !== 'opted-in') {
      state.capability = repoProbe === 'unknown' ? { state: 'unknown', code: REPO_PROBE_FAILED } : { state: 'inactive' };
      return;
    }
    state.capability = { state: 'unavailable', code: 'PI_HOST_PATH_RESOLVER_UNAVAILABLE' };
    const capability = await (options.probe?.() ?? probePiCapability(VERSION, getPackageDir()));
    if (!active(state, ctx)) return;
    state.capability = capability;
    if (capability.state === 'unavailable') return;
    const source = event.reason === 'startup' ? 'startup' : event.reason === 'new' ? 'clear' : undefined;
    const sessionFile = ctx.sessionManager.getSessionFile();
    // Cache the outcome, not a second invocation at the first prompt.
    state.start = call(state, ctx, 'SessionStart', 'default', {
      ...(source ? { source } : {}),
      ...(sessionFile ? { transcript_path: sessionFile } : {}),
    }).catch(() => null);
    await state.start;
  });

  pi.on('before_agent_start', async (_event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx) || state.capability.state === 'inactive') return;
    state.runId = randomUUID();
    state.stopBlocked = false;
    state.stopSettled = false;
    const runId = state.runId;
    if (state.capability.state === 'unavailable' || state.capability.state === 'unknown') {
      if (state.capability.state === 'unknown') {
        if (state.contextDelivered) return;
        state.contextDelivered = true;
      }
      return { message: { customType: 'repo-harness', content: state.capability.code, display: false } };
    }
    const texts: string[] = [];
    const start = await state.start;
    if (!active(state, ctx) || state.runId !== runId) return;
    if (!state.contextDelivered) {
      state.contextDelivered = true;
      if (start?.additional_context) texts.push(start.additional_context);
    }
    try {
      const notice = await call(state, ctx, 'UserPromptSubmit', 'inbox');
      if (notice.additional_context) texts.push(notice.additional_context);
    } catch { /* Advisory delivery cannot admit a tool. Tool guards run separately. */ }
    if (!active(state, ctx) || state.runId !== runId) return;
    if (texts.length) return { message: { customType: 'repo-harness', content: texts.join('\n\n'), display: false } };
  });

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName === 'ask_user_question') {
      return guardQuestionCall(current, ctx, event.toolCallId, event.parentToolCallId, active, call);
    }
    if (!['edit', 'write', 'bash'].includes(event.toolName)) return;
    const state = current;
    if (!state || !active(state, ctx)) return { block: true, reason: 'PI_HOOK_STALE_SESSION' };
    if (state.capability.state === 'inactive') return;
    if (state.capability.state === 'unavailable' || state.capability.state === 'unknown') return { block: true, reason: state.capability.code };
    const runId = state.runId;
    if (!runId) return { block: true, reason: 'PI_HOOK_MISSING_RUN' };
    state.calls.set(event.toolCallId, runId);
    try {
      const input = event.input as Record<string, unknown>;
      const bash = event.toolName === 'bash';
      if (typeof input[bash ? 'command' : 'path'] !== 'string') throw new Error('PI_HOOK_INVALID_INPUT');
      const output = await call(state, ctx, 'PreToolUse', bash ? 'bash' : 'edit', {
        tool_name: bash ? 'Bash' : event.toolName === 'write' ? 'Write' : 'Edit',
        tool_call_id: event.toolCallId, parent_tool_call_id: event.parentToolCallId ?? null,
        tool_input: bash ? { command: input.command } : { file_path: state.capability.resolveToCwd(input.path as string, ctx.cwd) },
      });
      if (!active(state, ctx) || state.runId !== runId || state.calls.get(event.toolCallId) !== runId) throw new Error('PI_HOOK_STALE_SESSION');
      // A block is the only allowed outcome until Pi can apply the requested input change.
      if (output.updated_input) throw new Error('PI_HOST_UPDATED_INPUT_UNSUPPORTED');
      if (output.decision === 'block' || output.exit_code !== 0) return { block: true, reason: output.diagnostics || output.reason };
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : String(error) };
    } finally { state.calls.delete(event.toolCallId); }
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx) || state.capability.state !== 'ready' || event.outcome !== 'completed') return;
    state.stopSettled = false;
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      const output = await call(state, ctx, 'Stop', 'default', {
        aborted: false,
        stop_hook_active: state.stopBlocked,
        ...(sessionFile ? { transcript_path: sessionFile } : {}),
      });
      state.stopSettled = true;
      if (output.decision === 'block') {
        state.stopBlocked = true;
        const content = (output.diagnostics || output.reason).trimEnd();
        return {
          entries: [...event.entries, { type: 'custom_message' as const, customType: 'repo-harness', content, display: false }],
          continue: true,
        };
      }
    } catch { /* Stop is advisory. Never retry an uncertain effect. */ }
  });

  pi.on('agent_settled', async (event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx) || state.capability.state !== 'ready') return;
    if (state.stopSettled && !event.aborted) {
      state.stopSettled = false;
      return;
    }
    state.stopSettled = false;
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      await call(state, ctx, 'Stop', 'default', {
        aborted: event.aborted,
        ...(sessionFile ? { transcript_path: sessionFile } : {}),
      });
    }
    catch { /* Stop is advisory. Never retry an uncertain effect. */ }
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (current && active(current, ctx)) { current.bridge.close(); current = undefined; }
  });

  if (typeof pi.on === 'function') {
    try {
      pi.on('context', (event, ctx) => {
        const state = current;
        if (!state || !active(state, ctx) || state.capability.state !== 'ready') return;
        if (!event || !Array.isArray(event.messages)) return;
        return applyContextBatchPruning(event.messages, state);
      });
    } catch {
      // Skip batch pruning cleanly when the host Pi runtime lacks the context event hook.
    }
  }
}

export default function repoHarnessPi(pi: ExtensionAPI): void { registerPiHooks(pi); }
