import { holdsSecret } from '../../core/security/secret-patterns';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { carriedPassContext } from '../../core/board/acceptance-gate/review-rules';
import { ACCEPTANCE_RECORD_HEADER } from '../../core/board/board-contract';
import { decodeBoardSeats, type BoardParentsSeatV1 } from '../../core/board/board-snapshot/parents';
import { CLAIM_HEADER, closedClaimUrls, issueClaim, parseAcceptanceRecord, protocolComments, type BoardCommentPageV1 } from '../../core/board/source';
import { NO_COORDINATOR_CLAIM, ROUTE_LABEL_PREFIX } from '../../core/board/seats-dispatch/dispatch';
import { seatTurnState } from '../../core/board/seats-dispatch/desk';
import { isReviewSeat, isWorkerSeat, ROUTING_CLASSES } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { DIRECTION_BOARD_LABEL } from '../../core/operator/direction';
import type { PM_CHAT_TOOLS, PmChatAction, PmChatSource, PmChatTurnV1 } from '../../core/operator/pm-chat';
import { changeNotice, renderInstruction, renderIssueChange, trackedIssues, type PmStatement } from '../../core/operator/pm-dispatch';
import { applyBoardEdits, BoardEditError, type BoardEdit } from '../../core/operator/whiteboard-edit';
import { parseClosingReferences } from '../../core/publication/closing-references';
import { errorMessage } from '../../core/evidence/error-message';
import { newestComments, type GithubGet } from './github-read';
import type { GithubWrite } from './github-write';
import { toolInput, type HostTool } from './host-tools';
import { WHITEBOARD_PM } from './whiteboard-store';

/**
 * The tools with which the PM coordinates: it writes issues and starts the
 * commands of rh that dispatch, review and merge. The rules of those commands
 * decide; nothing here can pass them. An order names one issue or one pull
 * request of this repository, and no command line, tool, permission or path.
 */

export class PmWorkNotSubmitted extends Error {}

export interface PmWorkerSelection {
  readonly repository_id: string;
  readonly issue: number;
  readonly seat: string;
}

export interface PmWorkPorts {
  /** `rh <argv>` in the primary checkout of the repository. The output of a refused command stays readable. */
  readonly run_rh: (argv: readonly string[], signal: AbortSignal) => Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly not_submitted?: true }>;
  /** True when the agent of a terminal is gone and only its shell is left. */
  readonly agent_ended: (terminal: string) => Promise<boolean>;
  readonly send: (terminal: string, text: string, expected?: PmWorkerSelection) => Promise<unknown>;
  readonly stop: (terminal: string) => Promise<unknown>;
}

export interface PmDispatchContext {
  readonly github: () => string | null;
  readonly home: string;
  readonly repository_database_id?: string;
  readonly get: GithubGet;
  readonly write: GithubWrite;
  readonly ports: PmWorkPorts;
  readonly source: () => PmChatSource | null;
  readonly turns: () => readonly PmChatTurnV1[];
  readonly acted: (action: PmChatAction) => void;
  /** One actual runtime call may be reconciled by its existing durable source receipt. */
  readonly runtime_observed: (urls: string | readonly string[]) => boolean;
  /** The returned command result proves there was no new runtime mutation. */
  readonly runtime_none: () => void;
}

interface Issue {
  readonly id: number;
  readonly number: number;
  readonly url: string;
  readonly state: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly parent: number | null;
}

class Refusal extends Error {
  constructor(readonly code: string, readonly detail?: string) { super(code); }
}

type Name = Exclude<typeof PM_CHAT_TOOLS[number], 'read_board' | 'change_board' | 'read_issue' | 'search_issues' | 'list_documents' | 'read_document'>;

const TITLE_MAX_CHARS = 256;
const BODY_MAX_CHARS = 60_000;
const TIERS = ['low', 'medium', 'high'] as const;
const TIER_LABEL_PREFIX = 'tier:';
const SOURCE = /^https:\/\/[^\s()<>]{1,500}$/u;
const MODULE = /^[A-Za-z0-9][\w.:-]{0,127}$/u;
const ISSUE_FIELDS = '{id, number, state, url: .html_url, body: (.body // ""), labels: [.labels[].name], parent_url: .parent_issue_url, pull_request: (.pull_request != null)}';
const COMMENT_URL = '{url: .html_url}';

const statementInput = (description: string) => ({ ...toolInput({
  text: { type: 'string' }, source: { type: 'string', description: 'The https address of the page that it comes from: the issue, or the comment with the decision.' },
}, ['text', 'source']), description });
const labelInputs = {
  parent: { type: 'integer', minimum: 1, description: 'The parent issue. Work starts only from an issue that has one.' },
  route: { type: 'string', enum: [...ROUTING_CLASSES], description: 'The class of the work; it selects the agent.' },
  tier: { type: 'string', enum: [...TIERS], description: 'The risk of the change; it sets the review.' },
};

const line = (value: unknown): string => (typeof value === 'string' && value.trim() !== '' ? value.replace(/\s+/gu, ' ').trim() : invalid());
const text = (value: unknown): string => (typeof value === 'string' && value.trim() !== '' && [...value].length <= BODY_MAX_CHARS ? value.replace(/\r\n?/gu, '\n').trim() : invalid());
const id = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid());
const optional = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === undefined || value === null ? null : read(value));
const rows = <T>(value: unknown, read: (value: unknown) => T): readonly T[] => (Array.isArray(value) && value.length <= 40 ? value.map(read) : invalid());
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown): T => values.find(each => each === value) ?? invalid();
const statement = (value: unknown): PmStatement => (isRecord(value) && typeof value.source === 'string' && SOURCE.test(value.source) ? { text: line(value.text), source: value.source } : invalid('Each statement needs its text and the https address of its source.'));
const moduleName = (value: unknown): string => (typeof value === 'string' && MODULE.test(value) ? value : invalid('A module is a name, not a path.'));
const edit = (value: unknown): BoardEdit => (isRecord(value) && typeof value.old_text === 'string' && typeof value.new_text === 'string' ? { old_text: value.old_text, new_text: value.new_text } : invalid());
function invalid(detail?: string): never { throw new Refusal('invalid_input', detail); }

const answer = (value: unknown) => JSON.stringify(value);

/** `Affects:` and the notice name an issue once. */
const unique = (numbers: readonly number[]) => [...new Set(numbers)];

export function pmDispatchTools(context: PmDispatchContext): readonly (HostTool & { readonly name: Name })[] {
  const { get, write, ports } = context;
  const name = () => context.github() ?? (() => { throw new Refusal('github_unknown'); })();
  const itemUrl = (kind: 'issues' | 'pull', number: number) => `https://github.com/${name()}/${kind}/${number}`;

  /** An issue is as public as the repository. */
  const publicText = (value: string): string => {
    if (holdsSecret(value) || value.includes(context.home)) throw new Refusal('private_text', 'The repository can be public. Leave out credentials and paths of this computer.');
    return value;
  };

  const issueOf = async (number: number, signal: AbortSignal): Promise<Issue> => {
    const own = await get([`repos/${name()}/issues/${number}`, '--jq', ISSUE_FIELDS], signal);
    if (!isRecord(own) || typeof own.body !== 'string' || !Array.isArray(own.labels) || typeof own.id !== 'number' || typeof own.state !== 'string') throw new Refusal('not_readable', `GitHub did not give issue #${number}.`);
    if (own.pull_request === true) throw new Refusal('not_an_issue', `#${number} is a pull request.`);
    // A moved issue answers with its new repository.
    if (String(own.url).toLowerCase() !== itemUrl('issues', number).toLowerCase()) throw new Refusal('other_repository');
    if (own.labels.includes(DIRECTION_BOARD_LABEL)) throw new Refusal('whiteboard_issue', 'This is the whiteboard. Only change_board changes it, and no work starts from it.');
    const parent = typeof own.parent_url === 'string' ? /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/u.exec(own.parent_url) : null;
    return { id: own.id, number, url: itemUrl('issues', number), state: own.state, body: own.body, labels: own.labels.map(String), parent: parent?.[1]!.toLowerCase() === name().toLowerCase() ? Number(parent[2]) : null };
  };

  const comment = async (number: number, body: string, signal: AbortSignal): Promise<string> => {
    const made = await write('POST', `repos/${name()}/issues/${number}/comments`, { body }, COMMENT_URL, signal);
    if (!isRecord(made) || typeof made.url !== 'string') throw new Refusal('write_failed', `GitHub did not confirm the comment on #${number}. Read it before you try again.`);
    return made.url;
  };

  const comments = async (number: number, signal: AbortSignal): Promise<BoardCommentPageV1> => {
    const page = await newestComments(get, name(), number, signal);
    if (page === null) throw new Refusal('not_readable', `GitHub did not give the comments of #${number}.`);
    return page;
  };

  const seats = async (signal: AbortSignal): Promise<readonly BoardParentsSeatV1[]> => {
    const result = await ports.run_rh(['board', 'seats', '--json'], signal);
    if (!result.ok) throw new Refusal('terminals_unknown', result.stderr.trim());
    try {
      const read = decodeBoardSeats(JSON.parse(result.stdout));
      if (context.repository_database_id !== undefined && read.repository_id !== context.repository_database_id) throw new Error('repository_mismatch');
      return read.seats;
    } catch { throw new Refusal('terminals_unknown'); }
  };
  const workers = (all: readonly BoardParentsSeatV1[], issue: number) => all.filter(each => each.seat_status === 'observed' && isWorkerSeat(each.seat) && each.issue === issue);

  /** Tells each worker of the issues. A worker that could not be told is named, never left out. */
  const tell = async (issues: readonly number[], changed: number, url: string, signal: AbortSignal) => {
    const told: number[] = [];
    const not_told: { readonly issue: number; readonly why: string }[] = [];
    let live: readonly BoardParentsSeatV1[];
    try {
      live = await seats(signal);
    } catch (error) {
      return { told, not_told: issues.map(issue => ({ issue, why: `The terminals are not readable now: ${error instanceof Refusal ? error.detail ?? error.code : errorMessage(error)}` })) };
    }
    for (const issue of issues) {
      const own = workers(live, issue);
      if (own.length === 0) not_told.push({ issue, why: 'No worker runs for this issue.' });
      for (const worker of own) {
        try {
          if (await ports.agent_ended(worker.address)) {
            not_told.push({ issue, why: 'The worker has ended. Only its shell is open.' });
            continue;
          }
          await ports.send(worker.address, changeNotice(issue, changed, url),
            context.repository_database_id === undefined ? undefined : { repository_id: context.repository_database_id, issue, seat: worker.seat });
          told.push(issue);
        } catch (error) {
          not_told.push({ issue, why: errorMessage(error) });
        }
      }
    }
    return { told: unique(told), not_told };
  };

  const setParent = async (parent: number, child: Issue, signal: AbortSignal): Promise<void> => {
    const linked = await write('POST', `repos/${name()}/issues/${parent}/sub_issues`, { sub_issue_id: child.id, replace_parent: true }, '{id}', signal);
    if (!isRecord(linked) || linked.id !== child.id || (await issueOf(child.number, signal)).parent !== parent) throw new Refusal('parent_failed', `#${child.number} exists, but GitHub did not put it under #${parent}. Set the parent again with change_issue.`);
  };
  const openParent = async (number: number, signal: AbortSignal) => {
    if ((await issueOf(number, signal)).state !== 'open') throw new Refusal('parent_closed');
  };

  const labelsOf = (input: Readonly<Record<string, unknown>>, before: readonly string[]): readonly string[] => {
    const set = [
      [ROUTE_LABEL_PREFIX, optional(input.route, oneOf(ROUTING_CLASSES))] as const, [TIER_LABEL_PREFIX, optional(input.tier, oneOf(TIERS))] as const,
    ].filter(([, value]) => value !== null);
    return [...before.filter(label => !set.some(([prefix]) => label.startsWith(prefix))), ...set.map(([prefix, value]) => `${prefix}${value}`)];
  };

  /** The parent whose board decides about a pull request: the one of an issue that it closes. */
  const pullRequest = async (number: number, signal: AbortSignal) => {
    const pr = await get([`repos/${name()}/pulls/${number}`, '--jq', '{state, merged, head: .head.sha, body: (.body // "")}'], signal);
    if (!isRecord(pr) || typeof pr.body !== 'string' || typeof pr.head !== 'string') throw new Refusal('not_readable', `GitHub did not give pull request #${number}.`);
    const own = `${name().toLowerCase()}#`;
    const issues = parseClosingReferences(name(), pr.body).references.filter(each => each.startsWith(own)).map(each => Number(each.slice(own.length)));
    let parent: number | null = null;
    for (const issue of issues) parent ??= (await issueOf(issue, signal)).parent;
    return { state: String(pr.state), merged: pr.merged === true, head: pr.head, issues, parent };
  };
  const openPullRequest = async (number: number, signal: AbortSignal) => {
    const pr = await pullRequest(number, signal);
    if (pr.state !== 'open') throw new Refusal('not_open', pr.merged ? `#${number} is merged.` : `#${number} is closed.`);
    if (pr.parent === null) throw new Refusal('no_parent', `#${number} closes no issue that has a parent issue. rh reads the review and the merge rules from the board of the parent, so set it with change_issue.`);
    return { ...pr, parent: pr.parent };
  };

  const said = ({ stdout, stderr }: { readonly stdout: string; readonly stderr: string }) => [stdout, stderr].map(each => each.trim()).filter(each => each !== '').join('\n');

  const createIssue = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const title = publicText(line(input.title));
    if ([...title].length > TITLE_MAX_CHARS) invalid(`The title has more than ${TITLE_MAX_CHARS} characters.`);
    const body = publicText(text(input.body));
    const labels = labelsOf(input, []);
    const parent = optional(input.parent, id);
    if (parent !== null) await openParent(parent, signal);
    const made = await write('POST', `repos/${name()}/issues`, { title, body, labels }, '{id, number}', signal);
    if (!isRecord(made) || typeof made.number !== 'number' || typeof made.id !== 'number') throw new Refusal('write_failed', 'GitHub did not confirm the new issue. Search for it before you try again.');
    const url = itemUrl('issues', made.number);
    context.acted({ kind: 'issue_created', number: made.number, url, text: title, parent, issues: [] });
    if (parent !== null) await setParent(parent, { id: made.id, number: made.number, url, state: 'open', body, labels, parent: null }, signal);
    return { created: made.number, url };
  };

  const changeIssue = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const edits = optional(input.edits, value => rows(value, edit)) ?? [];
    const words = optional(input.comment, text);
    const under = optional(input.parent, id);
    const affects = unique([number, ...(optional(input.affects, value => rows(value, id)) ?? [])]);
    const issue = await issueOf(number, signal);
    const labels = labelsOf(input, issue.labels);
    const parent = under === issue.parent ? null : under;
    const relabel = labels.length !== issue.labels.length || labels.some(label => !issue.labels.includes(label));
    if (edits.length === 0 && words === null && parent === null && !relabel) invalid('Nothing changes.');
    if (parent !== null) {
      if (parent === number) invalid('An issue is not its own parent.');
      await openParent(parent, signal);
    }
    let url: string | null = null;
    let written = words;
    if (edits.length > 0) {
      const why = line(input.why);
      const before = issue.body.replace(/\r\n?/gu, '\n');
      const after = applyBoardEdits(before, edits);
      publicText(edits.map(each => each.new_text).join('\n'));
      const report = renderIssueChange({ edits, why, affects });
      publicText(words === null ? report : `${report}\n\n${words}`);
      // The report comes first, so no change stands without the old words.
      written = words === null ? report : `${report}\n\n${words}`;
      url = await comment(number, written, signal);
      const withdraw = () => comment(number, `The change in ${url} did not go into the issue.`, signal);
      if ((await issueOf(number, signal)).body !== issue.body) {
        await withdraw();
        throw new Refusal('issue_changed', 'Somebody changed the issue. Read it again.');
      }
      await write('PATCH', `repos/${name()}/issues/${number}`, { body: after }, '{number}', signal);
      if ((await issueOf(number, signal)).body.replace(/\r\n?/gu, '\n').trimEnd() !== after.trimEnd()) {
        await withdraw();
        throw new Refusal('write_failed', 'GitHub did not take the new text of the issue.');
      }
    } else if (words !== null) url = await comment(number, publicText(words), signal);
    let incomplete: string | undefined;
    try {
      if (relabel) {
        const result = await write('PATCH', `repos/${name()}/issues/${number}`, { labels }, '{number}', signal);
        const observed = result === null ? null : await issueOf(number, signal);
        if (observed === null || observed.labels.length !== labels.length || labels.some(label => !observed.labels.includes(label))) throw new Refusal('write_failed', 'GitHub did not take the labels.');
      }
      if (parent !== null) await setParent(parent, issue, signal);
    } catch (error) {
      // The words are on the issue, so its workers must still get them.
      if (url === null || !(error instanceof Refusal)) throw error;
      incomplete = error.detail ?? error.code;
    }
    // Labels and the parent are for the coordination. Only new words concern a worker.
    const notice = url === null ? { told: [], not_told: [] } : await tell(affects, number, url, signal);
    context.acted({ kind: 'issue_changed', number, url: url ?? issue.url, text: written ?? [...(relabel ? labels : []), ...(parent === null ? [] : [`#${parent}`])].join(', '), parent, issues: notice.told });
    return { changed: number, url: url ?? issue.url, ...notice, ...(incomplete === undefined ? {} : { incomplete }), ...(notice.told.length === 0 ? {} : { note: 'Nobody has confirmed yet. You get the confirmation, or its absence, as news.' }) };
  };

  const dispatchIssue = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const done = rows(input.done_when, statement);
    if (done.length === 0) invalid('Say when the work counts as done.');
    const instruction = publicText(renderInstruction({ goal: statement(input.goal), limits: rows(input.limits, statement), done_when: done, modules: optional(input.modules, value => rows(value, moduleName)) ?? [] }));
    const { state, parent } = await issueOf(number, signal);
    if (state !== 'open') throw new Refusal('issue_closed');
    if (parent === null) throw new Refusal('no_parent', `#${number} has no parent issue. rh starts work from the board of a parent, so set one with change_issue, or create one for this goal.`);
    const dispatch = ['board', 'dispatch', '--parent', String(parent), '--issues', String(number)];
    // The rules of rh are asked first, so a refused start leaves no instruction on the issue.
    let plan = await ports.run_rh([...dispatch, '--dry-run'], signal);
    if (!plan.ok && plan.stderr.includes(NO_COORDINATOR_CLAIM)) {
      await comment(parent, [
        CLAIM_HEADER, 'Status: active', 'Role: coordinator', `Agent: claude, session ${WHITEBOARD_PM}`, 'Branch: none',
        `Scope: coordination of the sub-issues of #${parent}`, 'Not in scope: code changes, releases, deployments and credentials',
      ].join('\n'), signal);
      plan = await ports.run_rh([...dispatch, '--dry-run'], signal);
    }
    if (!plan.ok || !new RegExp(`^#${number} ready on `, 'mu').test(plan.stdout)) throw new Refusal('not_started', said(plan));
    const url = await comment(number, instruction, signal);
    const run = await ports.run_rh([...dispatch, '--json'], signal);
    let receipt: unknown;
    try { receipt = JSON.parse(run.stdout); } catch { receipt = null; }
    const decoded = isRecord(receipt) && receipt.kind === 'repo-harness.dispatch-result' && typeof receipt.text === 'string' && Array.isArray(receipt.started) ? receipt : null;
    const display = decoded === null ? said(run) : String(decoded.text).trim();
    if (!run.ok || !new RegExp(`^#${number} started on `, 'mu').test(display)) throw new Refusal('not_started', `The instruction is on the issue: ${url}\n${display}`);
    // The CLI returns claim_url from runDispatch only when startup completed. No need to infer it from a seat's name.
    const started = decoded?.started as readonly unknown[] | undefined;
    if (started?.length === 1 && isRecord(started[0]) && started[0].issue === number && typeof started[0].seat === 'string'
      && typeof started[0].claim_url === 'string' && started[0].claim_url.startsWith(`${itemUrl('issues', number)}#issuecomment-`)) {
      context.runtime_observed(started[0].claim_url);
    }
    context.acted({ kind: 'dispatched', number, url, text: instruction, parent, issues: [] });
    return { started: number, instruction: url, rh: display };
  };

  const stopWork = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const work = trackedIssues(context.turns()).find(each => each.issue === number);
    if (work === undefined) throw new Refusal('not_yours', `You did not dispatch #${number}, or its work has ended.`);
    const page = await comments(number, signal);
    const claim = issueClaim(page, number);
    if (claim.status === 'unknown') throw new Refusal('claim_unknown', 'The claim on the issue is not readable, so nothing is stopped.');
    // rh posts the claim of a dispatch after its instruction. When that claim is closed, a newer one is somebody else's.
    const instructed = page.comments.findIndex(each => each.url === work.url);
    const first = protocolComments({ ...page, comments: page.comments.slice(instructed + 1) }, CLAIM_HEADER)[0];
    if (claim.status === 'active' && first !== undefined && first.url !== claim.url && closedClaimUrls(page).has(first.url)) throw new Refusal('not_yours', `Your work on #${number} has ended, and somebody else works on it: ${claim.url}`);
    let terminals = 0;
    for (const worker of workers(await seats(signal), number)) {
      try {
        // A shell that outlived its agent can be in use by the owner.
        if (await ports.agent_ended(worker.address)) continue;
        await ports.stop(worker.address);
        terminals += 1;
      } catch (error) { throw new Refusal('not_stopped', errorMessage(error)); }
    }
    const url = claim.status === 'active' ? await comment(number, `repo-harness issue claim status\nClaim: ${claim.url}\nStatus: released`, signal) : itemUrl('issues', number);
    context.acted({ kind: 'stopped', number, url, text: '', parent: null, issues: [] });
    return { stopped: number, terminals, code: 'What the worker wrote stays in its worktree on this computer.' };
  };

  const reviewPullRequest = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const url = itemUrl('pull', number);
    const { parent } = await openPullRequest(number, signal);
    const reviewers = (await seats(signal)).filter(each => each.seat_status === 'observed' && isReviewSeat(each.seat) && each.pr === number);
    const collected: string[] = [];
    for (const { address } of reviewers.filter(each => seatTurnState(each.status) === 'over')) {
      const result = await ports.run_rh(['review', 'collect', '--seat', address, '--pr', String(number), '--json'], signal);
      collected.push(said(result));
      let record: unknown;
      try { record = JSON.parse(result.stdout); } catch { record = null; }
      if (result.ok && isRecord(record) && typeof record.record_url === 'string') {
        if (record.record_url.startsWith(`${itemUrl('pull', number)}#issuecomment-`) || record.record_url.startsWith(`${itemUrl('issues', number)}#issuecomment-`)) context.runtime_observed(record.record_url);
        context.acted({ kind: 'review_recorded', number, url: record.record_url, text: '', parent: null, issues: [] });
      }
    }
    if (reviewers.some(each => seatTurnState(each.status) !== 'over')) return { review: 'A reviewer still works. You get the end as news.', collected };
    // rh knows whether the head still needs a review, and who may give it.
    const run = await ports.run_rh(['board', 'review', '--parent', String(parent), '--pr', String(number), '--json'], signal);
    let receipt: unknown;
    try { receipt = JSON.parse(run.stdout); } catch { receipt = null; }
    const decoded = isRecord(receipt) && receipt.kind === 'repo-harness.review-result' && typeof receipt.text === 'string'
      && Array.isArray(receipt.started) && Array.isArray(receipt.refused) ? receipt : null;
    const display = decoded === null ? said(run) : String(decoded.text).trim();
    const started = run.ok ? /^PR #\d+ (.*\bstarted on .*)$/mu.exec(display)?.[1] : undefined;
    if (run.ok && decoded !== null) {
      const markers = decoded.started as readonly unknown[];
      if (markers.length === 0 && (decoded.refused as readonly unknown[]).length === 0) context.runtime_none();
      else if (markers.length > 0 && (decoded.refused as readonly unknown[]).length === 0
        && markers.every(marker => isRecord(marker) && marker.pr === number && typeof marker.marker_url === 'string'
          && (marker.marker_url.startsWith(`${itemUrl('pull', number)}#issuecomment-`) || marker.marker_url.startsWith(`${itemUrl('issues', number)}#issuecomment-`)))) {
        // One review command may launch more than one seat; all marker references need to land.
        context.runtime_observed(markers.map(marker => (marker as { marker_url: string }).marker_url));
      }
    }
    if (started !== undefined) context.acted({ kind: 'review_started', number, url, text: started, parent: null, issues: [] });
    return { review: display, collected };
  };

  /** Who accepted the head, from the records that rh writes. Null for a pull request that rh merges without one. */
  const acceptedBy = async (number: number, head: string, signal: AbortSignal): Promise<string | null> => {
    const page = await comments(number, signal);
    // In a fix round only the seat that failed reviews again, and rh carries the PASS of the other one.
    const carried = new Set(carriedPassContext({ head_sha: head, comments: page }).rows.map(row => JSON.stringify(row)));
    const names = protocolComments(page, ACCEPTANCE_RECORD_HEADER)
      .flatMap(record => (parseAcceptanceRecord(record) ?? []).map(row => ({ row, url: record.url })))
      .filter(({ row }) => row.verdict === 'PASS' && (row.subject_sha === head || carried.has(JSON.stringify(row)))).map(({ row, url }) => `${row.seat ?? 'reviewer'}${row.model === null ? '' : ` (${row.model})`}: ${url}`);
    return names.length === 0 ? null : names.join('\n');
  };

  const mergePullRequest = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const { parent, issues, head } = await openPullRequest(number, signal);
    // rh reads the acceptance record and the checks of the head from GitHub now, and it pins the head that it merges.
    const run = await ports.run_rh(['board', 'merge', '--parent', String(parent), '--pr', String(number)], signal);
    const after = await get([`repos/${name()}/pulls/${number}`, '--jq', '{merged, head: .head.sha}'], signal);
    // rh answers yes only after its own readback, so a failed read here does not hide a merge.
    if (isRecord(after) ? after.merged !== true : !run.ok) throw new Refusal('not_merged', said(run));
    if (isRecord(after) && after.merged === true) context.runtime_observed(itemUrl('pull', number));
    const by = await acceptedBy(number, isRecord(after) ? String(after.head) : head, signal).catch(() => 'not readable now');
    context.acted({ kind: 'merged', number, url: itemUrl('pull', number), text: by ?? '', parent: null, issues });
    const cleanup = await ports.run_rh(['board', 'closeout', '--pr', String(number)], signal);
    let cleanupReceipt: unknown;
    try { cleanupReceipt = JSON.parse(cleanup.stdout); } catch { cleanupReceipt = null; }
    if (cleanup.ok && isRecord(cleanupReceipt) && cleanupReceipt.kind === 'repo-harness.board-closeout'
      && cleanupReceipt.pr === number && isRecord(cleanupReceipt.worktree) && cleanupReceipt.worktree.outcome === 'removed'
      && cleanupReceipt.worktree.checkout_present === false && cleanupReceipt.worktree.branch_present === false
      && Array.isArray(cleanupReceipt.panes) && cleanupReceipt.panes.every(pane => isRecord(pane) && pane.outcome === 'closed')
      && Array.isArray(cleanupReceipt.stale_terminals) && cleanupReceipt.stale_terminals.every(pane => isRecord(pane) && pane.outcome === 'closed')) {
      context.runtime_observed(itemUrl('pull', number));
    }
    return { merged: number, accepted_by: by ?? 'Nobody: rh merges a change of low risk on green checks, without a review.', ...(cleanup.ok ? {} : { cleanup_incomplete: said(cleanup) }) };
  };

  // The shared PM tool factory serializes and settles mutating calls, including board changes.
  const tool = <N extends Name>(own: N, description: string, inputSchema: HostTool['inputSchema'], run: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<unknown>): HostTool & { readonly name: N } => ({
    name: own, description, inputSchema,
    handler: async (input, { signal }) => {
      const source = context.source();
      if (source !== 'typed' && source !== 'work') return refused('no_change_in_this_turn');
      try {
        return answer(await run(input, signal));
      } catch (error) {
        if (error instanceof Refusal) return refused(error.code, error.detail);
        if (error instanceof BoardEditError) return refused('invalid_edit', error.message.replaceAll('the board', 'the issue'));
        throw error;
      }
    },
  });
  const refused = (code: string, detail?: string): CallToolResult =>
    ({ content: [{ type: 'text', text: answer({ refused: code, ...(detail === undefined || detail === '' ? {} : { detail }) }) }], isError: true });
  const number = { type: 'integer', minimum: 1 };

  return [
    tool('create_issue', 'Creates an issue in this repository. The body says the goal, the scope, what is out of scope and when it counts as done.', toolInput({
      title: { type: 'string' }, body: { type: 'string', description: 'Markdown. It is as public as the repository.' }, ...labelInputs,
    }, ['title', 'body']), createIssue),
    tool('change_issue', 'Changes the text of an issue or comments on it, and sets its parent, route and tier. A change of the text posts a comment with the old and the new words. The worker of the issue and of each affected issue gets a message and must confirm it.', toolInput({
      number,
      edits: { type: 'array', items: toolInput({ old_text: { type: 'string' }, new_text: { type: 'string' } }, ['old_text', 'new_text']), description: 'Each edit replaces one exact text, which occurs once in the body.' },
      why: { type: 'string', description: 'The reason of the edits, with the link to the decision.' },
      comment: { type: 'string', description: 'Words for the issue, for example an answer to its worker.' },
      affects: { type: 'array', items: number, description: 'Other issues that the change concerns.' },
      ...labelInputs,
    }, ['number']), changeIssue),
    tool('dispatch_issue', 'Starts a coding agent on one issue through rh, which selects the agent and its worktree. The instruction goes on the issue as a comment, and the worker reads it first.', toolInput({
      number,
      goal: statementInput('The part of the goal that this work serves.'),
      limits: { type: 'array', items: statementInput('A decided or a dropped entry of the whiteboard that limits this work.') },
      done_when: { type: 'array', minItems: 1, items: statementInput('One scenario that shows that the work is done.') },
      modules: { type: 'array', items: { type: 'string' }, description: 'The names of the modules that the work changes.' },
    }, ['number', 'goal', 'limits', 'done_when']), dispatchIssue),
    tool('stop_work', 'Stops the agent of an issue that you dispatched and releases its claim. Its code stays on this computer.', toolInput({ number }, ['number']), stopWork),
    tool('review_pull_request', 'Has another agent review a pull request, or collects the result of a review that has ended. rh selects the reviewer, never the agent that wrote the code.', toolInput({ number }, ['number']), reviewPullRequest),
    tool('merge_pull_request', 'Merges a pull request through rh. rh reads the acceptance and the checks of the newest commit from GitHub and refuses without them.', toolInput({ number }, ['number']), mergePullRequest),
  ];
}
