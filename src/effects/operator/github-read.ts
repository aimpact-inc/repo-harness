import type { BoardCommentPageV1, BoardCommentV1 } from '../../core/board/source';
import { readPmWorkContract, type PmWorkContract } from '../../core/board/pm-work-intent';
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

const COMMENT_FIELDS = '[.[] | {url: .html_url, author_login: .user.login, created_at, author_association, body: (.body // ""), performed_via_github_app: (if .performed_via_github_app then {slug: .performed_via_github_app.slug} else null end)}]';

/** Read a single provider page with the same observed provenance for all PM comment consumers. */
export async function readIssueCommentPage(get: GithubGet, github: string, number: number, page: number, perPage: number, signal: AbortSignal): Promise<readonly BoardCommentV1[] | null> {
  const read = await get([`repos/${github}/issues/${number}/comments?per_page=${perPage}&page=${page}`, '--jq', COMMENT_FIELDS], signal);
  return Array.isArray(read) && read.every(c => isRecord(c) && typeof c.url === 'string' && typeof c.created_at === 'string'
    && typeof c.author_association === 'string' && typeof c.body === 'string') ? read as BoardCommentV1[] : null;
}

export interface IssueWorkContractRead {
  readonly status: 'complete' | 'partial' | 'unavailable';
  readonly contract: PmWorkContract;
  /** Last fetched 100-comment page: the ordinary recent view can reuse this without another provider read. */
  readonly recent: readonly BoardCommentV1[];
  readonly reason?: 'page_unavailable' | 'page_count_changed' | 'page_limit';
}

/** On explicit request, walk backwards until the current instruction is found or all earlier pages
 * have been observed. Reading beyond the newest instruction cannot affect its later scope changes.
 * Bound extreme histories and surface incomplete reads; never convert them into a new workflow gate. */
export async function readIssueWorkContract(get: GithubGet, github: string, number: number, count: number, signal: AbortSignal): Promise<IssueWorkContractRead> {
  const last = Math.max(1, Math.ceil(count / COMMENTS));
  const ordered: BoardCommentV1[] = [];
  const seen = new Set<string>();
  let recent: readonly BoardCommentV1[] = [];
  let status: IssueWorkContractRead['status'] = 'complete';
  let reason: IssueWorkContractRead['reason'];
  let readPages = 0;
  if (count > 0) for (let page = last; page >= 1; page--) {
    if (readPages >= 100) { status = 'partial'; reason = 'page_limit'; break; }
    signal.throwIfAborted();
    const rows = await readIssueCommentPage(get, github, number, page, COMMENTS, signal);
    if (rows === null) { status = readPages === 0 ? 'unavailable' : 'partial'; reason = 'page_unavailable'; break; }
    if (readPages === 0) recent = rows;
    readPages++;
    const expected = page === last ? count - (last - 1) * COMMENTS : COMMENTS;
    if (rows.length !== expected || rows.some(row => seen.has(row.url)) || new Set(rows.map(row => row.url)).size !== rows.length) {
      status = 'partial'; reason = 'page_count_changed';
      ordered.unshift(...rows.filter(row => !seen.has(row.url)));
      break;
    }
    rows.forEach(row => seen.add(row.url));
    ordered.unshift(...rows);
    if (readPmWorkContract(rows, number).instruction !== null) break;
  }
  return { status, contract: readPmWorkContract(ordered, number), recent, ...(reason === undefined ? {} : { reason }) };
}

/** The newest comments of an issue or a pull request; null when GitHub did not give them. */
export async function newestComments(get: GithubGet, github: string, number: number, signal: AbortSignal): Promise<BoardCommentPageV1 | null> {
  const path = `repos/${github}/issues/${number}`;
  const head = await get([path, '--jq', '{comments}'], signal);
  if (!isRecord(head) || typeof head.comments !== 'number') return null;
  const pages = Math.max(1, Math.ceil(head.comments / COMMENTS));
  const all: BoardCommentV1[] = [];
  // The last page can hold one comment, so the one before it belongs to the newest too.
  for (let page = Math.max(1, pages - 1); page <= pages; page += 1) {
    const read = await readIssueCommentPage(get, github, number, page, COMMENTS, signal);
    if (read === null) return null;
    all.push(...read);
  }
  return { truncated: pages > 2, comments: all };
}
