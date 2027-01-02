import { BOARD_PAGE, BOARD_SUB_ISSUE_PAGES, decodeRestIssue, decodeRestSubIssueMember, parseRestIssueUrl, type BoardCommentPageV1, type BoardCommentV1 } from '../../core/board/source';
import { BOARD_GH_CONCURRENCY, mapConcurrent } from '../board/collect-gh';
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

type CommentReadStatus = 'complete' | 'partial' | 'unavailable';
interface ObservedCommentWindow {
  readonly status: CommentReadStatus;
  readonly observed: readonly BoardCommentV1[];
  /** Last fetched 100-comment page: the ordinary recent view can reuse this without another provider read. */
  readonly recent: readonly BoardCommentV1[];
  readonly reason?: 'page_unavailable' | 'page_count_changed' | 'page_limit';
}

/** One bounded read path for the own issue and related scope sources. */
async function readObservedCommentWindow(get: GithubGet, github: string, number: number, count: number, stop: (rows: readonly BoardCommentV1[]) => boolean, signal: AbortSignal): Promise<ObservedCommentWindow> {
  const last = Math.max(1, Math.ceil(count / COMMENTS));
  const ordered: BoardCommentV1[] = [];
  const seen = new Set<string>();
  let recent: readonly BoardCommentV1[] = [];
  let status: ObservedCommentWindow['status'] = 'complete';
  let reason: ObservedCommentWindow['reason'];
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
    if (stop(rows)) break;
  }
  return { status, observed: ordered, recent, ...(reason === undefined ? {} : { reason }) };
}

type ScopeThread = { readonly kind: 'parent' | 'sibling'; readonly issue: number; readonly url: string; readonly status: CommentReadStatus; readonly reason?: string };
interface ScopeMetadata {
  readonly parent_binding: 'none' | 'observed' | 'unavailable' | 'foreign';
  readonly membership: 'complete' | 'partial' | 'unavailable' | 'not_applicable';
  readonly threads: readonly ScopeThread[];
}
interface ScopeSelection { readonly kind: ScopeThread['kind']; readonly number: number; readonly url: string; readonly count: number }
export interface IssueWorkContractRead {
  readonly status: CommentReadStatus;
  readonly contract: PmWorkContract;
  readonly recent: readonly BoardCommentV1[];
  readonly reason?: ObservedCommentWindow['reason'] | 'scope_sources_incomplete';
  readonly scope_sources: ScopeMetadata;
}

/** Follow the provider parent binding and the same membership decoder used by Board. No unrelated
 * issue crawl or foreign repository reads; missing evidence remains visible, not a veto. */
async function readIssueFamilyScope(get: GithubGet, github: string, number: number, parentUrl: unknown,
  after: BoardCommentV1 | null, signal: AbortSignal): Promise<{ readonly metadata: ScopeMetadata; readonly observed: readonly BoardCommentV1[] }> {
  const empty = (parent_binding: ScopeMetadata['parent_binding'], membership: ScopeMetadata['membership']) => ({metadata:{parent_binding,membership,threads:[]}, observed:[]});
  if (parentUrl === null) return empty('none','not_applicable');
  let parent: ReturnType<typeof parseRestIssueUrl>;
  try { parent = parseRestIssueUrl(parentUrl, 'parent_issue_url'); } catch { return empty('unavailable','unavailable'); }
  if (parent.repository.toLowerCase() !== github.toLowerCase()) return {
    metadata:{parent_binding:'foreign',membership:'unavailable',threads:[{kind:'parent',issue:parent.number,url:`https://github.com/${parent.repository}/issues/${parent.number}`,status:'unavailable',reason:'foreign_repository'}]},observed:[],
  };
  if (parent.number === number) return empty('unavailable','unavailable');
  const path = `repos/${github}/issues/${parent.number}`;
  let root: ReturnType<typeof decodeRestIssue>;
  try { root = decodeRestIssue(await get([path], signal), github, parent.number); }
  catch { return {metadata:{parent_binding:'observed',membership:'unavailable',threads:[{kind:'parent',issue:parent.number,url:`https://github.com/${github}/issues/${parent.number}`,status:'unavailable',reason:'parent_unavailable'}]},observed:[]}; }
  const targets: ScopeSelection[] = [{kind:'parent',number:root.issue.number,url:root.issue.url,count:root.comment_count}];
  const unknown: ScopeThread[] = [];
  const seen = new Set<string>();
  const total = root.sub_issue_count;
  const pages = Math.ceil(total / BOARD_PAGE.sub_issues);
  let membership: ScopeMetadata['membership'] = 'complete';
  for (let page=1; page<=Math.min(pages,BOARD_SUB_ISSUE_PAGES); page++) {
    signal.throwIfAborted();
    const raw=await get([`${path}/sub_issues?per_page=${BOARD_PAGE.sub_issues}&page=${page}`],signal);
    if (!Array.isArray(raw)) { membership='partial'; break; }
    if (raw.length !== Math.min(BOARD_PAGE.sub_issues,total-(page-1)*BOARD_PAGE.sub_issues)) membership='partial';
    for (const value of raw) {
      try {
        const row=decodeRestSubIssueMember(value), key=`${row.repository.toLowerCase()}#${row.issue.number}`;
        if (seen.has(key) || row.parent?.number!==parent.number || row.parent.repository.toLowerCase()!==github.toLowerCase()) { membership='partial'; continue; }
        seen.add(key);
        if (row.repository.toLowerCase()!==github.toLowerCase()) { unknown.push({kind:'sibling',issue:row.issue.number,url:row.issue.url,status:'unavailable',reason:'foreign_repository'}); continue; }
        if (row.issue.number===number) continue;
        const child=decodeRestIssue(value,github,row.issue.number);
        targets.push({kind:'sibling',number:child.issue.number,url:child.issue.url,count:child.comment_count});
      } catch { membership='partial'; }
    }
  }
  if (pages>BOARD_SUB_ISSUE_PAGES || !seen.has(`${github.toLowerCase()}#${number}`) || seen.size!==total) membership='partial';
  const windows=await mapConcurrent(targets,BOARD_GH_CONCURRENCY,async target=>({target,window:await readObservedCommentWindow(get,github,target.number,target.count,rows=>after!==null&&rows.some(row=>row.created_at<after.created_at),signal)}));
  return {metadata:{parent_binding:'observed',membership,threads:[...windows.map(({target,window})=>({kind:target.kind,issue:target.number,url:target.url,status:window.status,...(window.reason===undefined?{}:{reason:window.reason})})),...unknown]},observed:windows.flatMap(({window})=>window.observed)};
}

/** On explicit request, read the current brief, later material changes from observed related
 * threads, and the child's own confirmation records together through the one contract parser. */
export async function readIssueWorkContract(get: GithubGet, github: string, number: number, count: number, signal: AbortSignal, parentUrl: unknown): Promise<IssueWorkContractRead> {
  const own=await readObservedCommentWindow(get,github,number,count,rows=>readPmWorkContract(rows,number).instruction!==null,signal);
  const ownContract=readPmWorkContract(own.observed,number);
  const family=await readIssueFamilyScope(get,github,number,parentUrl,own.status==='complete'?ownContract.instruction:null,signal);
  const contract=readPmWorkContract([...own.observed,...family.observed],number);
  const complete=(family.metadata.parent_binding==='none'||family.metadata.parent_binding==='observed'&&family.metadata.membership==='complete')&&family.metadata.threads.every(thread=>thread.status==='complete');
  const status=own.status==='complete'&&!complete?'partial':own.status;
  const reason=own.reason??(!complete?'scope_sources_incomplete':undefined);
  return {status,contract,recent:own.recent,scope_sources:family.metadata,...(reason===undefined?{}:{reason})};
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
