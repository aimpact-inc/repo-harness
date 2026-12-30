import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  ExtensionRunner, VERSION, getPackageDir,
  type ContextEvent, type ContextEventResult, type ExtensionAPI, type ExtensionContext, type TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import { probePiCapability, type PiCapability } from './compat';
import { PiHookBridge, type PiHookRequest } from './hook-bridge';
import type { BridgeHookOutput } from '../cli/hook/hook-protocol';
import { formatMailboxInboxDelta, type MailboxMessageView } from '../cli/hook/mailbox-format';
import { writeThroughPath } from '../cli/hook/shell-words';
import { isMailboxNonSeatSender } from '../core/board/mailbox';
import { SEAT_ENV, SEAT_MAILBOX_KEY_ENV } from '../core/board/seats-dispatch/seat-reset';
import { MAILBOX_WAKE_MESSAGE, wakeRetryDelayMs } from '../core/board/mailbox-wake';
import { FORMER_OPT_IN_MARKER_PATH } from '../core/adoption/minimum-harness-version';
import { POLICY_PATH } from '../core/workflow/policy-schema';
import { mailboxClientRequestAsync } from '../effects/board/mailbox-client';
import { isReviewSeat } from '../core/board/seats-settings';
import { gitExecFileSync, withoutRepositorySelectingGitEnv } from '../effects/git/runner';
import { isPathInside } from '../effects/path-containment';

const REPO_PROBE_FAILED = 'PI_HOST_REPO_PROBE_FAILED' as const;
const PI_MAILBOX_POLL_MS = 250;
const PI_MAILBOX_HINT_LIMIT = 50;
const PI_MAILBOX_HINT_TIMEOUT_MS = 1_000;
/** The service answered and refused, so a repeat gets the same answer. `mailbox_*` codes mean that no answer arrived. */
const mailboxRefused = (error: string): boolean => error.startsWith('mail_') && error !== 'mail_service_error';

function isMailboxMessageView(entry: unknown): entry is MailboxMessageView {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (typeof record.message_id !== 'string' || record.message_id.length === 0
    || typeof record.sender_assignment_id !== 'string' || record.sender_assignment_id.length === 0
    || typeof record.purpose !== 'string' || record.purpose.length === 0
    || typeof record.state !== 'string' || record.state.length === 0
    || typeof record.created_at !== 'string' || record.created_at.length === 0) {
    return false;
  }
  const recipient = record.recipient;
  if (recipient === null || typeof recipient !== 'object' || Array.isArray(recipient)) return false;
  const recipientRecord = recipient as Record<string, unknown>;
  if (typeof recipientRecord.role !== 'string' || recipientRecord.role.length === 0
    || typeof recipientRecord.thread_id !== 'string' || recipientRecord.thread_id.length === 0) {
    return false;
  }
  if (!isMailboxNonSeatSender(record.sender_assignment_id)) {
    if (typeof record.sender_role !== 'string' || record.sender_role.length === 0
      || typeof record.sender_thread_id !== 'string' || record.sender_thread_id.length === 0) {
      return false;
    }
  }
  return true;
}

function parseMailboxInboxResult(value: unknown): {
  readonly messages: readonly MailboxMessageView[];
  readonly cursor: number;
  readonly hasMore: boolean;
} | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return null;
  if (typeof record.cursor !== 'number' || !Number.isSafeInteger(record.cursor) || record.cursor < 0) return null;
  if (record.has_more !== undefined && typeof record.has_more !== 'boolean') return null;
  if (!record.messages.every(isMailboxMessageView)) return null;
  return {
    messages: record.messages,
    cursor: record.cursor,
    hasMore: record.has_more === true,
  };
}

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
  repoRoot: string | null;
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
  agentRunning: boolean;
  mailbox: {
    timer: ReturnType<typeof setTimeout> | null;
    stopped: boolean;
    activeWakeId: string | null;
    /** Pi observed the end of the active wake's turn, and the service has not acknowledged the report. */
    turnEnded: boolean;
    /** Monotonic count of observed turn ends so a late mid-turn hint reply from a finished turn stays silent. */
    turnGeneration: number;
    /** Separate in-memory cursor for mid-turn hints; never reads or moves the persisted inbox cursor. */
    hintCursor: number;
    observeTurnEnd(): void;
    checkTurnEndHint(event: Pick<TurnEndEvent, 'outcome' | 'toolResults'>, ctx: ExtensionContext): Promise<void>;
  } | null;
};

const READ_ONLY_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const READ_ONLY_SHELL_BINS = new Set([
  'cat', 'head', 'tail', 'ls', 'll', 'rg', 'grep', 'egrep', 'fgrep', 'fd', 'wc', 'stat', 'file',
  'tree', 'pwd', 'which', 'type', 'readlink', 'realpath', 'diff', 'cmp', 'shasum', 'sha256sum',
  'md5sum', 'sha1sum', 'sha512sum', 'b2sum', 'cksum', 'du', 'df', 'env', 'printenv', 'jq', 'uniq',
  'cut', 'tr', 'nl', 'tac', 'rev', 'fold', 'fmt', 'column', 'comm', 'join', 'paste', 'strings',
  'od', 'hexdump', 'xxd', 'basename', 'dirname', 'id', 'whoami', 'uname', 'hostname', 'date',
  'lsblk', 'lsof', 'ps', 'pgrep', 'less', 'more', 'bat', 'ag', 'ack',
]);
const READ_ONLY_POWERSHELL_CMDS = new Set([
  'get-content', 'gc', 'select-string', 'sls', 'get-item', 'gi', 'get-itemproperty', 'gp',
  'get-itempropertyvalue', 'gpv', 'get-childitem', 'gci', 'dir', 'test-path', 'resolve-path',
  'rvpa', 'split-path', 'join-path', 'convert-path', 'cvpa', 'get-filehash', 'select-object',
  'select', 'where-object', 'where', '?', 'measure-object', 'measure', 'sort-object',
  'group-object', 'group', 'format-table', 'ft', 'format-list', 'fl', 'format-wide', 'fw',
  'out-string', 'convertto-json', 'convertfrom-json', 'convertto-csv', 'convertfrom-csv',
  'get-location', 'gl', 'get-date', 'get-command', 'gcm', 'get-help', 'get-process', 'gps',
  'get-variable', 'gv',
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'grep', 'rev-parse', 'ls-files', 'ls-tree', 'ls-remote',
  'describe', 'merge-base', 'blame', 'annotate', 'shortlog', 'check-ignore', 'check-attr',
  'merge-tree', 'cat-file', 'rev-list', 'for-each-ref', 'name-rev', 'show-ref', 'show-branch',
  'whatchanged', 'count-objects', 'verify-commit', 'verify-tag',
]);
const FIND_MUTATING_FLAGS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fls', '-fprint', '-fprint0', '-fprintf',
]);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  '-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '--set-upstream-to', '--unset-upstream',
]);
const GIT_TAG_MUTATING_FLAGS = new Set(['-d', '-a', '-s', '-u', '-f', '-m', '--delete', '--annotate', '--sign', '--force']);
const GIT_CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);
const GIT_CONFIG_MUTATING_FLAGS = new Set([
  '--unset', '--unset-all', '--add', '--replace-all', '--remove-section', '--rename-section', '--edit', '-e',
]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(',')}}`;
}

function splitShellSegments(command: string, isPowerShell: boolean): string[][] | null {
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
      if (!isPowerShell && ch === '\\' && next !== undefined) {
        currentToken += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else if ((!isPowerShell && ch === '`') || (ch === '$' && next === '(')) {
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
    if (!isPowerShell && ch === '\\' && next !== undefined) {
      currentToken += next;
      hasToken = true;
      i += 1;
      continue;
    }
    if ((!isPowerShell && ch === '`') || (ch === '$' && next === '(') || ((ch === '<' || ch === '>') && next === '(')) {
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
      if (currentToken === '2' && command.slice(i + 1, i + 6).toLowerCase() === '$null' && boundary(i + 6)) {
        currentToken = '';
        hasToken = false;
        i += 5;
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
  if (subcommand === 'reflog') {
    const first = subArgs.find(arg => !arg.startsWith('-'));
    return first === undefined || first === 'show';
  }
  if (subcommand === 'config') {
    if (subArgs.some(arg => GIT_CONFIG_MUTATING_FLAGS.has(arg))) return false;
    return subArgs.some(arg => GIT_CONFIG_READ_FLAGS.has(arg));
  }
  return false;
}

function skipSedDelimited(script: string, start: number, delimiter: string): number {
  for (let i = start; i < script.length; i += 1) {
    if (script[i] === '\\' && i + 1 < script.length) {
      i += 1;
      continue;
    }
    if (script[i] === delimiter) return i + 1;
  }
  return -1;
}

/** Accept read-only sed scripts (print, delete, quit, line-number, non-writing substitute); reject w/W/e. */
function isReadOnlySedScript(script: string): boolean {
  let i = 0;
  while (i < script.length) {
    while (i < script.length && /[\s;{}]/u.test(script[i]!)) i += 1;
    if (i >= script.length) break;
    if (script[i] === '#') {
      const newline = script.indexOf('\n', i);
      if (newline === -1) break;
      i = newline + 1;
      continue;
    }
    // Skip address specs: line numbers, $, /, \%, commas, offsets, and negation (!).
    while (i < script.length) {
      while (i < script.length && /\s/u.test(script[i]!)) i += 1;
      const ch = script[i];
      if (ch === undefined) break;
      if (/[0-9$,+~!-]/u.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === '/') {
        const end = skipSedDelimited(script, i + 1, '/');
        if (end === -1) return false;
        i = end;
        while (i < script.length && /[IimM]/u.test(script[i]!)) i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < script.length) {
        const delimiter = script[i + 1]!;
        const end = skipSedDelimited(script, i + 2, delimiter);
        if (end === -1) return false;
        i = end;
        while (i < script.length && /[IimM]/u.test(script[i]!)) i += 1;
        continue;
      }
      break;
    }
    if (i >= script.length || script[i] === '}' || script[i] === ';') continue;
    const cmd = script[i]!;
    i += 1;
    if (cmd === '{') continue;
    if (cmd === 'w' || cmd === 'W' || cmd === 'e') return false;
    if (cmd === 's' || cmd === 'y') {
      const delimiter = script[i];
      if (delimiter === undefined || /\s/u.test(delimiter)) return false;
      const afterPattern = skipSedDelimited(script, i + 1, delimiter);
      if (afterPattern === -1) return false;
      const afterReplacement = skipSedDelimited(script, afterPattern, delimiter);
      if (afterReplacement === -1) return false;
      i = afterReplacement;
      if (cmd === 's') {
        while (i < script.length && !/[\s;}\n]/u.test(script[i]!)) {
          const flag = script[i]!;
          if (flag === 'w' || flag === 'W' || flag === 'e') return false;
          i += 1;
        }
      }
      continue;
    }
    if (['p', 'P', 'd', 'D', 'q', 'Q', '=', 'n', 'N', 'h', 'H', 'g', 'G', 'x', 'l', 'z'].includes(cmd)) {
      while (i < script.length && /[0-9 \t]/u.test(script[i]!)) i += 1;
      continue;
    }
    if (cmd === 'b' || cmd === 't' || cmd === 'T' || cmd === ':') {
      while (i < script.length && !/[;\n}]/u.test(script[i]!)) i += 1;
      continue;
    }
    return false;
  }
  return true;
}

function isReadOnlySedArgs(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let hasExplicitScript = false;
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place=')) return false;
      if (arg === '-f' || arg.startsWith('-f') || arg === '--file' || arg.startsWith('--file=')) return false;
      if (arg === '-e' || arg === '--expression') {
        const expr = args[i + 1];
        if (expr === undefined) return false;
        scripts.push(expr);
        hasExplicitScript = true;
        i += 1;
        continue;
      }
      if (arg.startsWith('--expression=')) {
        scripts.push(arg.slice('--expression='.length));
        hasExplicitScript = true;
        continue;
      }
      if (!arg.startsWith('--')) {
        const flags = arg.slice(1);
        if (flags.includes('i') || flags.includes('f')) return false;
        const exprIndex = flags.indexOf('e');
        if (exprIndex !== -1) {
          const inlineExpr = flags.slice(exprIndex + 1);
          const expr = inlineExpr || args[i + 1];
          if (expr === undefined) return false;
          scripts.push(expr);
          hasExplicitScript = true;
          if (!inlineExpr) i += 1;
        }
      }
      continue;
    }
    if (!hasExplicitScript) {
      scripts.push(arg);
      hasExplicitScript = true;
    }
  }
  return scripts.length > 0 && scripts.every(isReadOnlySedScript);
}

function isReadOnlyAwkArgs(args: readonly string[]): boolean {
  let program: string | null = null;
  let endOfFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (arg === '-i' || arg.startsWith('-i') || arg === '--include' || arg.startsWith('--include=')) return false;
      if (arg === '-f' || arg.startsWith('-f') || arg === '--file' || arg.startsWith('--file=')) return false;
      if (arg === '-F' || arg === '-v') {
        i += 1;
      }
      continue;
    }
    if (program === null) program = arg;
  }
  if (program === null) return false;
  return !/\bsystem\s*\(|\bgetline\b|>>|\bprintf?\b[^;{}]*>|(?<![|])\|(?![|])/u.test(program);
}

function isReadOnlySegment(tokens: readonly string[], isPowerShell: boolean): boolean {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT.test(tokens[index]!)) index += 1;
  const rawCommand = tokens[index];
  if (!rawCommand) return false;
  const baseCommand = rawCommand.split(/[\\/]/u).at(-1)!;
  const command = isPowerShell ? baseCommand.toLowerCase().replace(/\.exe$/u, '') : baseCommand;
  const args = tokens.slice(index + 1);
  if (isPowerShell && READ_ONLY_POWERSHELL_CMDS.has(command)) {
    // Reject mutating script-block operations inside Where-Object / Select-Object pipelines.
    if (command === 'where-object' || command === 'where' || command === '?') {
      return !args.some(arg => /\b(?:set|remove|new|add|clear|out-file|start|stop|invoke)-/iu.test(arg));
    }
    return true;
  }
  if (READ_ONLY_SHELL_BINS.has(command)) return true;
  if (command === 'sort') return !args.some(arg => arg === '-o' || arg.startsWith('--output'));
  if (command === 'yq') return !args.some(arg => arg === '-i' || arg === '--inplace' || arg.startsWith('--inplace='));
  if (command === 'sed') return isReadOnlySedArgs(args);
  if (command === 'awk' || command === 'gawk' || command === 'mawk' || command === 'nawk') return isReadOnlyAwkArgs(args);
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

function isReadOnlyShellCommand(command: string, isPowerShell: boolean): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellSegments(trimmed, isPowerShell);
  return segments !== null && segments.every(segment => isReadOnlySegment(segment, isPowerShell));
}

function readOnlyCommandKey(call: PiToolCallBlock): string | null {
  if (READ_ONLY_TOOLS.has(call.name)) {
    return `${call.name}:${canonicalJson(call.arguments)}`;
  }
  if (call.name === 'bash' || call.name === 'powershell') {
    const command = typeof call.arguments?.command === 'string' ? call.arguments.command.trim() : '';
    return isReadOnlyShellCommand(command, call.name === 'powershell') ? `${call.name}:${command}` : null;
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

/** Exclusive upper bound before the newest 12 conversation (non-system) messages. */
function protectedTailStart(messages: readonly PiContextMessage[]): number {
  let conversationCount = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'system') continue;
    conversationCount += 1;
    if (conversationCount === PI_PRUNE_PROTECTED_TAIL_MESSAGES) return index;
  }
  return 0;
}

function applyContextBatchPruning(
  messages: readonly PiContextMessage[],
  state: Pick<Session, 'prunedBytes' | 'prunedCount' | 'pruneBatches' | 'prunedPlaceholders'>,
): ContextEventResult | undefined {
  const prunableEnd = protectedTailStart(messages);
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
  const newestReadOnlyIndex = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'toolResult' || typeof message.toolCallId !== 'string') continue;
    const info = callInfoById.get(message.toolCallId);
    if (!info || !closedAssistants.has(info.assistantIndex) || info.assistantIndex >= index) continue;
    matchedCallsByIndex.set(index, info.call);
    const key = readOnlyCommandKey(info.call);
    if (key !== null) newestReadOnlyIndex.set(key, index);
  }

  const replayIndices: number[] = [];
  const newCandidates: Array<{ readonly index: number; readonly toolCallId: string; readonly toolName: string; readonly bytes: number }> = [];
  let newPrunableBytes = 0;

  for (let index = 0; index < prunableEnd; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'toolResult') continue;
    const matchedCall = matchedCallsByIndex.get(index);
    if (!matchedCall) continue;
    const key = readOnlyCommandKey(matchedCall);
    if (key !== null && newestReadOnlyIndex.get(key) === index) continue;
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

function sdkSupportsContextWithSystem(): boolean {
  const emitContext = ExtensionRunner?.prototype?.emitContext;
  return typeof emitContext === 'function' && Function.prototype.toString.call(emitContext).includes('context_with_system');
}

function probeRepoOptIn(cwd: string): { readonly status: 'opted-in'; readonly repoRoot: string } | { readonly status: 'inactive' | 'unknown'; readonly repoRoot: null } {
  try {
    const gitEnv = withoutRepositorySelectingGitEnv();
    delete gitEnv[SEAT_MAILBOX_KEY_ENV];
    const root = gitExecFileSync(['-C', cwd, 'rev-parse', '--show-toplevel'], {
      // Exit 128 has both inactive and unknown outcomes, so keep its diagnostics stable.
      env: { ...gitEnv, LC_ALL: 'C' },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3_000,
    }).replace(/\r?\n$/, '');
    if (!isAbsolute(root) || /[\r\n\0]/.test(root)) return { status: 'unknown', repoRoot: null };
    // The hook refuses a repository that has only the former marker, so the extension must call it there.
    return [POLICY_PATH, FORMER_OPT_IN_MARKER_PATH].some(marker => existsSync(join(root, marker)))
      ? { status: 'opted-in', repoRoot: root }
      : { status: 'inactive', repoRoot: null };
  } catch (error) {
    const failure = error as { status?: number; stderr?: unknown } | null | undefined;
    const stderr = failure?.stderr;
    if (failure?.status === 128 && (typeof stderr === 'string' || Buffer.isBuffer(stderr))
      && /not a git repository|detected dubious ownership/.test(stderr.toString())) return { status: 'inactive', repoRoot: null };
    return { status: 'unknown', repoRoot: null };
  }
}

function reviewToolSearchDenial(
  state: Session | undefined,
  ctx: ExtensionContext,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): { block: true; reason: string } | undefined {
  const seat = env[SEAT_ENV];
  if (typeof seat !== 'string' || !isReviewSeat(seat)) return;
  if (!state || state.capability.state !== 'ready') return;
  const rawPath = input.path;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return;
  const root = state.repoRoot ?? ctx.cwd;
  let realRoot = root;
  try { realRoot = realpathSync(root); } catch { /* keep literal root */ }
  const resolved = state.capability.resolveToCwd(rawPath, ctx.cwd);
  let realInside = false;
  try { realInside = isPathInside(realRoot, writeThroughPath(resolved)); } catch { realInside = false; }
  if (!realInside) {
    return {
      block: true,
      reason: '[ReviewSearchScopeGuard] Review seats cannot run recursive searches outside the PR worktree.\n  Fix: Scope grep and find to paths inside the PR worktree.',
    };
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
  readonly mailboxPollMs?: number;
  readonly mailboxHintTimeoutMs?: number;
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

  const stopMailboxWake = (state: Session | undefined) => {
    if (!state?.mailbox) return;
    state.mailbox.stopped = true;
    // An observed turn end stays true after the session stops, so its report continues. A turn without an observed end
    // has no such proof.
    if (state.mailbox.timer !== null && !state.mailbox.turnEnded) clearTimeout(state.mailbox.timer);
    state.mailbox = null;
  };
  const startMailboxWake = (state: Session, ctx: ExtensionContext, isActive: (state: Session, ctx: ExtensionContext) => boolean) => {
    const key = process.env[SEAT_MAILBOX_KEY_ENV];
    if (typeof key !== 'string' || key.length === 0) return;
    const pollMs = options.mailboxPollMs ?? PI_MAILBOX_POLL_MS;
    const hintTimeoutMs = options.mailboxHintTimeoutMs ?? PI_MAILBOX_HINT_TIMEOUT_MS;
    const mailbox: NonNullable<Session['mailbox']> = {
      timer: null, stopped: false, activeWakeId: null, turnEnded: false, turnGeneration: 0, hintCursor: 0,
      observeTurnEnd() {
        mailbox.turnGeneration += 1;
        if (mailbox.activeWakeId === null || mailbox.turnEnded) return;
        mailbox.turnEnded = true;
        // With no timer a poll is in flight, and it schedules the next one. A second poll would race its claim.
        if (mailbox.timer === null) return;
        clearTimeout(mailbox.timer);
        void poll();
      },
      async checkTurnEndHint(event, turnCtx) {
        if (event.outcome !== 'completed') return;
        if (!Array.isArray(event.toolResults) || event.toolResults.length === 0) return;
        if (mailbox.stopped || state.mailbox !== mailbox || !isActive(state, turnCtx)) return;
        if (!state.agentRunning || mailbox.turnEnded || turnCtx.signal?.aborted) return;
        const startTurn = mailbox.turnGeneration;
        const response = await mailboxClientRequestAsync(
          process.env,
          key,
          { op: 'list_inbox', cursor: mailbox.hintCursor, limit: PI_MAILBOX_HINT_LIMIT },
          { timeoutMs: hintTimeoutMs },
        );
        const live = !mailbox.stopped && state.mailbox === mailbox && isActive(state, turnCtx);
        if (!live || !state.agentRunning || mailbox.turnEnded || mailbox.turnGeneration !== startTurn || turnCtx.signal?.aborted) return;
        if (!response.ok) return;
        const parsed = parseMailboxInboxResult(response.result);
        if (parsed === null || parsed.messages.length === 0 || parsed.cursor <= mailbox.hintCursor) return;
        const content = formatMailboxInboxDelta(parsed.messages, parsed.hasMore);
        if (content === null || typeof pi.sendMessage !== 'function') return;
        try {
          // Omit triggerTurn: Pi bypasses the steering queue when triggerTurn is false.
          pi.sendMessage(
            { customType: 'repo-harness', content, display: false },
            { deliverAs: 'steer' },
          );
          mailbox.hintCursor = parsed.cursor;
        } catch { /* A failed hint stays silent and leaves the message for the normal wake. */ }
      },
    };
    state.mailbox = mailbox;
    let turnEndFailures = 0;
    const schedule = (delay: number) => {
      if (mailbox.stopped && !mailbox.turnEnded) return;
      mailbox.timer = setTimeout(() => { void poll(); }, delay);
      mailbox.timer.unref?.();
    };
    const poll = async () => {
      mailbox.timer = null;
      if (mailbox.turnEnded) {
        // The wake holds the execution slot until the service acknowledges this report, so a claim before that is useless.
        const response = await mailboxClientRequestAsync(process.env, key, {
          op: 'report_wake_turn_end', wake_id: mailbox.activeWakeId,
        });
        if (!response.ok && !mailboxRefused(response.error)) {
          turnEndFailures += 1;
          schedule(wakeRetryDelayMs(turnEndFailures));
          return;
        }
        turnEndFailures = 0;
        mailbox.activeWakeId = null;
        mailbox.turnEnded = false;
      }
      if (mailbox.stopped || state.mailbox !== mailbox || !isActive(state, ctx)) return;
      if (state.agentRunning) {
        schedule(pollMs);
        return;
      }
      const response = await mailboxClientRequestAsync(process.env, key, { op: 'claim_wake' });
      const live = !mailbox.stopped && state.mailbox === mailbox && isActive(state, ctx);
      if (response.ok && response.result !== null && typeof response.result === 'object' && !Array.isArray(response.result)) {
        const record = response.result as Record<string, unknown>;
        const wakeId = typeof record.wake_id === 'string' && record.wake_id.length > 0 ? record.wake_id : null;
        if (wakeId !== null) {
          // A user turn can start, or this session can stop, while the claim is in flight. The claim already marked
          // the wake submitting and holds its slot, so report the unused wake as failed. The Supervisor then offers it again.
          let outcome: 'submitted' | 'failed' = 'failed';
          if (live && !state.agentRunning) {
            try {
              if (typeof pi.sendMessage !== 'function') throw new Error('send_message_unavailable');
              state.agentRunning = true;
              mailbox.activeWakeId = wakeId;
              pi.sendMessage(
                { customType: 'repo-harness', content: MAILBOX_WAKE_MESSAGE, display: false },
                { triggerTurn: true, deliverAs: 'followUp' },
              );
              outcome = 'submitted';
            } catch {
              state.agentRunning = false;
              mailbox.activeWakeId = null;
            }
          }
          await mailboxClientRequestAsync(process.env, key, {
            op: 'report_wake_submission', wake_id: wakeId, outcome,
          });
        }
      }
      if (live) schedule(mailbox.turnEnded ? 0 : pollMs);
    };
    schedule(0);
  };

  pi.on('session_start', async (event, ctx) => {
    current?.bridge.close();
    stopMailboxWake(current);
    const state: Session = {
      id: ctx.sessionManager.getSessionId(), bridge: options.bridge?.() ?? new PiHookBridge(),
      repoRoot: null,
      capability: { state: 'inactive' }, start: Promise.resolve(null), contextDelivered: false,
      stopBlocked: false, stopSettled: false, runId: null, calls: new Map(),
      prunedBytes: 0, prunedCount: 0, pruneBatches: 0, prunedPlaceholders: new Map(),
      agentRunning: false, mailbox: null,
    };
    current = state;
    startMailboxWake(state, ctx, active);
    const repoProbe = probeRepoOptIn(ctx.cwd);
    if (repoProbe.status !== 'opted-in') {
      state.capability = repoProbe.status === 'unknown' ? { state: 'unknown', code: REPO_PROBE_FAILED } : { state: 'inactive' };
      return;
    }
    state.repoRoot = repoProbe.repoRoot;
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

  pi.on('before_agent_start', async (event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx)) return;
    // Mailbox polling runs without repository opt-in, so every user turn must hold off a wake.
    state.agentRunning = true;
    if (state.capability.state === 'inactive') return;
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
      const notice = await call(state, ctx, 'UserPromptSubmit', 'inbox', event.messageType === 'user' ? { prompt: event.prompt } : {});
      if (notice.additional_context) texts.push(notice.additional_context);
    } catch { /* Advisory delivery cannot admit a tool. Tool guards run separately. */ }
    if (!active(state, ctx) || state.runId !== runId) return;
    if (texts.length) return { message: { customType: 'repo-harness', content: texts.join('\n\n'), display: false } };
  });

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName === 'ask_user_question') {
      return guardQuestionCall(current, ctx, event.toolCallId, event.parentToolCallId, active, call);
    }
    if (event.toolName === 'grep' || event.toolName === 'find') {
      const state = current;
      if (state && active(state, ctx) && state.capability.state === 'ready') {
        const denial = reviewToolSearchDenial(state, ctx, (event.input ?? {}) as Record<string, unknown>);
        if (denial) return denial;
      }
      return;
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

  pi.on('turn_end', async (event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx) || !state.mailbox) return;
    await state.mailbox.checkTurnEndHint(event, ctx);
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
      if (!active(state, ctx)) return;
      state.stopSettled = true;
      if (output.decision === 'block') {
        state.stopBlocked = true;
        const content = (output.diagnostics || output.reason).trimEnd();
        return {
          entries: [...event.entries, { type: 'custom_message' as const, customType: 'repo-harness', content, display: false }],
          continue: true,
        };
      }
      const advisory = output.exit_code === 0 ? output.additional_context?.trimEnd() : undefined;
      if (advisory) {
        return {
          entries: [...event.entries, { type: 'custom_message' as const, customType: 'repo-harness', content: advisory, display: false }],
        };
      }
    } catch { /* Stop is advisory. Never retry an uncertain effect. */ }
  });

  pi.on('agent_settled', async (event, ctx) => {
    const state = current;
    if (!state || !active(state, ctx)) return;
    state.agentRunning = false;
    state.mailbox?.observeTurnEnd();
    if (state.capability.state !== 'ready') return;
    if (state.stopSettled && !event.aborted) {
      state.stopSettled = false;
      return;
    }
    state.stopSettled = false;
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      const output = await call(state, ctx, 'Stop', 'default', {
        aborted: event.aborted,
        ...(sessionFile ? { transcript_path: sessionFile } : {}),
      });
      if (!active(state, ctx)) return;
      const advisory = output.exit_code === 0 ? output.additional_context?.trimEnd() : undefined;
      if (advisory && typeof pi.sendMessage === 'function') {
        pi.sendMessage({ customType: 'repo-harness', content: advisory, display: false }, { triggerTurn: false });
      }
    }
    catch { /* Stop is advisory. Never retry an uncertain effect. */ }
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (current && active(current, ctx)) {
      stopMailboxWake(current);
      current.bridge.close();
      current = undefined;
    }
  });

  if (typeof pi.on === 'function') {
    const pruneHandler = (event: { readonly messages?: readonly PiContextMessage[] }, ctx: ExtensionContext): ContextEventResult | undefined => {
      const state = current;
      if (!state || !active(state, ctx) || state.capability.state !== 'ready') return;
      if (!event || !Array.isArray(event.messages)) return;
      return applyContextBatchPruning(event.messages, state);
    };
    let registered = false;
    if (sdkSupportsContextWithSystem()) {
      try {
        pi.on('context_with_system', pruneHandler);
        registered = true;
      } catch {
        // Fall through to the plain context hook when the host API rejects context_with_system.
      }
    }
    if (!registered) {
      try {
        pi.on('context', pruneHandler);
      } catch {
        // Skip batch pruning cleanly when the host Pi runtime lacks both context hooks.
      }
    }
  }
}

export default function repoHarnessPi(pi: ExtensionAPI): void { registerPiHooks(pi); }
