/**
 * The sanitized lifecycle index of one repository (#3204): `<repo-harness home>/lifecycle/<repository id>.jsonl`, an
 * append-only JSONL file outside every task worktree, so seat, friction and hook clues outlive `board closeout`.
 * Telemetry is not an authority: only the read-only `rh board retro` (#3205) and `rh board day` read it back, and a failed append never changes a command result.
 * I1: an event holds closed-enum codes, numeric IDs, seat and model IDs, durations and a transcript path only. It holds no
 * operator-typed SHA: a refused command has not confirmed it, and a hex secret has the same shape.
 * The shape gate drops any event with another value, so no stdout, stderr, file content or error prose reaches the file.
 */
import { mkdirSync, readFileSync } from 'fs';
import { isAbsolute, join } from 'path';
import { appendLineDurably } from '../../atomic-append';
import { repoHarnessHome } from '../../repo-harness-home';
import { readSegmentedLog } from '../../segmented-log';
import { BoardCollectError } from '../collect-gh';
import { isWorkerSeat, SEAT_RUNTIMES, type SeatRuntime } from '../../../core/board/seats-settings';
import { canonicalize } from '../../../core/evidence/canonical-json';

export const LIFECYCLE_EVENT_PROTOCOL = 'repo-harness.lifecycle-event/v1' as const;

export type SeatLifecyclePhase = 'launch' | 'reset' | 'close' | 'started' | 'linked';
export type FrictionCommand = 'publication_merge' | 'board_dispatch' | 'board_review';

export interface SeatLifecycleEvent {
  readonly kind: 'seat.lifecycle';
  readonly phase: SeatLifecyclePhase;
  readonly seat: string;
  /** The hc terminal address or the pane name; null when the producer has neither. */
  readonly terminal: string | null;
  readonly issues: readonly number[];
  readonly pr: number | null;
  readonly model: string | null;
  /** The age of the session that the event ends. */
  readonly duration_ms: number | null;
  /** The local transcript of the session that the event ends. */
  readonly transcript_path: string | null;
  /** Local factual receipt from one first native worker binding, never the session or terminal. */
  readonly start_receipt?: { readonly id: string; readonly runtime: SeatRuntime };
}

export interface CliFrictionEvent {
  readonly kind: 'cli.friction';
  readonly command: FrictionCommand;
  readonly issue: number | null;
  readonly pr: number | null;
  readonly error_code: string;
  readonly blocker_codes: readonly string[];
}

export interface WorktreeHookSummaryEvent {
  readonly kind: 'worktree.hook_summary';
  /** The worktree directory name. */
  readonly worktree_id: string;
  readonly pr: number;
  readonly branch: string;
  readonly counts_by_code: WorktreeHookCounts;
}

export type LifecycleEvent = SeatLifecycleEvent | CliFrictionEvent | WorktreeHookSummaryEvent;

/** `<hook event>.<route id>.<ok|blocked|failed>` to its record count. */
export type WorktreeHookCounts = Readonly<Record<string, number>>;

const CODE = /^[a-z][a-z0-9_]{0,63}$/u;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u;
const HOOK_CODE = /^[A-Za-z]+\.[a-z]+\.(?:ok|blocked|failed)$/u;
const TRANSCRIPT_LIMIT = 1024;

const id = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value > 0);
const count = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value >= 0);
const token = (value: string | null): boolean => value === null || TOKEN.test(value);

function transcriptPath(value: string | null): boolean {
  return value === null || (value.length <= TRANSCRIPT_LIMIT && isAbsolute(value) && value.endsWith('.jsonl') && !/[\u0000-\u001f\u007f]/u.test(value));
}

/** The I1 shape gate: true only when every value is one of the allowed kinds. The writer and the retro reader share it. */
export function sanitized(event: LifecycleEvent): boolean {
  switch (event.kind) {
    case 'seat.lifecycle':
      if (event.phase === 'started' || event.phase === 'linked') return event.start_receipt !== undefined
        && /^sha256:[0-9a-f]{64}$/u.test(event.start_receipt.id) && SEAT_RUNTIMES.includes(event.start_receipt.runtime)
        && isWorkerSeat(event.seat) && event.terminal === null && event.model === null
        && event.duration_ms === null && event.transcript_path === null && event.issues.length <= 1
        && event.issues.every(issue => id(issue) && issue !== null) && id(event.pr) && (event.issues.length === 1 || event.pr !== null)
        && (event.phase !== 'linked' || (event.issues.length === 1 && event.pr !== null))
        && Object.keys(event.start_receipt).sort().join() === 'id,runtime'
        && Object.keys(event).every(key=>['kind','phase','seat','terminal','issues','pr','model','duration_ms','transcript_path','start_receipt','protocol','repository_id','at'].includes(key));
      return event.start_receipt === undefined && ['launch', 'reset', 'close'].includes(event.phase) && TOKEN.test(event.seat) && token(event.terminal) && event.issues.every(id) && id(event.pr)
        && token(event.model) && count(event.duration_ms) && transcriptPath(event.transcript_path);
    case 'cli.friction':
      return ['publication_merge', 'board_dispatch', 'board_review'].includes(event.command) && id(event.issue) && id(event.pr)
        && CODE.test(event.error_code) && event.blocker_codes.every(code => CODE.test(code));
    case 'worktree.hook_summary':
      return TOKEN.test(event.worktree_id) && id(event.pr) && TOKEN.test(event.branch)
        && Object.entries(event.counts_by_code).every(([code, value]) => HOOK_CODE.test(code) && count(value));
    default:
      return false;
  }
}

export function lifecycleIndexPath(repositoryId: number, env: NodeJS.ProcessEnv): string {
  return join(repoHarnessHome(env), 'lifecycle', `${repositoryId}.jsonl`);
}

/**
 * Appends each sanitized event to the index of the repository. `repositoryId` runs only when there is an event, because
 * some producers read it from GitHub. Every failure, a failed id read included, drops the events silently: the command's
 * stdout and stderr are parsed JSON, and its exit code belongs to the command.
 */
export function recordLifecycleEvents(repositoryId: () => number, events: readonly LifecycleEvent[], env: NodeJS.ProcessEnv, now: Date = new Date()): void {
  if (events.length === 0) return;
  try {
    const repository = repositoryId();
    if (!id(repository)) return;
    const path = lifecycleIndexPath(repository, env);
    mkdirSync(join(repoHarnessHome(env), 'lifecycle'), { recursive: true, mode: 0o700 });
    for (const event of events) {
      if (sanitized(event)) appendLineDurably(path, JSON.stringify({ protocol: LIFECYCLE_EVENT_PROTOCOL, at: now.toISOString(), repository_id: repository, ...event }), 0o600);
    }
  } catch {
    // Telemetry never fails the primary command.
  }
}

/** The Supervisor calls this synchronously only after an exact first binding
 * and its same foreground observation. A conflicting, malformed or uncertain
 * receipt is not a second append; the original operation never replays. */
export function recordVerifiedWorkerStart(repositoryId: number, event: SeatLifecycleEvent, env: NodeJS.ProcessEnv, now: Date): 'recorded' | 'existing' | 'unknown' {
  if (!Number.isSafeInteger(repositoryId) || repositoryId < 1 || event.phase !== 'started' || !event.start_receipt) return 'unknown';
  const matches = () => (readLifecycleIndex(repositoryId, env) ?? []).filter((candidate): candidate is IndexedEvent & SeatLifecycleEvent =>
    candidate.kind === 'seat.lifecycle' && candidate.phase === 'started' && candidate.start_receipt?.id === event.start_receipt!.id);
  // The old receipt time is authoritative. Never synthesize a replacement time on retry.
  const same = (stored: IndexedEvent & SeatLifecycleEvent) => {
    const { at: _at, ...value } = stored as IndexedEvent & SeatLifecycleEvent & { protocol?: string; repository_id?: number };
    const { protocol: _protocol, repository_id: _repository, ...content } = value;
    return canonicalize(content) === canonicalize(event);
  };
  try {
    if (!sanitized(event)) return 'unknown';
    const before = matches();
    if (before.length > 0) return before.length === 1 && same(before[0]!) ? 'existing' : 'unknown';
    const path = lifecycleIndexPath(repositoryId, env);
    mkdirSync(join(repoHarnessHome(env),'lifecycle'),{recursive:true,mode:0o700});
    // Do not use the advisory append wrapper here: failing fsync is an unknown outcome,
    // not a durable positive start even if bytes can still be read in this process.
    appendLineDurably(path,JSON.stringify({protocol:LIFECYCLE_EVENT_PROTOCOL,at:now.toISOString(),repository_id:repositoryId,...event}),0o600);
    const after = matches();
    return after.length === 1 && after[0]!.at === now.toISOString() && same(after[0]!) ? 'recorded' : 'unknown';
  } catch { return 'unknown'; }
}

/** Attach a subsequently observed PR to a real earlier issue start. The
 * original start is immutable. The caller already proved the current worker,
 * native binding, issue, writer completion and PR branch/head from the Board.
 * Linking is best-effort telemetry, never a new dispatch or acceptance result. */
export function recordVerifiedWorkerPrLink(repositoryId: number, receiptId: string, seat: string, issue: number, pr: number,
  env: NodeJS.ProcessEnv, observedAt: Date): 'recorded' | 'existing' | 'unknown' {
  if (!Number.isSafeInteger(repositoryId) || repositoryId < 1 || !Number.isFinite(+observedAt)) return 'unknown';
  try {
    const matching = (readLifecycleIndex(repositoryId, env) ?? []).filter((event): event is IndexedEvent & SeatLifecycleEvent =>
      event.kind === 'seat.lifecycle' && event.start_receipt?.id === receiptId);
    const starts = matching.filter(event => event.phase === 'started');
    const start = starts[0];
    if (starts.length !== 1 || !start || start.seat !== seat || start.issues[0] !== issue
      || start.issues.length !== 1 || Date.parse(start.at) > +observedAt) return 'unknown';
    if (start.pr !== null) return start.pr === pr ? 'existing' : 'unknown';
    const link: SeatLifecycleEvent = {kind:'seat.lifecycle',phase:'linked',seat,terminal:null,issues:[issue],pr,
      model:null,duration_ms:null,transcript_path:null,start_receipt:start.start_receipt};
    if (!sanitized(link)) return 'unknown';
    const prior = matching.filter(event => event.phase === 'linked');
    if (prior.length) return prior.length === 1 && prior[0]!.pr === pr && prior[0]!.seat === seat
      && prior[0]!.issues[0] === issue && prior[0]!.start_receipt?.runtime === start.start_receipt?.runtime ? 'existing' : 'unknown';
    appendLineDurably(lifecycleIndexPath(repositoryId, env), JSON.stringify({
      protocol:LIFECYCLE_EVENT_PROTOCOL, at:observedAt.toISOString(), repository_id:repositoryId, ...link,
    }),0o600);
    return 'recorded';
  } catch { return 'unknown'; }
}

export type IndexedEvent = LifecycleEvent & { readonly at: string };

/** One record of the lifecycle index of `repositoryId` that the writer's own I1 shape gate accepts. */
function indexedEvent(record: unknown, repositoryId: number): record is IndexedEvent {
  if (typeof record !== 'object' || record === null) return false;
  const { protocol, repository_id: repository, at } = record as Record<string, unknown>;
  if (protocol !== LIFECYCLE_EVENT_PROTOCOL || repository !== repositoryId || typeof at !== 'string' || Number.isNaN(Date.parse(at))) return false;
  // A record with a missing list throws inside the gate; it is refused like any other shape.
  try { return sanitized(record as LifecycleEvent); } catch { return false; }
}

/** The events of the lifecycle index, or null when no command recorded one. The file is user-writable input: any line that the gate refuses fails the read. */
export function readLifecycleIndex(repositoryId: number, env: NodeJS.ProcessEnv): IndexedEvent[] | null {
  const path = lifecycleIndexPath(repositoryId, env);
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new BoardCollectError(`the lifecycle index ${path} cannot be read`);
  }
  return text.split('\n').flatMap((line, at) => {
    if (line === '') return [];
    let record: unknown = null;
    try { record = JSON.parse(line); } catch { /* refused below */ }
    if (!indexedEvent(record, repositoryId)) throw new BoardCollectError(`the lifecycle index ${path} line ${at + 1} is not a lifecycle event of repository ${repositoryId}`);
    return [record];
  });
}

/** The hook layer owns the telemetry log: its path relative to the worktree, its protocol and its declared routes. */
export interface HookTelemetrySource {
  readonly path: string;
  readonly protocol: string;
  readonly routes: readonly { readonly event: string; readonly routeId: string }[];
}

/**
 * The hook event counts of a worktree, read before its removal. A record counts only for a declared route; the
 * free-text `reason` is never read. Never throws: null when the log is missing or unreadable.
 */
export function summarizeWorktreeHooks(worktree: string, source: HookTelemetrySource): WorktreeHookCounts | null {
  try {
    const lines = readSegmentedLog(join(worktree, source.path), worktree);
    if (lines === null) return null;
    const declared = new Set(source.routes.map(route => `${route.event}.${route.routeId}`));
    const counts: Record<string, number> = {};
    for (const line of lines) {
      let record: Record<string, unknown>;
      try { record = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (typeof record !== 'object' || record === null || record.protocol !== source.protocol) continue;
      const { event, route_id: routeId, blocked, exit_code: exitCode } = record;
      const route = `${String(event)}.${String(routeId)}`;
      if (!declared.has(route)) continue;
      const code = `${route}.${blocked === true ? 'blocked' : exitCode === 0 ? 'ok' : 'failed'}`;
      counts[code] = (counts[code] ?? 0) + 1;
    }
    return counts;
  } catch {
    return null;
  }
}
