import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import type { DevActivitySnapshotV2 } from '../../core/dev-activity/types';
import { isRecord } from '../../core/evidence/is-record';
import { pmWorkText, type PmIssue, type PmIssues } from '../../core/dev-activity/pm-work';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { repoHarnessHome } from '../repo-harness-home';
import { ghChildEnv } from './direction-collector';
import type { BoardCommentPageV1 } from '../../core/board/source';
import { isProjectCommentUrl, projectWorkText } from '../../core/operator/pm-work-facts';
import { withoutSecrets } from '../../core/operator/public-board-text';
import type { BoardObserverReads } from './board-observer';
import { githubGet, newestComments } from './github-read';

/** The owner waits for the answer to their message, so a slow GitHub is named as not readable. */
const TIMEOUT_MS = 8_000;
const OPEN_PAGE = 100;
const PARENT_LIMIT = 4;
const OPEN_COMMENT_LIMIT = 8;
const CLOSED_COMMENT_LIMIT = 4;
const COMMENT_CONCURRENCY = 4;

export interface PmWorkOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly read_activity: () => DevActivitySnapshotV2;
  readonly read_boards: BoardObserverReads;
  readonly read_github: (repositoryId: string) => string | null | undefined;
  readonly run_process?: DevActivityProcessRunner;
}

const isIssue = (value: unknown): value is PmIssue =>
  isRecord(value) && typeof value.updated_at === 'string' && (value.closed_at === null || typeof value.closed_at === 'string') && typeof value.number === 'number' && Number.isSafeInteger(value.number) && value.number > 0 && (value.comments === undefined || (typeof value.comments === 'number' && Number.isSafeInteger(value.comments) && value.comments >= 0)) && typeof value.title === 'string' && Array.isArray(value.labels) && value.labels.every(label => typeof label === 'string');

/** Reads the issues from GitHub now, and the rest from the Dev Activity collector. */
export function createPmWorkRead(options: PmWorkOptions): (repositoryId: string, signal: AbortSignal) => Promise<string> {
  const env = ghChildEnv(options.env ?? process.env);
  const run = options.run_process ?? runDevActivityProcess;
  const list = async (github: string, query: string, signal: AbortSignal): Promise<{ readonly rows: number; readonly issues: readonly PmIssue[] } | null> => {
    const result = await run('gh', ['api', `repos/${github}/issues?${query}`, '--jq',
      '{rows: length, issues: [.[] | select(.pull_request == null) | {number, title, labels: [.labels[].name], updated_at, closed_at, comments}]}'], { cwd: repoHarnessHome(env), env, timeout_ms: TIMEOUT_MS, signal });
    if (!result.ok) return null;
    try {
      const page: unknown = JSON.parse(result.stdout);
      return isRecord(page) && typeof page.rows === 'number' && Array.isArray(page.issues) && page.issues.every(isIssue) ? { rows: page.rows, issues: page.issues } : null;
    } catch {
      return null;
    }
  };
  const issues = async (github: string, signal: AbortSignal): Promise<PmIssues | null> => {
    const [open, closed] = await Promise.all([
      list(github, `state=open&sort=updated&per_page=${OPEN_PAGE}`, signal), list(github, 'state=closed&sort=updated&per_page=50', signal),
    ]);
    return open === null || closed === null ? null : { open: open.issues, more: open.rows >= OPEN_PAGE, closed: closed.issues };
  };
  const get = githubGet(env, run);
  const readProject = async (id: string, github: string, list: PmIssues | null, signal: AbortSignal) => {
    const reads = options.read_boards;
    const observed = <T>(read: () => T): T | null => {
      try { return read(); } catch { return null; }
    };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const seatsRead = observed(() => reads.seats(id));
    // The seat document names a numeric GitHub repository, not the local
    // registered-path id. Compare it with the same captured repository.
    const identity = seatsRead?.state === 'ready'
      ? await get([`repos/${github}`, '--jq', '{id}'], deadline).catch(() => null)
      : null;
    const seats = seatsRead?.state === 'ready' && isRecord(identity) && typeof identity.id === 'number'
      && Number.isSafeInteger(identity.id) && String(identity.id) === seatsRead.value.repository_id ? seatsRead.value : null;
    const liveParents = new Set(seats?.seats.map(seat => seat.parent) ?? []);
    const liveIssues = new Set(seats?.seats.flatMap(seat => seat.seat_status === 'observed' && seat.issue !== null ? [seat.issue] : []) ?? []);
    const parentRead = observed(() => reads.parents(id));
    const selected = parentRead?.state === 'ready' && parentRead.value.repository.toLowerCase() === github.toLowerCase()
      ? [...parentRead.value.parents].sort((a, b) => Number(liveParents.has(String(b.number))) - Number(liveParents.has(String(a.number))))
      : null;
    const boards = selected?.slice(0, PARENT_LIMIT).map(({ number }) => {
      const read = observed(() => reads.board(id, number));
      return { number, value: read?.state === 'ready' && read.value.repository.toLowerCase() === github.toLowerCase() && read.value.parent.number === number && (read.value.parent.repository === undefined || read.value.parent.repository.toLowerCase() === github.toLowerCase()) ? read.value : null };
    }) ?? null;
    const open = [...(list?.open ?? [])].sort((a, b) => Number(liveIssues.has(b.number)) - Number(liveIssues.has(a.number)));
    const closed = list?.closed ?? [];
    const targets = new Map([...open.slice(0, OPEN_COMMENT_LIMIT), ...closed.slice(0, CLOSED_COMMENT_LIMIT)].map(issue => [issue.number, issue]));
    const comments = new Map<number, BoardCommentPageV1 | null>();
    // Bound the extra requests to one budget and report incomplete coverage.
    const entries = [...targets.values()];
    for (let from = 0; from < entries.length; from += COMMENT_CONCURRENCY) {
      const pages = await Promise.all(entries.slice(from, from + COMMENT_CONCURRENCY).map(async issue => {
        let page: BoardCommentPageV1 | null = null;
        try {
          if (issue.comments === 0) page = { comments: [], truncated: false };
          else if (!deadline.aborted) page = await newestComments(get, github, issue.number, deadline);
          if (page !== null && !page.comments.every(row => isRecord(row) && typeof row.url === 'string' && isProjectCommentUrl(github, issue.number, row.url)
            && typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at))
            && typeof row.author_association === 'string' && typeof row.body === 'string')) page = null;
        } catch { page = null; }
        return [issue.number, page] as const;
      }));
      for (const [number, page] of pages) comments.set(number, page);
    }
    return withoutSecrets(projectWorkText({
      repository: github, seats, boards, more_boards: selected !== null && selected.length > PARENT_LIMIT,
      comments, more_comments: list === null || list.more || open.length > OPEN_COMMENT_LIMIT || closed.length > CLOSED_COMMENT_LIMIT,
    }));
  };
  return async (id, signal) => {
    const github = options.read_github(id);
    if (typeof github !== 'string' || !GITHUB_REPOSITORY.test(github)) return 'Project facts: repository not readable now.';
    const list = await issues(github, signal);
    const activity = options.read_activity();
    const observedRepo = activity.repositories.find(repo => repo.repository_id === id);
    // The activity collector can hold a snapshot of a previous repository.
    const work = pmWorkText(observedRepo?.github?.toLowerCase() === github.toLowerCase()
      ? activity : { ...activity, repositories: activity.repositories.filter(repo => repo.repository_id !== id), items: activity.items.filter(item => item.repository_id !== id) }, id, list);
    const project = await readProject(id, github, list, signal);
    if (options.read_github(id)?.toLowerCase() !== github.toLowerCase()) return 'Project facts: repository mapping changed during the read; current work is unknown.';
    return work + '\n\n' + project;
  };
}
