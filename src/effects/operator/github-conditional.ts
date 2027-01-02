// One GET that asks GitHub only for what changed. GitHub answers "the same" to the tag of the last read, and such an answer
// does not count against the hourly budget. `gh` prints the answer's headers first, and it ends with an error on "the same".

import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';

export type ConditionalRead =
  | { readonly state: 'read'; readonly value: unknown; readonly etag: string | null }
  | { readonly state: 'same' }
  | { readonly state: 'failed' };

export interface ConditionalReadInput {
  readonly path: string;
  readonly jq: string;
  /** The tag of the last read, or null for a whole answer. */
  readonly etag: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly run: DevActivityProcessRunner;
  readonly signal: AbortSignal;
  readonly timeout_ms: number;
}

const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,256}"$/u;

/** The status line, the headers in lower case, and the body of what `gh api --include` prints. */
export function parseIncluded(stdout: string): { readonly status: number | null; readonly headers: ReadonlyMap<string, string>; readonly body: string } {
  const head = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n/u.exec(stdout);
  if (head === null) return { status: null, headers: new Map(), body: stdout };
  const end = /\r?\n\r?\n/u.exec(stdout);
  const headers = stdout.slice(head[0].length, end?.index ?? stdout.length).split(/\r?\n/u).flatMap((line): [string, string][] => {
    const at = line.indexOf(':');
    return at < 1 ? [] : [[line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()]];
  });
  return { status: Number(head[1]), headers: new Map(headers), body: end === null ? '' : stdout.slice(end.index + end[0].length) };
}

export async function readConditional({ path, jq, etag, env, run, signal, timeout_ms }: ConditionalReadInput): Promise<ConditionalRead> {
  // gh runs in the repo-harness home, never in the user's repository.
  const result = await run('gh', ['api', path, '--include', '--jq', jq, ...(etag === null ? [] : ['--header', `If-None-Match: ${etag}`])],
    { cwd: repoHarnessHome(env), env, timeout_ms, signal });
  const answer = parseIncluded(result.stdout ?? '');
  if (!result.ok) return etag !== null && answer.status === 304 ? { state: 'same' } : { state: 'failed' };
  try {
    const tag = answer.headers.get('etag');
    return { state: 'read', value: JSON.parse(answer.body), etag: tag !== undefined && ETAG.test(tag) ? tag : null };
  } catch {
    return { state: 'failed' };
  }
}
