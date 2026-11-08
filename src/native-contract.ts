/**
 * The pure parts of the protocol-3 native surfaces (repo-harness ADR-0003):
 * the `repo-harness://` deep link, the page's open request, the
 * `worktrees path` output and the dev-activity attention list. Each decoder
 * accepts one exact shape and rejects everything else.
 */
import { isAbsolute } from 'node:path';

export const DEEP_LINK_FRAGMENT_MAX_CHARS = 2_048;

/** The fragment of `repo-harness://console/#<fragment>`, or `null` for any other link. */
export function parseDeepLink(url: string): string | null {
  const link = URL.parse(url);
  if (link === null || link.protocol !== 'repo-harness:' || link.host !== 'console') return null;
  if (link.username !== '' || link.password !== '' || link.port !== '' || link.search !== '') return null;
  if (link.pathname !== '' && link.pathname !== '/') return null;
  const fragment = link.hash.slice(1);
  return fragment.length <= DEEP_LINK_FRAGMENT_MAX_CHARS ? fragment : null;
}

/** The console URL for a fragment. The host always comes from the server origin, never from the link. */
export function consoleUrl(origin: string, fragment: string): string {
  const target = new URL('/', origin);
  target.hash = fragment;
  return target.href;
}

/** The page call of `RepoHarnessDesktopBridge.openWorktree` (repo-harness `src/operator-web/desktop-bridge.ts`). */
export interface OpenWorktreeRequest {
  readonly repository_id: string;
  readonly worktree_id: string;
  readonly target: 'terminal' | 'editor';
}

export interface RepoHarnessDesktopBridge {
  openWorktree(request: OpenWorktreeRequest): Promise<void>;
}

const REPOSITORY_ID = /^repo_[0-9a-f]{16}$/u;
const WORKTREE_ID = /^wt_[a-f0-9]{64}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function decodeOpenRequest(value: unknown): OpenWorktreeRequest | null {
  if (!isRecord(value) || !hasExactKeys(value, ['repository_id', 'worktree_id', 'target'])) return null;
  const { repository_id, worktree_id, target } = value;
  if (typeof repository_id !== 'string' || !REPOSITORY_ID.test(repository_id)) return null;
  if (typeof worktree_id !== 'string' || !WORKTREE_ID.test(worktree_id)) return null;
  if (target !== 'terminal' && target !== 'editor') return null;
  return { repository_id, worktree_id, target };
}

/** The absolute path from the `worktrees path` JSON line, only for the requested ids. */
export function decodeWorktreePath(stdout: string, request: OpenWorktreeRequest): string | null {
  let output: unknown;
  try { output = JSON.parse(stdout); } catch { return null; }
  if (!isRecord(output) || !hasExactKeys(output, ['protocol', 'kind', 'repository_id', 'worktree_id', 'path'])) return null;
  if (output.protocol !== 1 || output.kind !== 'operator_worktree_path') return null;
  if (output.repository_id !== request.repository_id || output.worktree_id !== request.worktree_id) return null;
  return typeof output.path === 'string' && isAbsolute(output.path) ? output.path : null;
}

/** The code of a `{"error":{"code","message"}}` refusal on stderr, or `null`. */
export function decodeCliErrorCode(stderr: string): string | null {
  let output: unknown;
  try { output = JSON.parse(stderr); } catch { return null; }
  if (!isRecord(output) || !isRecord(output.error)) return null;
  return typeof output.error.code === 'string' ? output.error.code : null;
}

export interface AttentionItem {
  readonly key: string;
  readonly summary: string;
}

export type AttentionRead =
  | { readonly kind: 'count'; readonly items: readonly AttentionItem[] }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invalid' };

const DEV_ACTIVITY_PROJECTION = 'repo-harness.dev-activity.v2';

/**
 * Reads only the fields the shell uses. `ready` and `partial` give the count;
 * `unavailable` gives no count. The kinds stay the server's list.
 */
export function decodeAttention(body: unknown): AttentionRead {
  if (!isRecord(body) || body.projection_version !== DEV_ACTIVITY_PROJECTION || !Array.isArray(body.attention)) return { kind: 'invalid' };
  const items: AttentionItem[] = [];
  for (const row of body.attention as unknown[]) {
    if (!isRecord(row) || typeof row.kind !== 'string' || typeof row.subject_id !== 'string' || typeof row.summary !== 'string') return { kind: 'invalid' };
    items.push({ key: JSON.stringify([row.kind, row.subject_id]), summary: row.summary });
  }
  switch (body.status) {
    case 'ready':
    case 'partial':
      return { kind: 'count', items };
    case 'unavailable':
      return { kind: 'unknown' };
    default:
      return { kind: 'invalid' };
  }
}

/**
 * The first successful read (`seen === null`) only fills the seen set. A later
 * read returns the items whose key the session has not seen.
 */
export function selectNew(seen: ReadonlySet<string> | null, items: readonly AttentionItem[]): { readonly seen: ReadonlySet<string>; readonly fresh: readonly AttentionItem[] } {
  const next = new Set(seen);
  const fresh: AttentionItem[] = [];
  for (const item of items) {
    if (next.has(item.key)) continue;
    next.add(item.key);
    if (seen !== null) fresh.push(item);
  }
  return { seen: next, fresh };
}
