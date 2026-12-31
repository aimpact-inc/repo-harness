import type { BoardCommentPageV1, BoardCommentV1 } from '../../core/board/source';
import { isRecord } from '../../core/evidence/is-record';
import type { DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { GH_TIMEOUT_MS } from './direction-collector';

/** One GET with a jq filter that selects an object or a list; null when it failed. */
export type GithubGet = (argv: readonly string[], signal: AbortSignal) => Promise<unknown>;

export const githubGet = (env: NodeJS.ProcessEnv, run: DevActivityProcessRunner): GithubGet => async (argv, signal) => {
  const result = await run('gh', ['api', '--method', 'GET', ...argv], { cwd: repoHarnessHome(env), env, timeout_ms: GH_TIMEOUT_MS, signal });
  if (!result.ok) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
};

const COMMENTS = 100;

/** The newest comments of an issue or a pull request; null when GitHub did not give them. */
export async function newestComments(get: GithubGet, github: string, number: number, signal: AbortSignal): Promise<BoardCommentPageV1 | null> {
  const path = `repos/${github}/issues/${number}`;
  const head = await get([path, '--jq', '{comments}'], signal);
  if (!isRecord(head) || typeof head.comments !== 'number') return null;
  const pages = Math.max(1, Math.ceil(head.comments / COMMENTS));
  const all: BoardCommentV1[] = [];
  // The last page can hold one comment, so the one before it belongs to the newest too.
  for (let page = Math.max(1, pages - 1); page <= pages; page += 1) {
    const read = await get([`${path}/comments?per_page=${COMMENTS}&page=${page}`, '--jq',
      '[.[] | {url: .html_url, created_at, author_association, body: (.body // ""), performed_via_github_app: (if .performed_via_github_app then {slug: .performed_via_github_app.slug} else null end)}]'], signal);
    if (!Array.isArray(read)) return null;
    all.push(...read as BoardCommentV1[]);
  }
  return { truncated: pages > 2, comments: all };
}
