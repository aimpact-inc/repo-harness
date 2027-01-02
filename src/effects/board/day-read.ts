import { projectBoardDay, type BoardDayV1, type DayCheckV1, type DayLaunchV1, type DayPullRequestV1 } from '../../core/board/day';
import { decodeReaders } from '../../core/evidence/decode-readers';
import { readLifecycleIndex, type IndexedEvent, type SeatLifecycleEvent } from './board-snapshot/lifecycle-index';
import { BoardCollectError, readGhJsonAsync, runGhAsync, type GhAsyncInput } from './collect-gh';
import { withGhSlot } from '../process-budget';
import { runGraphql } from './collect-graphql';

const PAGE_LIMIT = 15;
const DAY_MS = 86_400_000;
/** An older day needs more pages, because GitHub can search only by the last update. */
export const BOARD_DAY_MAX_AGE_DAYS = 7;

// GitHub search exposes at most 1,000 results; a larger or incomplete
// result cannot be an independent coverage denominator.
const MERGED_PAGE_SIZE = 100;
const MERGED_PAGE_LIMIT = 10;
const MERGED_QUERY = `query($search: String!, $after: String) {
  search(query: $search, type: ISSUE, first: ${MERGED_PAGE_SIZE}, after: $after) {
    issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { number } }
  }
}`;

const DAY_QUERY = `query($search: String!, $after: String) {
  search(query: $search, type: ISSUE, first: 20, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number title createdAt mergedAt closedAt
      closingIssuesReferences(first: 5) { nodes { number } }
      reviews(last: 20, states: [APPROVED, CHANGES_REQUESTED]) { totalCount nodes { id state submittedAt commit { oid } } }
      comments(last: 50) { totalCount nodes { url createdAt authorAssociation body } }
      commits(last: 15) { totalCount nodes { commit { oid authoredDate checkSuites(first: 1) { nodes { createdAt } } statusCheckRollup { contexts(first: 40) { totalCount nodes {
        __typename
        ... on CheckRun { databaseId name conclusion startedAt completedAt }
        ... on StatusContext { id context state createdAt }
      } } } } } }
    } }
  }
}`;

const fail = (what: string): never => { throw new BoardCollectError(`GitHub returned an unexpected ${what} for the day read`); };
const d = decodeReaders(fail);
const record = (value: unknown, what: string): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail(what);
const text = (value: unknown, what: string): string => (typeof value === 'string' ? value : fail(what));
const instant = (value: unknown, what: string): string => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : fail(what));
const maybeInstant = (value: unknown, what: string): string | null => d.nullable(value, x => instant(x, what));
const list = (value: unknown, what: string) => {
  const connection = record(value, what);
  const nodes = d.array(connection.nodes, what).map(node => record(node, what));
  return { nodes, truncated: connection.totalCount !== undefined && d.count(connection.totalCount, what) > nodes.length };
};

const PASSED: ReadonlySet<unknown> = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED: ReadonlySet<unknown> = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const result = (value: unknown): DayCheckV1['result'] => PASSED.has(value) ? 'passed' : FAILED.has(value) ? 'failed' : 'inconclusive';

function check(node: Record<string, unknown>): DayCheckV1 {
  if (node.__typename === 'StatusContext') {
    const at = instant(node.createdAt, 'status');
    const pending = node.state === 'PENDING' || node.state === 'EXPECTED';
    return { id: text(node.id, 'status'), name: text(node.context, 'status'), started_at: at, completed_at: pending ? null : at, result: pending ? null : result(node.state) };
  }
  const completed_at = maybeInstant(node.completedAt, 'check');
  return {
    id: String(d.count(node.databaseId, 'check')), name: text(node.name, 'check'), started_at: maybeInstant(node.startedAt, 'check'),
    completed_at, result: completed_at === null ? null : result(node.conclusion),
  };
}

function pullRequest(node: Record<string, unknown>): DayPullRequestV1 {
  const commits = list(node.commits, 'commits'), reviews = list(node.reviews, 'reviews'), comments = list(node.comments, 'comments');
  let checksTruncated = false;
  return {
    number: d.count(node.number, 'pull request'), title: text(node.title, 'pull request'),
    issues: list(node.closingIssuesReferences, 'issues').nodes.map(issue => d.count(issue.number, 'issue')),
    created_at: instant(node.createdAt, 'pull request'), merged_at: maybeInstant(node.mergedAt, 'pull request'), closed_at: maybeInstant(node.closedAt, 'pull request'),
    commits: commits.nodes.map((entry) => {
      const commit = record(entry.commit, 'commit');
      const contexts = commit.statusCheckRollup === null ? null : list(record(commit.statusCheckRollup, 'checks').contexts, 'checks');
      checksTruncated ||= contexts?.truncated ?? false;
      return { oid: text(commit.oid, 'commit'), authored_at: instant(commit.authoredDate, 'commit'),
        observed_at: maybeInstant(list(d.nullable(commit.checkSuites, x => x) ?? { nodes: [] }, 'check suites').nodes[0]?.createdAt ?? null, 'check suite'), checks: contexts?.nodes.map(check) ?? [] };
    }),
    reviews: reviews.nodes.map(review => ({
      id: text(review.id, 'review'), state: review.state === 'APPROVED' ? 'approved' as const : 'changes_requested' as const,
      submitted_at: instant(review.submittedAt, 'review'), head_sha: d.nullable(review.commit, commit => text(record(commit, 'review').oid, 'review')),
    })),
    comments: {
      truncated: comments.truncated,
      comments: comments.nodes.map(comment => ({
        url: text(comment.url, 'comment'), created_at: instant(comment.createdAt, 'comment'),
        author_association: text(comment.authorAssociation, 'comment'), body: text(comment.body, 'comment'),
      })),
    },
    truncated: [...(commits.truncated ? ['commits' as const] : []), ...(checksTruncated ? ['checks' as const] : []), ...(reviews.truncated || comments.truncated ? ['reviews' as const] : [])],
  };
}

/** The local calendar day, or today. The end of today is now. */
export function dayWindow(date: string | undefined, now: Date): { readonly from: Date; readonly to: Date; readonly finished: boolean } {
  const parts = date === undefined ? null : /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  const [year, month, day] = parts === null ? [now.getFullYear(), now.getMonth(), now.getDate()] : [Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])];
  const from = new Date(year, month, day);
  if ((date !== undefined && parts === null) || from.getMonth() !== month || from.getDate() !== day) throw new BoardCollectError('--date must be a calendar day such as 2027-01-01');
  if (from > now) throw new BoardCollectError('--date is in the future');
  if (now.getTime() - from.getTime() > (BOARD_DAY_MAX_AGE_DAYS + 1) * DAY_MS) throw new BoardCollectError(`--date must be in the last ${BOARD_DAY_MAX_AGE_DAYS} days`);
  const end = new Date(new Date(year, month, day + 1).getTime() - 1);
  return end < now ? { from, to: end, finished: true } : { from, to: now, finished: false };
}

/** The pull requests that merged in the window, by any author; null when GitHub did not return all of them. */
async function mergedNumbers(input: GhAsyncInput, repository: string, from: Date, to: Date): Promise<number[] | null> {
  const search = `repo:${repository} is:pr is:merged merged:${from.toISOString()}..${to.toISOString()}`;
  let after: string | null = null, total: number | null = null;
  const numbers = new Set<number>(), cursors = new Set<string>();
  for (let page = 0; page < MERGED_PAGE_LIMIT; page += 1) {
    const found = record(record(await runGraphql(args => withGhSlot(() => runGhAsync(input, args), input.signal), MERGED_QUERY, [
      { key: 'search', value: search }, ...(after === null ? [] : [{ key: 'after', value: after }]),
    ]), 'answer').search, 'search');
    const count = d.count(found.issueCount, 'search');
    if (count > MERGED_PAGE_SIZE * MERGED_PAGE_LIMIT || (total !== null && count !== total)) return null;
    total = count;
    for (const node of d.array(found.nodes, 'search')) {
      const number = d.count(record(node, 'pull request').number, 'pull request');
      if (number === 0 || numbers.has(number)) return null;
      numbers.add(number);
    }
    const info = record(found.pageInfo, 'page');
    const more = d.bool(info.hasNextPage, 'page');
    if (!more) return numbers.size === total ? [...numbers] : null;
    if (numbers.size >= total || typeof info.endCursor !== 'string' || !info.endCursor || cursors.has(info.endCursor)) return null;
    after = info.endCursor;
    cursors.add(after);
  }
  return null;
}

/** Each worker start that the lifecycle index proves, with the pull request that a later verified link gives it.
 * A receipt with two different records proves nothing. */
export function workerStarts(events: readonly IndexedEvent[]): readonly DayLaunchV1[] {
  const receipts = new Map<string,DayLaunchV1 | null>();
  const links = new Map<string,(IndexedEvent & SeatLifecycleEvent) | null>();
  for (const event of events) {
    if (event.kind !== 'seat.lifecycle' || !event.start_receipt) continue;
    const receipt = event.start_receipt.id;
    if (event.phase === 'started') {
      const fact: DayLaunchV1 = {kind:'worker',receipt:'worker-start:' + receipt,runtime:event.start_receipt.runtime,at:event.at,issues:event.issues,pull_request:event.pr,seat:event.seat,model:null};
      if (receipts.has(receipt)) {
        const prior = receipts.get(receipt);
        if (prior === null || JSON.stringify(prior) !== JSON.stringify(fact)) receipts.set(receipt,null);
      } else receipts.set(receipt,fact);
    } else if (event.phase === 'linked') {
      const prior = links.get(receipt);
      if (!links.has(receipt)) links.set(receipt,event);
      else if (prior === null || JSON.stringify(prior) !== JSON.stringify(event)) links.set(receipt,null);
    }
  }
  return [...receipts].flatMap(([receipt,fact]) => {
    if (fact === null) return [];
    const link = links.get(receipt);
    return [fact.pull_request === null && link && link.seat === fact.seat && link.start_receipt?.runtime === fact.runtime
      && link.issues[0] === fact.issues[0] && Date.parse(link.at) >= Date.parse(fact.at)
      ? {...fact,pull_request:link.pr,linked_at:link.at} : fact];
  });
}

/** One read of GitHub and of the lifecycle index for one day. It stores nothing and it does not poll. */
export async function readBoardDay(input: GhAsyncInput & { readonly date?: string; readonly now: Date; readonly expected_repository?: string }): Promise<BoardDayV1> {
  const { from, to, finished } = dayWindow(input.date, input.now);
  const local = record(await withGhSlot(() => readGhJsonAsync(input, ['api', '--hostname', 'github.com', input.expected_repository === undefined ? 'repos/{owner}/{repo}' : `repos/${input.expected_repository}`]), input.signal), 'repository');
  const repository = local.full_name;
  const repositoryId = d.count(local.id, 'repository');
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository)) throw new BoardCollectError('the local GitHub repository is unknown');
  if (input.expected_repository !== undefined && repository.toLowerCase() !== input.expected_repository) throw new BoardCollectError('the local GitHub repository changed');
  const search = `repo:${repository} is:pr updated:>=${from.toISOString()} created:<=${to.toISOString()}`;
  // The unfinished day can never be measured. Do not spend API quota on a
  // denominator that the coverage contract cannot use.
  const merged = finished ? await mergedNumbers(input, repository, from, to) : null;
  const launches: DayLaunchV1[] = [];
  let events: IndexedEvent[] = [], writerSource: 'observed' | 'missing' | 'unreadable' = 'observed';
  try {
    const recorded = readLifecycleIndex(repositoryId, input.env ?? process.env);
    if (recorded === null) writerSource = 'missing';
    else events = recorded;
  }
  catch (error) {
    if (!(error instanceof BoardCollectError)) throw error;
    writerSource = 'unreadable';
  }
  for (const event of events) {
    if (event.kind === 'seat.lifecycle' && event.phase === 'launch' && event.pr !== null && ['gatekeeper','gatekeeper-light','reviewer'].includes(event.seat)) {
      launches.push({kind:'review',receipt:'launch:' + event.at + ':' + event.seat,runtime:null,at:event.at,issues:event.issues,pull_request:event.pr,seat:event.seat,model:event.model});
    }
  }
  launches.push(...workerStarts(events).filter(start => start.pull_request !== null));
  const pulls = new Map<number, DayPullRequestV1>();
  const readSearch = async (query: string): Promise<boolean> => {
    let after: string | null = null;
    for (let page = 1; ; page += 1) {
      const data = record(await runGraphql(args => withGhSlot(() => runGhAsync(input, args), input.signal), DAY_QUERY, [
        { key: 'search', value: query }, ...(after === null ? [] : [{ key: 'after', value: after }]),
      ]), 'answer');
      const found = record(data.search, 'search');
      for (const node of d.array(found.nodes, 'search')) {
        const pr = pullRequest(record(node, 'pull request'));
        pulls.set(pr.number, pr);
      }
      const info = record(found.pageInfo, 'page');
      const more = d.bool(info.hasNextPage, 'page');
      if (!more || page === PAGE_LIMIT) return more;
      after = text(info.endCursor, 'page');
    }
  };
  const changedTruncated = await readSearch(search);
  // Open work does not disappear simply because it had no updates this day.
  const openTruncated = await readSearch(`repo:${repository} is:pr is:open created:<=${to.toISOString()}`);
  return projectBoardDay({ repository, from: from.toISOString(), to: to.toISOString(), observed_at: input.now.toISOString(), pulls: [...pulls.values()], pulls_truncated: changedTruncated || openTruncated, launches, writer_source: writerSource, merged, day_finished: finished });
}
