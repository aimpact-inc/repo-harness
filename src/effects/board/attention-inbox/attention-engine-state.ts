import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from '../../../core/evidence/is-record';
import { publishFileByRename } from '../../atomic-append';
import { repoHarnessHome } from '../../repo-harness-home';

const PROTOCOL = 1 as const;
const KIND = 'repo-harness.attention-engine-state' as const;
const POSITIVE = /^[1-9][0-9]*$/u;
const MERGE_KEY = /^[1-9][0-9]*:.+$/u;

/** The state is unreadable or malformed. An empty state could replay a merge, so the engine does not act without it. */
export class AttentionEngineStateError extends Error {
  readonly code = 'attention_engine_state_invalid';
  constructor(message: string) {
    super(message);
    this.name = 'AttentionEngineStateError';
  }
}

/**
 * A merge request that could have reached GitHub. `running` is written before the request; a tick that reads it
 * back knows that the process stopped before it recorded the result. No status permits another request.
 */
export type EngineMergeAttemptStatus = 'running' | 'completed' | 'outcome_unknown';

export interface EngineMergeCooldown {
  readonly retry_at_ms: number;
  readonly last_signature: string;
}

/** The decisions of one parent that must outlive the process. */
export interface AttentionEngineState {
  /** Sent worker relays: `<kind>:<pr>:<head>:<event>:<terminal>`. */
  readonly relayed: Set<string>;
  /** `<pr>:<head>` -> the attempt that blocks every later merge request of that head. */
  readonly merges: Map<string, EngineMergeAttemptStatus>;
  /** `<pr>:<head>` -> the retry deadline of a merge that was refused (exits 3, 4, 6, skipped or a transient error). */
  readonly merge_cooldowns: Map<string, EngineMergeCooldown>;
  /** Closeouts that run on each tick until the worktree removal is confirmed, also after A9 disappears. */
  readonly pending_closeouts: Map<number, { readonly last_notice: string | null }>;
}

export interface AttentionEngineStateStore {
  readonly load: () => AttentionEngineState;
  readonly save: (state: AttentionEngineState) => void;
}

export interface AttentionEngineScope {
  readonly env: NodeJS.ProcessEnv;
  /** The GitHub numeric repository id as text. */
  readonly repositoryId: string;
  readonly parent: number;
}

function emptyState(): AttentionEngineState {
  return { relayed: new Set(), merges: new Map(), merge_cooldowns: new Map(), pending_closeouts: new Map() };
}

/** State for one runner instance, without a file. */
export function memoryAttentionEngineState(): AttentionEngineStateStore {
  const state = emptyState();
  return { load: () => state, save: () => {} };
}

/** `<rh home>/board/attention-engine/<repository id>-<parent>.json`: one file per parent, so a parent never prunes another one. */
export function attentionEngineStatePath(scope: AttentionEngineScope): string {
  if (!POSITIVE.test(scope.repositoryId)) throw new AttentionEngineStateError(`invalid repository id: ${JSON.stringify(scope.repositoryId)}`);
  if (!Number.isSafeInteger(scope.parent) || scope.parent < 1) throw new AttentionEngineStateError(`invalid parent: ${String(scope.parent)}`);
  return join(repoHarnessHome(scope.env), 'board', 'attention-engine', `${scope.repositoryId}-${scope.parent}.json`);
}

function encode(scope: AttentionEngineScope, state: AttentionEngineState): string {
  return `${JSON.stringify({
    protocol: PROTOCOL,
    kind: KIND,
    repository_id: scope.repositoryId,
    parent: scope.parent,
    relayed: [...state.relayed],
    merges: Object.fromEntries(state.merges),
    merge_cooldowns: Object.fromEntries(state.merge_cooldowns),
    pending_closeouts: Object.fromEntries(state.pending_closeouts),
  }, null, 2)}\n`;
}

const isAttemptStatus = (value: unknown): value is EngineMergeAttemptStatus =>
  value === 'running' || value === 'completed' || value === 'outcome_unknown';

const isCooldown = (value: unknown): value is EngineMergeCooldown =>
  isRecord(value) && Number.isSafeInteger(value.retry_at_ms) && typeof value.last_signature === 'string';

const isPendingCloseout = (value: unknown): value is { readonly last_notice: string | null } =>
  isRecord(value) && (value.last_notice === null || typeof value.last_notice === 'string');

function decode(path: string, scope: AttentionEngineScope, text: string): AttentionEngineState {
  const invalid = (detail: string): never => { throw new AttentionEngineStateError(`attention engine state at ${path} is invalid: ${detail}`); };
  const entries = <T>(value: unknown, field: string, key: RegExp, guard: (entry: unknown) => entry is T): [string, T][] => {
    if (!isRecord(value)) return invalid(field);
    return Object.entries(value).map(([name, entry]) => (key.test(name) && guard(entry) ? [name, entry] : invalid(`${field}.${name}`)));
  };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return invalid('not JSON'); }
  if (!isRecord(value) || value.protocol !== PROTOCOL || value.kind !== KIND) return invalid('protocol or kind');
  if (value.repository_id !== scope.repositoryId || value.parent !== scope.parent) return invalid('it belongs to another repository or parent');
  if (!Array.isArray(value.relayed) || !value.relayed.every(key => typeof key === 'string')) return invalid('relayed');
  return {
    relayed: new Set<string>(value.relayed),
    merges: new Map(entries(value.merges, 'merges', MERGE_KEY, isAttemptStatus)),
    merge_cooldowns: new Map(entries(value.merge_cooldowns, 'merge_cooldowns', MERGE_KEY, isCooldown)),
    pending_closeouts: new Map(entries(value.pending_closeouts, 'pending_closeouts', POSITIVE, isPendingCloseout)
      .map(([pr, entry]) => [Number(pr), entry] as const)),
  };
}

/** The file is the only copy: each tick loads it, and `save` replaces it atomically when the content changed. */
export function durableAttentionEngineState(scope: AttentionEngineScope): AttentionEngineStateStore {
  const path = attentionEngineStatePath(scope);
  let stored: string | null = null;
  return {
    load: () => {
      try {
        stored = readFileSync(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AttentionEngineStateError(`cannot read attention engine state at ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
        stored = null;
        return emptyState();
      }
      return decode(path, scope, stored);
    },
    save: (state) => {
      const text = encode(scope, state);
      if (text === stored) return;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      publishFileByRename(path, Buffer.from(text, 'utf8'), `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
      stored = text;
    },
  };
}
