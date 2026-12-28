/**
 * The one Desktop contract of a repository conversation: the current
 * orchestrator thread and its worker threads. The Operator service projects a
 * parsed session log, or pane text, to this shape; the Desktop decodes it. Raw
 * log values, tool input, tool results, thinking text, paths and links never
 * enter it.
 */
import { decodeReaders } from '../evidence/decode-readers';
import { isRecord } from '../evidence/is-record';
import { sha256Hex } from '../evidence/sha256';
import { SESSION_LOG_HOSTS, type SessionLogHost, type SessionLogMessage, type SessionLogPart } from '../review/session-log';
import {
  cut, isPublicConversationText, maskPrivateLiterals, privateLiterals, publicConversationField, WITHHELD_LINE, withholdWrappedLines,
  type PublicFieldResult,
} from './conversation-text';

export const OPERATOR_CONVERSATION_PROTOCOL = 2 as const;
export const OPERATOR_CONVERSATION_KIND = 'operator_conversation' as const;

export const CONVERSATION_MAX_BYTES = 1024 * 1024;
export const CONVERSATION_MAX_WORKERS = 32;
export const CONVERSATION_MAX_MESSAGES = 200;
export const CONVERSATION_MAX_PARTS = 64;
export const CONVERSATION_MAX_TEXT_CHARS = 12_000;
export const CONVERSATION_MAX_IMAGE_CHARS = 256 * 1024;
export const CONVERSATION_MAX_ACTIVITY = 8;
export const CONVERSATION_MAX_PLAN_STEPS = 20;
export const CONVERSATION_MAX_ADVISORIES = 50;
const MAX_PLAN_STEP_CHARS = 160;
const MAX_ADVISORY_MODEL_CHARS = 128;
const MAX_ADVISORY_PATH_CHARS = 256;
const MAX_ADVISORY_INVARIANT_CHARS = 160;
const MAX_ADVISORY_TEXT_CHARS = 200;

export const CONVERSATION_ADVISORY_KINDS = ['warning', 'counterexample'] as const;
export type ConversationAdvisoryKind = typeof CONVERSATION_ADVISORY_KINDS[number];
export const CONVERSATION_ADVISORY_APPLICABILITIES = ['current', 'superseded', 'expired'] as const;
export type ConversationAdvisoryApplicability = typeof CONVERSATION_ADVISORY_APPLICABILITIES[number];
export const CONVERSATION_ADVISORY_DELIVERIES = ['pending', 'emitted', 'acknowledged'] as const;
export type ConversationAdvisoryDelivery = typeof CONVERSATION_ADVISORY_DELIVERIES[number];
export const CONVERSATION_ADVISORY_DISPOSITIONS = ['open', 'accepted', 'dismissed'] as const;
export type ConversationAdvisoryDisposition = typeof CONVERSATION_ADVISORY_DISPOSITIONS[number];

export interface ConversationAdvisoryItemV1 {
  readonly advisory_id: string;
  readonly observer_model: string;
  readonly kind: ConversationAdvisoryKind;
  readonly path: string;
  readonly content_digest_short: string;
  readonly invariant: string;
  readonly trigger: string;
  readonly observed: string;
  readonly applicability: ConversationAdvisoryApplicability;
  readonly delivery: ConversationAdvisoryDelivery;
  readonly disposition: ConversationAdvisoryDisposition;
  readonly created_at: string;
}

export interface ConversationAdvisoryMetricsV1 {
  readonly total: number;
  readonly emitted: number;
  readonly acknowledged: number;
  readonly accepted: number;
  readonly superseded_before_delivery: number;
  readonly expired_before_delivery: number;
}

export type ConversationHost = SessionLogHost;

export type ConversationLogMessage = Pick<SessionLogMessage, 'kind' | 'role' | 'parts'> & {
  /** When the host wrote the row, in epoch milliseconds. It only orders the entries and never crosses. */
  readonly at: number | null;
};

export interface ConversationLog {
  readonly host: SessionLogHost;
  /** In file order, keyed by the one-based byte position of each retained row. */
  readonly entries: ReadonlyMap<number, ConversationLogMessage>;
  readonly source_truncated: boolean;
}

export const CONVERSATION_UNAVAILABLE_REASONS = ['session_unbound', 'source_unavailable', 'source_too_large'] as const;
export type ConversationUnavailableReason = typeof CONVERSATION_UNAVAILABLE_REASONS[number];

export type ConversationAvailabilityV1 =
  | { readonly state: 'available'; readonly source: 'log' | 'pane' }
  | { readonly state: 'unavailable'; readonly reason: ConversationUnavailableReason };

const TOOL_SUMMARIES = ['read', 'search', 'edit', 'run', 'web', 'agent', 'plan', 'message', 'other'] as const;
export type ConversationToolSummary = typeof TOOL_SUMMARIES[number];

const IMAGE_PLACEHOLDER_REASONS = ['remote', 'unsupported', 'too_large'] as const;
const OMITTED_REASONS = ['sensitive', 'too_large'] as const;
const PLAN_STATUSES = ['pending', 'in_progress', 'completed'] as const;
const ROLES = ['user', 'assistant', 'terminal'] as const;

export type ConversationPartV1 =
  | { readonly kind: 'text'; readonly text: string; readonly truncated: boolean }
  /** The log records thinking. Its text can be private reasoning, so it never crosses. */
  | { readonly kind: 'thinking'; readonly status: 'recorded' }
  | { readonly kind: 'tool_call'; readonly name: string; readonly summary: ConversationToolSummary }
  | { readonly kind: 'image'; readonly media_type: 'image/png'; readonly data: string }
  | { readonly kind: 'image_placeholder'; readonly reason: typeof IMAGE_PLACEHOLDER_REASONS[number] }
  | {
    readonly kind: 'code_change';
    readonly tool: string;
    /** The base name only. */
    readonly file: string | null;
    /** Lines with a `+`, `-` or space prefix; null with both counts when the log part records no change body. */
    readonly diff: string | null;
    readonly additions: number | null;
    readonly deletions: number | null;
    readonly truncated: boolean;
  }
  | { readonly kind: 'omitted'; readonly reason: typeof OMITTED_REASONS[number] };

export interface ConversationSpokenMessageV1 {
  /** `m<number>` identifies the source entry under one thread binding. */
  readonly id: string;
  /** `terminal` is pane text: its speaker is unknown. */
  readonly role: typeof ROLES[number];
  readonly parts: readonly ConversationPartV1[];
}

/** The public name of one mailbox thread. */
export interface ConversationThreadRefV1 {
  readonly thread_id: string;
  readonly issue: number | null;
}

/** A worker reported to the orchestrator. The mailbox record names the thread; the text of the report does not cross. */
export interface ConversationReportV1 extends ConversationThreadRefV1 {
  /** Opaque and stable for one mailbox message. */
  readonly id: string;
  readonly role: 'report';
}

export type ConversationMessageV1 = ConversationSpokenMessageV1 | ConversationReportV1;

/** One worker report and the time of its mailbox record, in epoch milliseconds. */
export interface ConversationReportRecord {
  readonly at: number;
  readonly report: ConversationReportV1;
}

/** One recorded tool use. It states no progress, result or decision. */
export interface ConversationActivityV1 {
  readonly message_id: string;
  readonly tool: string;
  readonly summary: ConversationToolSummary;
  readonly file: string | null;
}

/** The newest plan record that the host's own plan tool wrote. */
export interface ConversationPlanV1 {
  readonly message_id: string;
  readonly steps: readonly { readonly text: string; readonly status: typeof PLAN_STATUSES[number] }[];
  readonly omitted_steps: number;
}

export interface ConversationProjectionV1 {
  readonly messages: readonly ConversationMessageV1[];
  /** The log window excluded earlier bytes. The number of messages there is unknown. */
  readonly source_truncated: boolean;
  /** Known user, assistant and report entries that the page limits left out. */
  readonly omitted_messages: number;
  readonly activity: readonly ConversationActivityV1[];
  readonly plan: ConversationPlanV1 | null;
}

export interface ConversationThreadV1 extends ConversationProjectionV1, ConversationThreadRefV1 {
  readonly binding: string;
  /** `conversationSeatRef` of the terminal that runs the thread. Null: no terminal is bound. */
  readonly seat_ref: string | null;
  readonly host: ConversationHost;
  readonly availability: ConversationAvailabilityV1;
  /** Read-only shadow advisories for a worker thread. Orchestrator threads carry `[]`. */
  readonly advisories: readonly ConversationAdvisoryItemV1[];
  /** Shadow advisory metrics for a worker thread. Orchestrator threads carry `null`. */
  readonly advisory_metrics: ConversationAdvisoryMetricsV1 | null;
}

export interface OperatorConversationV1 {
  readonly protocol: typeof OPERATOR_CONVERSATION_PROTOCOL;
  readonly kind: typeof OPERATOR_CONVERSATION_KIND;
  /** The public registry id, never the numeric GitHub id. */
  readonly repository_id: string;
  readonly orchestrator: ConversationThreadV1 | null;
  readonly workers: readonly ConversationThreadV1[];
}

/** The text is fixed: an error never quotes the refused payload. */
export class OperatorConversationInvalidError extends Error {
  constructor() { super('operator conversation is invalid'); this.name = 'OperatorConversationInvalidError'; }
}

function invalid(): never {
  throw new OperatorConversationInvalidError();
}

const REPOSITORY_ID = /^repo_[0-9a-f]{16}$/u;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
const FILE_NAME = /^[^/\\\p{Cc}]{1,128}$/u;
const ADVISORY_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const ADVISORY_MODEL = /^[A-Za-z0-9._:/+-]{1,128}$/u;
const ADVISORY_DIGEST_SHORT = /^[0-9a-f]{12}$/u;
const ADVISORY_CONTROL = /[\x00-\x1f\x7f]/gu;
const ADVISORY_UNSAFE_SINGLE_LINE = /[\r\n\t\x00-\x1f\x7f]/u;
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const PNG_BASE64 = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u;
const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** True when `path` is a safe repo-relative path without traversal or control characters. */
export function isSafeAdvisoryPath(path: string): boolean {
  return path !== '' && path.length <= MAX_ADVISORY_PATH_CHARS && !path.startsWith('/') && !path.includes('\\')
    && !ADVISORY_UNSAFE_SINGLE_LINE.test(path) && path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Sanitize one advisory text field into a single-line public string bounded by `maxChars`.
 * Falls back to `[withheld]` when redaction or truncation leaves no safe public text.
 */
export function projectConversationAdvisoryText(
  value: string,
  maxChars: number,
  privateValues: readonly string[] = [],
): string {
  const single = value
    .replace(/```+/gu, ' ')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(ADVISORY_CONTROL, ' ')
    .replace(/(?:^|\s)#{1,6}\s+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (single === '') return WITHHELD_LINE;
  const field = publicConversationField(single, maxChars, privateLiterals(privateValues));
  if (!field.ok || field.text.trim() === '') return WITHHELD_LINE;
  return field.text;
}

/** Project one advisory's repo-relative path, hiding credential paths and private literals. */
export function projectConversationAdvisoryPath(path: string, privateValues: readonly string[] = []): string {
  const literals = privateLiterals(privateValues);
  if (isCredentialFile(path) || !isPublicName(path, literals)) return '[private path]';
  return path;
}

// ---------------------------------------------------------------------------
// Identity

/** Opaque and stable for one mailbox thread. */
export function conversationThreadId(repositoryId: string, mailboxThreadId: string): string {
  return `thread_${sha256Hex(JSON.stringify(['thread', repositoryId, mailboxThreadId])).slice(0, 32)}`;
}

/** `issue:<n>` and `issue:<n>:<qualifier>` name an issue. The thread of a pull request names none. */
export function conversationThreadRef(repositoryId: string, mailboxThreadId: string): ConversationThreadRefV1 {
  const issue = /^issue:([1-9]\d*)(?::|$)/u.exec(mailboxThreadId);
  return { thread_id: conversationThreadId(repositoryId, mailboxThreadId), issue: issue ? Number(issue[1]) : null };
}

/** `thread_id` is the mailbox thread of the sender. */
export function conversationReport(
  repositoryId: string, record: { readonly message_id: string; readonly thread_id: string; readonly at: number },
): ConversationReportRecord {
  const id = `report_${sha256Hex(JSON.stringify(['report', repositoryId, record.message_id])).slice(0, 32)}`;
  return { at: record.at, report: { id, role: 'report', ...conversationThreadRef(repositoryId, record.thread_id) } };
}

/**
 * Opaque. The Desktop makes the same value from the address of a board seat, so each thread finds its own terminal.
 * An issue number cannot: more than one worker can have the same issue.
 */
export function conversationSeatRef(repositoryId: string, address: string): string {
  return `seat_${sha256Hex(JSON.stringify(['seat', repositoryId, address])).slice(0, 32)}`;
}

/** Opaque. `registration` is the service's revision of the repository registration. */
export function conversationBinding(input: {
  readonly repository_id: string;
  readonly registration: string;
  readonly assignment_id: string;
  readonly session_id: string | null;
}): string {
  return `binding_${sha256Hex(JSON.stringify(['binding', input.repository_id, input.registration, input.assignment_id, input.session_id]))}`;
}

// ---------------------------------------------------------------------------
// Projection

const TOOL_KINDS: Readonly<Record<string, ConversationToolSummary>> = {
  read: 'read', view_file: 'read', list_dir: 'read', view_image: 'read', ls: 'read',
  grep: 'search', glob: 'search', find: 'search', grep_search: 'search', toolsearch: 'search',
  edit: 'edit', write: 'edit', multiedit: 'edit', notebookedit: 'edit', apply_patch: 'edit', write_file: 'edit', edit_file: 'edit',
  bash: 'run', shell: 'run', exec_command: 'run', write_stdin: 'run', run_command: 'run',
  webfetch: 'web', websearch: 'web', web_search: 'web',
  task: 'agent', agent: 'agent', spawn_agent: 'agent', invoke_subagent: 'agent',
  todowrite: 'plan', update_plan: 'plan', taskcreate: 'plan', taskupdate: 'plan', tasklist: 'plan', taskget: 'plan',
  sendmessage: 'message', send_message: 'message',
};

/** A name crosses complete or not at all. */
const isPublicName = (name: string, literals: readonly string[]): boolean =>
  isPublicConversationText(name) && maskPrivateLiterals(name, literals) === name;

function toolOf(name: string, literals: readonly string[]): { readonly name: string; readonly summary: ConversationToolSummary } {
  const key = name.toLowerCase();
  // The fixed vocabulary names no seat or host, so a literal never hides it.
  if (TOOL_NAME.test(name) && Object.hasOwn(TOOL_KINDS, key)) return { name, summary: TOOL_KINDS[key]! };
  return { name: TOOL_NAME.test(name) && isPublicName(name, literals) ? name : 'other', summary: 'other' };
}

function fileOf(path: string | null, literals: readonly string[]): string | null {
  const name = path?.split(/[\\/]/u).at(-1) ?? '';
  return FILE_NAME.test(name) && isPublicName(name, literals) ? name : null;
}

/** A file whose whole purpose is a credential: no text filter can prove its body public. */
function isCredentialFile(path: string | null): boolean {
  const name = path?.split(/[\\/]/u).at(-1) ?? '';
  return /^\.(?:env|netrc|npmrc|pgpass)|^id_(?!.*\.pub$)|^auth\.json$|credentials|\.(?:pem|key|p12|pfx)$/iu.test(name)
    || /(?:^|[\\/])\.(?:ssh|aws|gnupg)[\\/]/iu.test(path ?? '');
}

/** Host-written input that a host stores with the user role. */
const HOST_INPUT = /^(?:<[A-Za-z]|\[rh-|# AGENTS\.md instructions|Caveat: The messages below|Base directory for this skill:|This session is being continued from a previous conversation|Stop hook feedback:)/u;
const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gu;
/** A pane line that shows an envelope of another seat or of the host. */
const PANE_ENVELOPE = /<\/?(?:hc|fb-inbox)\b|\[rh-/u;

function textPart(text: string, literals: readonly string[]): ConversationPartV1 | null {
  if (text.trim() === '') return null;
  const field = publicConversationField(text, CONVERSATION_MAX_TEXT_CHARS, literals);
  if (!field.ok) return { kind: 'omitted', reason: field.reason };
  return field.text.trim() === '' ? null : { kind: 'text', text: field.text, truncated: field.truncated };
}

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';
const PNG_CHUNKS: readonly string[] = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];
/** A small file can decode to many pixels; the renderer holds four bytes for each. */
const PNG_MAX_PIXELS = 16 * 1024 * 1024;

/** Rebuild a PNG from its pixel chunks, so text, EXIF, animation and trailing bytes do not cross. Null: not a complete PNG. */
function inertPng(data: string): string | null {
  if (!PNG_BASE64.test(data) || data.length % 4 !== 0) return null;
  const bytes = atob(data);
  const uint32 = (at: number) => [0, 1, 2, 3].reduce((sum, index) => sum * 256 + bytes.charCodeAt(at + index), 0);
  if (!bytes.startsWith(PNG_SIGNATURE)) return null;
  let out = PNG_SIGNATURE, pixels = false;
  for (let at = PNG_SIGNATURE.length; at + 12 <= bytes.length;) {
    const end = at + 12 + uint32(at), type = bytes.slice(at + 4, at + 8);
    if (end > bytes.length || (type === 'IHDR') !== (at === PNG_SIGNATURE.length)) return null;
    if (type === 'IHDR') {
      const pixelCount = uint32(at + 8) * uint32(at + 12);
      if (pixelCount === 0 || pixelCount > PNG_MAX_PIXELS) return null;
    }
    if (PNG_CHUNKS.includes(type)) out += bytes.slice(at, end);
    if (type === 'IDAT') pixels = true;
    if (type === 'IEND') return pixels ? btoa(out) : null;
    at = end;
  }
  return null;
}

function imagePart(part: Extract<SessionLogPart, { kind: 'image' }>): ConversationPartV1 {
  const placeholder = (reason: typeof IMAGE_PLACEHOLDER_REASONS[number]): ConversationPartV1 => ({ kind: 'image_placeholder', reason });
  const inline = 'data:image/png;base64,';
  if (part.url !== null && /^https?:/iu.test(part.url)) return placeholder('remote');
  const data = part.url === null ? (part.mediaType === 'image/png' ? part.data : null)
    : part.url.startsWith(inline) ? part.url.slice(inline.length) : null;
  if (data === null) return placeholder('unsupported');
  if (data.length > CONVERSATION_MAX_IMAGE_CHARS) return placeholder('too_large');
  const png = inertPng(data);
  return png === null ? placeholder('unsupported') : { kind: 'image', media_type: 'image/png', data: png };
}

interface FileChange {
  readonly path: string | null;
  readonly movedFrom?: string;
  readonly lines: readonly string[] | null;
}

const linesOf = (text: string): string[] => {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

/** The files of one Codex `apply_patch` text. */
function patchChanges(patch: string): FileChange[] {
  const files: { path: string; movedFrom?: string; lines: string[] }[] = [];
  let canMove = false;
  for (const line of linesOf(patch)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(line);
    const move = /^\*\*\* Move to: (.+)$/u.exec(line);
    const file = files.at(-1);
    if (header) files.push({ path: header[2]!.trim(), lines: [] });
    else if (file && move && canMove) {
      file.movedFrom = file.path;
      file.path = move[1]!.trim();
    } else if (file && line !== '*** End Patch' && line !== '*** End of File') file.lines.push(line);
    canMove = header?.[1] === 'Update';
  }
  return files.length > 0 ? files : [{ path: null, lines: null }];
}

function replacementLines(before: string | null, after: string | null): string[] | null {
  if (before === null && after === null) return null;
  const old = linesOf(before ?? ''), next = linesOf(after ?? '');
  let head = 0, tail = 0;
  while (head < old.length && head < next.length && old[head] === next[head]) head += 1;
  while (tail < old.length - head && tail < next.length - head && old.at(-1 - tail) === next.at(-1 - tail)) tail += 1;
  return [
    ...old.slice(0, head).map(line => ` ${line}`),
    ...old.slice(head, old.length - tail).map(line => `-${line}`),
    ...next.slice(head, next.length - tail).map(line => `+${line}`),
    ...old.slice(old.length - tail).map(line => ` ${line}`),
  ];
}

/** Marks change indentation. Filter each complete side and require both readings of a context line to agree. */
function filterDiffSides(lines: readonly string[], literals: readonly string[]): PublicFieldResult {
  const unsafe = { ok: false, reason: 'sensitive' } as const;
  const rows: { mark: string; text: string; shown?: string }[] = [];
  for (const raw of lines) {
    // `apply_patch` accepts an empty context line without its space.
    const line = raw === '' ? ' ' : raw;
    const mark = /^(?:[-+ ]|@@(?: |$))/u.exec(line)?.[0];
    if (!mark) return unsafe;
    rows.push({ mark, text: line.slice(mark.length) });
  }
  // A hunk heading can contain source text, but it must not interrupt a multiline value in the body.
  const sides = ['+', '-'].flatMap(skip => {
    const side = rows.filter(row => row.mark !== skip && row.mark !== '@@');
    const body = side.filter(row => row.mark !== '@@ ');
    return body.length === side.length ? [side] : [body, side];
  });
  for (const side of sides) {
    if (side.length === 0) continue;
    // Keep the raw field limit. The display limit applies only after we restore the marks.
    const field = publicConversationField(side.map(row => row.text).join('\n'), Infinity, literals);
    if (!field.ok) return field;
    const filtered = field.text.split('\n');
    if (field.truncated || filtered.length !== side.length) return unsafe;
    for (const [index, row] of side.entries()) {
      if (row.shown !== undefined && row.shown !== filtered[index]) return unsafe;
      row.shown = filtered[index];
    }
  }
  const text = rows.map(row => row.mark === '@@' ? row.mark : row.mark + row.shown).join('\n');
  return { ok: true, text, truncated: false };
}

function isPublicDiff(diff: string): boolean {
  const field = filterDiffSides(diff.split('\n'), []);
  return field.ok && field.text === diff;
}

function codeParts(part: Extract<SessionLogPart, { kind: 'code_change' }>, literals: readonly string[]): ConversationPartV1[] {
  const changes: FileChange[] = part.patch === null
    ? [{ path: part.path, lines: replacementLines(part.before, part.after) }] : patchChanges(part.patch);
  const tool = toolOf(part.tool, literals).name;
  return changes.map((change): ConversationPartV1 => {
    const paths = change.movedFrom === undefined ? [change.path] : [change.movedFrom, change.path];
    if (paths.some(path => isCredentialFile(path) || (change.lines !== null && !path?.trim()))) {
      return { kind: 'omitted', reason: 'sensitive' };
    }
    const base = { kind: 'code_change', tool, file: fileOf(change.path, literals) } as const;
    if (change.lines === null) return { ...base, diff: null, additions: null, deletions: null, truncated: false };
    const sides = filterDiffSides(change.lines, literals);
    if (!sides.ok) return { kind: 'omitted', reason: sides.reason };
    // The filter already read each side. Read with its mark, a line such as `+@media` looks like an account.
    const diff = cut(sides.text, CONVERSATION_MAX_TEXT_CHARS);
    if (diff === null) return { kind: 'omitted', reason: 'too_large' };
    const truncated = diff.length < sides.text.length;
    if (truncated && !isPublicDiff(diff)) return { kind: 'omitted', reason: 'sensitive' };
    const count = (mark: string) => change.lines!.filter(line => line.startsWith(mark)).length;
    return { ...base, diff, additions: count('+'), deletions: count('-'), truncated };
  });
}

/** Undefined: the call is not a plan record. Null: it is one, and it does not decode. */
function planOf(part: SessionLogPart, messageId: string, literals: readonly string[]): ConversationPlanV1 | null | undefined {
  if (part.kind !== 'tool_call' || (part.name !== 'update_plan' && part.name !== 'TodoWrite')) return undefined;
  let input = part.input;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return null; }
  }
  if (!isRecord(input)) return null;
  const rows = part.name === 'update_plan' ? input.plan : input.todos;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const steps: ConversationPlanV1['steps'][number][] = [];
  for (const row of rows as unknown[]) {
    if (!isRecord(row)) return null;
    const text = part.name === 'update_plan' ? row.step : row.content;
    const status = PLAN_STATUSES.find(value => value === row.status);
    if (typeof text !== 'string' || status === undefined) return null;
    if (steps.length === CONVERSATION_MAX_PLAN_STEPS) continue;
    const field = publicConversationField(text.replace(/\s+/gu, ' ').trim(), MAX_PLAN_STEP_CHARS, literals);
    steps.push({ text: field.ok && field.text !== '' ? field.text : '[withheld]', status });
  }
  return { message_id: messageId, steps, omitted_steps: rows.length - steps.length };
}

/** The bytes that one thread can use: half of the page for the orchestrator, the other half for all workers. */
export function conversationThreadBytes(role: 'orchestrator' | 'worker', workers: number): number {
  const half = (CONVERSATION_MAX_BYTES - 1024) / 2;
  return Math.floor(role === 'orchestrator' ? half : half / Math.max(1, workers));
}

/** Keep the newest messages that fit. The newest message stays, without its parts when it alone is too large. */
function fit<T extends ConversationProjectionV1>(thread: T, maxBytes: number): T {
  const kept: ConversationMessageV1[] = [];
  let left = maxBytes - bytesOf({ ...thread, messages: [] });
  for (const message of [...thread.messages].reverse()) {
    let shown = message, size = bytesOf(shown) + 1;
    if (size > left && kept.length === 0 && message.role !== 'report') {
      shown = { ...message, parts: [{ kind: 'omitted', reason: 'too_large' }] };
      size = bytesOf(shown) + 1;
    }
    if (size > left) break;
    kept.push(shown);
    left -= size;
  }
  return { ...thread, messages: kept.reverse(), omitted_messages: thread.omitted_messages + thread.messages.length - kept.length };
}

/** Trim oldest advisories only when a worker's advisory list exceeds its byte budget; metrics remain exact. */
function fitThread(thread: ConversationThreadV1, maxBytes: number): ConversationThreadV1 {
  let advisories = thread.advisories;
  while (advisories.length > 0 && bytesOf({ ...thread, advisories, messages: [] }) > maxBytes) {
    let oldest = 0;
    let oldestAt = Date.parse(advisories[0]!.created_at);
    for (let index = 1; index < advisories.length; index++) {
      const at = Date.parse(advisories[index]!.created_at);
      if (at < oldestAt) {
        oldest = index;
        oldestAt = at;
      }
    }
    advisories = advisories.filter((_, index) => index !== oldest);
  }
  return fit(advisories === thread.advisories ? thread : { ...thread, advisories }, maxBytes);
}

/** User text without its host reminders, or null when the host wrote the input. */
function shownText(entry: ConversationLogMessage, text: string): string | null {
  if (entry.role !== 'user') return text;
  const shown = text.replace(REMINDER, '').trimStart();
  return HOST_INPUT.test(shown) ? null : shown;
}

/** Whether `messageParts` can return a part, decided without the text filter so an older message stays cheap. */
function hasMessageParts(entry: ConversationLogMessage): boolean {
  return entry.parts.some(part => {
    switch (part.kind) {
      case 'text': return shownText(entry, part.text)?.trim() ? true : false;
      case 'code_change': return part.patch === null || patchChanges(part.patch).length > 0;
      case 'unknown': return false;
      default: return true;
    }
  });
}

function messageParts(entry: ConversationLogMessage, literals: readonly string[]): ConversationPartV1[] {
  const parts = entry.parts.flatMap((part): readonly (ConversationPartV1 | null)[] => {
    switch (part.kind) {
      case 'text': {
        const text = shownText(entry, part.text);
        return text === null ? [] : [textPart(text, literals)];
      }
      case 'thinking': return [{ kind: 'thinking', status: 'recorded' }];
      case 'tool_call': return [{ kind: 'tool_call', ...toolOf(part.name, literals) }];
      case 'image': return [imagePart(part)];
      case 'code_change': return codeParts(part, literals);
      case 'unknown': return [];
    }
  }).filter(part => part !== null);
  return parts.length <= CONVERSATION_MAX_PARTS ? parts
    : [...parts.slice(0, CONVERSATION_MAX_PARTS - 1), { kind: 'omitted', reason: 'too_large' }];
}

function messageActivity(entry: ConversationLogMessage, message_id: string, literals: readonly string[]): ConversationActivityV1[] {
  return entry.parts.flatMap((part): ConversationActivityV1[] => {
    if (part.kind === 'tool_call') {
      const tool = toolOf(part.name, literals);
      return [{ message_id, tool: tool.name, summary: tool.summary, file: null }];
    }
    if (part.kind !== 'code_change') return [];
    const paths = part.patch === null ? [part.path] : patchChanges(part.patch).map(change => change.path);
    return paths.map(path => ({ message_id, tool: toolOf(part.tool, literals).name, summary: 'edit', file: fileOf(path, literals) }));
  });
}

/**
 * Project one source to display messages. Tool results, system entries,
 * unmapped records and host-written input do not cross. `privateValues` are
 * nonsecret literals to mask, such as the current native ids and the home and
 * repository root; a caller never collects secrets for it. Pass the
 * `conversationThreadBytes` of the thread as `maxBytes`, so older messages
 * skip the text filter.
 *
 * No host log holds a report as a message: the wake and the inbox lines are
 * host-written input, and the body is a tool result. So each of `reports` is an
 * entry of its own, after the last log entry that is not newer. A log with an
 * untimed entry, and a pane, give a report no place and show none.
 */
export function projectConversationMessages(
  input: { readonly source: 'log'; readonly log: ConversationLog } | { readonly source: 'pane'; readonly text: string },
  privateValues: readonly string[] = [],
  maxBytes: number = conversationThreadBytes('orchestrator', 0),
  reports: readonly ConversationReportRecord[] = [],
): ConversationProjectionV1 {
  const literals = privateLiterals(privateValues);
  if (input.source === 'pane') {
    const shown = input.text.replace(REMINDER, '').split('\n').filter(line => !PANE_ENVELOPE.test(line)).join('\n');
    const part = textPart(shown, literals);
    const shownPart = part?.kind === 'text' ? { ...part, text: withholdWrappedLines(part.text) } : part;
    const messages: ConversationMessageV1[] = shownPart === null ? [] : [{ id: 'm0', role: 'terminal', parts: [shownPart] }];
    return fit({ messages, source_truncated: false, omitted_messages: 0, activity: [], plan: null }, maxBytes);
  }
  const messages: ConversationMessageV1[] = [];
  const activity: ConversationActivityV1[] = [];
  let plan: ConversationPlanV1 | null | undefined, omitted = 0, bytes = 0;
  const full = () => messages.length === CONVERSATION_MAX_MESSAGES || bytes > maxBytes;
  const add = (message: ConversationMessageV1) => {
    messages.unshift(message);
    bytes += bytesOf(message);
  };
  const timed = [...input.log.entries.values()].every(entry => entry.at !== null);
  const waiting = timed ? [...reports].sort((a, b) => a.at - b.at) : [];
  /** Add the reports that are not older than `at`, newest first. */
  const addReports = (at: number) => {
    while (waiting.length > 0 && waiting.at(-1)!.at >= at) {
      const { report } = waiting.pop()!;
      if (full()) omitted += 1;
      else add(report);
    }
  };
  // Newest first: a long log runs the text filter only on the messages that the page can show.
  for (const [position, entry] of [...input.log.entries].reverse()) {
    if (entry.at !== null) addReports(entry.at);
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    const id = `m${position}`;
    if (activity.length < CONVERSATION_MAX_ACTIVITY) activity.unshift(...messageActivity(entry, id, literals));
    if (plan === undefined) plan = entry.parts.map(part => planOf(part, id, literals)).filter(found => found !== undefined).at(-1);
    if (full()) {
      if (hasMessageParts(entry)) omitted += 1;
      continue;
    }
    const parts = messageParts(entry, literals);
    if (parts.length === 0) continue;
    add({ id, role: entry.role, parts });
  }
  // An older report belongs to the part of a truncated log that was not read.
  if (!input.log.source_truncated) addReports(-Infinity);
  return fit({
    messages, source_truncated: input.log.source_truncated, omitted_messages: omitted,
    activity: activity.slice(-CONVERSATION_MAX_ACTIVITY), plan: plan ?? null,
  }, maxBytes);
}

/** Share the page between the threads, then prove the page with the wire decoder. */
export function buildOperatorConversation(
  input: Pick<OperatorConversationV1, 'repository_id' | 'orchestrator' | 'workers'>,
): OperatorConversationV1 {
  return decodeOperatorConversation({
    protocol: OPERATOR_CONVERSATION_PROTOCOL,
    kind: OPERATOR_CONVERSATION_KIND,
    repository_id: input.repository_id,
    orchestrator: input.orchestrator && fitThread(input.orchestrator, conversationThreadBytes('orchestrator', 0)),
    workers: input.workers.map(thread => fitThread(thread, conversationThreadBytes('worker', input.workers.length))),
  });
}

// ---------------------------------------------------------------------------
// Wire decoder

const d = decodeReaders(invalid);
const messagePosition = (value: unknown) => {
  const id = d.match(value, /^m(?:0|[1-9][0-9]{0,15})$/u, 'message id');
  return d.count(Number(id.slice(1)), 'message id');
};
const list = (value: unknown, max: number): readonly unknown[] => {
  const rows = d.array(value, 'list');
  return rows.length <= max ? rows : invalid();
};
const publicText = (value: unknown, max: number): string =>
  typeof value === 'string' && value !== '' && value.length <= max && isPublicConversationText(value) ? value : invalid();
const toolName = (value: unknown) => publicText(d.match(value, TOOL_NAME, 'tool'), 64);
const fileName = (value: unknown) => d.nullable(value, name => publicText(d.match(name, FILE_NAME, 'file'), 128));
const singleLineAdvisoryText = (value: unknown, max: number): string => {
  const text = publicText(value, max);
  if (ADVISORY_UNSAFE_SINGLE_LINE.test(text) || text.includes('```') || /^#{1,6}\s/u.test(text)) invalid();
  return text;
};

const threadId = (value: unknown) => d.match(value, /^thread_[0-9a-f]{32}$/u, 'thread id');
const checkIssue = (value: unknown): void => {
  if (value !== null && d.count(value, 'issue') === 0) invalid();
};

function checkPart(value: unknown): void {
  const kind = isRecord(value) ? value.kind : invalid();
  const fields = (...keys: string[]) => d.obj(value, ['kind', ...keys], 'part');
  switch (kind) {
    case 'text': {
      const part = fields('text', 'truncated');
      publicText(part.text, CONVERSATION_MAX_TEXT_CHARS);
      d.bool(part.truncated, 'truncated');
      return;
    }
    case 'thinking':
      d.oneOf(fields('status').status, ['recorded'], 'status');
      return;
    case 'tool_call': {
      const part = fields('name', 'summary');
      toolName(part.name);
      d.oneOf(part.summary, TOOL_SUMMARIES, 'summary');
      return;
    }
    case 'image': {
      const part = fields('media_type', 'data');
      d.oneOf(part.media_type, ['image/png'], 'media type');
      const data = d.match(part.data, PNG_BASE64, 'image');
      if (data.length > CONVERSATION_MAX_IMAGE_CHARS || data.length % 4 !== 0) invalid();
      return;
    }
    case 'image_placeholder':
      d.oneOf(fields('reason').reason, IMAGE_PLACEHOLDER_REASONS, 'reason');
      return;
    case 'code_change': {
      const part = fields('tool', 'file', 'diff', 'additions', 'deletions', 'truncated');
      toolName(part.tool);
      if (isCredentialFile(fileName(part.file))) invalid();
      const counts = [part.additions, part.deletions];
      if (part.diff === null) {
        if (counts.some(count => count !== null)) invalid();
      } else {
        if (typeof part.diff !== 'string' || part.diff.length > CONVERSATION_MAX_TEXT_CHARS) invalid();
        if (part.diff !== '' && !isPublicDiff(part.diff)) invalid();
        counts.forEach(count => d.count(count, 'count'));
      }
      d.bool(part.truncated, 'truncated');
      return;
    }
    case 'omitted':
      d.oneOf(fields('reason').reason, OMITTED_REASONS, 'reason');
      return;
    default:
      invalid();
  }
}

function checkThread(value: unknown, worker: boolean): string {
  const thread = d.obj(value, [
    'thread_id', 'binding', 'seat_ref', 'issue', 'host', 'availability', 'messages', 'source_truncated', 'omitted_messages', 'activity', 'plan',
    'advisories', 'advisory_metrics',
  ], 'thread');
  d.match(thread.binding, /^binding_[0-9a-f]{64}$/u, 'binding');
  d.nullable(thread.seat_ref, ref => d.match(ref, /^seat_[0-9a-f]{32}$/u, 'seat ref'));
  checkIssue(thread.issue);
  if (!worker && thread.issue !== null) invalid();
  d.oneOf(thread.host, SESSION_LOG_HOSTS, 'host');
  const available = isRecord(thread.availability) && thread.availability.state === 'available';
  const availability = d.obj(thread.availability, ['state', available ? 'source' : 'reason'], 'availability');
  if (available) d.oneOf(availability.source, ['log', 'pane'], 'source');
  else {
    d.oneOf(availability.state, ['unavailable'], 'state');
    d.oneOf(availability.reason, CONVERSATION_UNAVAILABLE_REASONS, 'reason');
  }

  const messages = list(thread.messages, available ? CONVERSATION_MAX_MESSAGES : 0);
  const reports = new Set<string>();
  let previous = -1;
  for (const item of messages) {
    if (isRecord(item) && item.role === 'report') {
      const report = d.obj(item, ['id', 'role', 'thread_id', 'issue'], 'report');
      const id = d.match(report.id, /^report_[0-9a-f]{32}$/u, 'report id');
      if (worker || availability.source !== 'log' || reports.has(id)) invalid();
      reports.add(id);
      threadId(report.thread_id);
      checkIssue(report.issue);
      continue;
    }
    const message = d.obj(item, ['id', 'role', 'parts'], 'message');
    const position = messagePosition(message.id);
    if (position <= previous) invalid();
    previous = position;
    // The source decides the speaker: pane text has none, and a log message always has one.
    if ((d.oneOf(message.role, ROLES, 'role') === 'terminal') !== (availability.source === 'pane')) invalid();
    const parts = list(message.parts, CONVERSATION_MAX_PARTS);
    if (parts.length === 0) invalid();
    parts.forEach(checkPart);
  }
  const omitted = d.count(thread.omitted_messages, 'omitted messages');
  if (!available && omitted !== 0) invalid();

  const recorded = available && availability.source === 'log';
  if (d.bool(thread.source_truncated, 'source truncated') && !recorded) invalid();
  for (const item of list(thread.activity, recorded ? CONVERSATION_MAX_ACTIVITY : 0)) {
    const row = d.obj(item, ['message_id', 'tool', 'summary', 'file'], 'activity');
    messagePosition(row.message_id);
    toolName(row.tool);
    d.oneOf(row.summary, TOOL_SUMMARIES, 'summary');
    fileName(row.file);
  }
  if (thread.plan !== null) {
    const plan = d.obj(thread.plan, ['message_id', 'steps', 'omitted_steps'], 'plan');
    const steps = list(plan.steps, recorded ? CONVERSATION_MAX_PLAN_STEPS : 0);
    if (steps.length === 0) invalid();
    messagePosition(plan.message_id);
    d.count(plan.omitted_steps, 'omitted steps');
    for (const item of steps) {
      const step = d.obj(item, ['text', 'status'], 'step');
      publicText(step.text, MAX_PLAN_STEP_CHARS);
      d.oneOf(step.status, PLAN_STATUSES, 'step status');
    }
  }
  const advisories = list(thread.advisories, worker ? CONVERSATION_MAX_ADVISORIES : 0);
  const advisoryIds = new Set<string>();
  for (const item of advisories) {
    const row = d.obj(item, [
      'advisory_id', 'observer_model', 'kind', 'path', 'content_digest_short',
      'invariant', 'trigger', 'observed', 'applicability', 'delivery', 'disposition', 'created_at',
    ], 'advisory');
    const advisoryId = d.match(row.advisory_id, ADVISORY_ID, 'advisory id');
    if (advisoryIds.has(advisoryId)) invalid();
    advisoryIds.add(advisoryId);
    publicText(d.match(row.observer_model, ADVISORY_MODEL, 'observer model'), MAX_ADVISORY_MODEL_CHARS);
    d.oneOf(row.kind, CONVERSATION_ADVISORY_KINDS, 'advisory kind');
    const path = publicText(row.path, MAX_ADVISORY_PATH_CHARS);
    if (!isSafeAdvisoryPath(path) || isCredentialFile(path)) invalid();
    d.match(row.content_digest_short, ADVISORY_DIGEST_SHORT, 'content digest short');
    singleLineAdvisoryText(row.invariant, MAX_ADVISORY_INVARIANT_CHARS);
    singleLineAdvisoryText(row.trigger, MAX_ADVISORY_TEXT_CHARS);
    singleLineAdvisoryText(row.observed, MAX_ADVISORY_TEXT_CHARS);
    d.oneOf(row.applicability, CONVERSATION_ADVISORY_APPLICABILITIES, 'advisory applicability');
    d.oneOf(row.delivery, CONVERSATION_ADVISORY_DELIVERIES, 'advisory delivery');
    d.oneOf(row.disposition, CONVERSATION_ADVISORY_DISPOSITIONS, 'advisory disposition');
    const createdAt = d.match(row.created_at, ISO_TIMESTAMP, 'created at');
    if (Number.isNaN(Date.parse(createdAt))) invalid();
  }
  if (thread.advisory_metrics !== null) {
    if (!worker) invalid();
    const metrics = d.obj(thread.advisory_metrics, [
      'total', 'emitted', 'acknowledged', 'accepted', 'superseded_before_delivery', 'expired_before_delivery',
    ], 'advisory metrics');
    const total = d.count(metrics.total, 'total');
    for (const key of ['emitted', 'acknowledged', 'accepted', 'superseded_before_delivery', 'expired_before_delivery'] as const) {
      if (d.count(metrics[key], key) > total) invalid();
    }
  }
  return threadId(thread.thread_id);
}

/** Refuse a page with any other field, identity, unfiltered text or size. */
export function decodeOperatorConversation(value: unknown): OperatorConversationV1 {
  const page = d.obj(value, ['protocol', 'kind', 'repository_id', 'orchestrator', 'workers'], 'conversation');
  if (page.protocol !== OPERATOR_CONVERSATION_PROTOCOL || page.kind !== OPERATOR_CONVERSATION_KIND) invalid();
  d.match(page.repository_id, REPOSITORY_ID, 'repository');
  if (bytesOf(page) > CONVERSATION_MAX_BYTES) invalid();
  const ids = list(page.workers, CONVERSATION_MAX_WORKERS).map(thread => checkThread(thread, true));
  if (page.orchestrator !== null) ids.push(checkThread(page.orchestrator, false));
  if (new Set(ids).size !== ids.length) invalid();
  return value as OperatorConversationV1;
}

// ---------------------------------------------------------------------------
// Stale responses

export interface ConversationRequestV1 {
  readonly repository_id: string;
  readonly sequence: number;
}

/** What one Desktop view shows. A settle replaces the page whole, so messages of two bindings never mix. */
export interface ConversationViewV1 {
  readonly repository_id: string;
  readonly sequence: number;
  /** A request at or below this sequence is stale. */
  readonly settled: number;
  readonly conversation: OperatorConversationV1 | null;
}

export function createConversationView(repositoryId: string): ConversationViewV1 {
  return { repository_id: repositoryId, sequence: 0, settled: 0, conversation: null };
}

/** Select or select again: the content goes, and every pending request becomes stale. */
export function selectConversationRepository(view: ConversationViewV1, repositoryId: string): ConversationViewV1 {
  return { repository_id: repositoryId, sequence: view.sequence, settled: view.sequence, conversation: null };
}

export function beginConversationRequest(view: ConversationViewV1): { readonly view: ConversationViewV1; readonly request: ConversationRequestV1 } {
  const sequence = view.sequence + 1;
  return { view: { ...view, sequence }, request: { repository_id: view.repository_id, sequence } };
}

/** A stale request changes nothing. Null, or a page of another repository, clears the content. */
export function settleConversationRequest(
  view: ConversationViewV1,
  request: ConversationRequestV1,
  conversation: OperatorConversationV1 | null,
): ConversationViewV1 {
  if (request.repository_id !== view.repository_id || request.sequence <= view.settled) return view;
  return {
    ...view,
    settled: request.sequence,
    conversation: conversation?.repository_id === view.repository_id ? conversation : null,
  };
}
