import type { PmContinuation } from './pm-continuation';
import { holdsSecret } from '../../core/security/secret-patterns';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { decodeBoardSeats, type BoardParentsSeatV1 } from '../../core/board/board-snapshot/parents';
import { CLAIM_HEADER, field, issueClaim, protocolComments, isObservedLocalWriteComment, type BoardCommentPageV1 } from '../../core/board/source';
import { NO_COORDINATOR_CLAIM, ROUTE_LABEL_PREFIX } from '../../core/board/seats-dispatch/dispatch';
import { seatTurnState } from '../../core/board/seats-dispatch/desk';
import { isReviewSeat, ROUTING_CLASSES } from '../../core/board/seats-settings';
import { isRecord } from '../../core/evidence/is-record';
import { DIRECTION_BOARD_LABEL } from '../../core/operator/direction';
import { FEATURE_LABEL_PREFIX, featureText, findFeature, type FoundFeature } from '../../core/operator/feature-tree-view';
import type { FeatureTreeCache } from './feature-tree-collector';
import type { PmDispatchToolName, PmChatAction, PmChatSource, PmChatTurnV1 } from '../../core/operator/pm-chat';
import { renderInstruction, renderIssueChange, type PmStatement } from '../../core/operator/pm-dispatch';
import {renderIssueNotice,type PmWorkerNotice,type PmWorkerNoticeReceipt} from '../../core/board/pm-worker-notice';
import { applyBoardEdits, BoardEditError, type BoardEdit } from '../../core/operator/whiteboard-edit';
import { parseClosingReferences } from '../../core/publication/closing-references';
import { parseScopeChangeComment, PM_MODULE_NAME, WORK_INTENTS, WORK_INTENT_GUIDANCE } from '../../core/board/pm-work-intent';
import { errorMessage } from '../../core/evidence/error-message';
import { newestComments, type GithubGet } from './github-read';
import type { GithubWrite } from './github-write';
import { toolInput, type HostTool } from './host-tools';
import { WHITEBOARD_PM } from './whiteboard-store';

/**
 * The tools with which the PM coordinates: it writes issues and starts the
 * commands of rh that dispatch and review. The rules of those commands
 * decide; nothing here can pass them. An order names one issue or one pull
 * request of this repository, and no command line, tool, permission or path.
 */

export interface PmWorkPorts {
  /** `rh <argv>` in the registered project. */
  readonly run_rh: (argv: readonly string[], signal: AbortSignal) => Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly not_submitted?: true }>;
  /** No terminal address or arbitrary text crosses this port. */
  readonly notice: (target:PmWorkerNotice,signal:AbortSignal)=>Promise<PmWorkerNoticeReceipt>;
}

export interface PmDispatchContext {
  readonly github: () => string | null;
  readonly home: string;
  readonly repository_id: string;
  readonly repository_database_id?: string;
  readonly features?: () => FeatureTreeCache;
  readonly get: GithubGet;
  readonly write: GithubWrite;
  readonly ports: PmWorkPorts;
  readonly source: () => PmChatSource | null;
  readonly continuation?: PmContinuation;
  readonly verify_continuation?: (signal:AbortSignal)=>Promise<PmContinuation|null>;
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

type Name = PmDispatchToolName;

const TITLE_MAX_CHARS = 256;
const BODY_MAX_CHARS = 60_000;
const TIERS = ['low', 'medium', 'high'] as const;
const TIER_LABEL_PREFIX = 'tier:';
const SOURCE = /^https:\/\/[^\s()<>]{1,500}$/u;
const ISSUE_FIELDS = '{id, number, state, url: .html_url, body: (.body // ""), labels: [.labels[].name], parent_url: .parent_issue_url, pull_request: (.pull_request != null)}';
const COMMENT_URL = '{url: .html_url}';

const statementInput = (description: string) => ({ ...toolInput({
  text: { type: 'string' }, source: { type: 'string', description: 'The https address of the page that it comes from: the issue, or the comment with the decision.' },
}, ['text', 'source']), description });
const labelInputs = {
  parent: { type: 'integer', minimum: 1, description: 'The parent issue. Work starts only from an issue that has one.' },
  route: { type: 'string', enum: [...ROUTING_CLASSES], description: 'The class of the work; it selects the agent.' },
  tier: { type: 'string', enum: [...TIERS], description: 'The risk of the change; it informs review.' },
  feature_id: { type: 'string', description: 'Link the verified existing, non-cancelled leaf when one exists. Omit for owner-decided greenfield work with a sourced scenario, internal repairs, or to preserve existing labels; distill confirmed new results into the tree after evidence.' },
};

const line = (value: unknown): string => (typeof value === 'string' && value.trim() !== '' ? value.replace(/\s+/gu, ' ').trim() : invalid());
const text = (value: unknown): string => (typeof value === 'string' && value.trim() !== '' && [...value].length <= BODY_MAX_CHARS ? value.replace(/\r\n?/gu, '\n').trim() : invalid());
const id = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid());
const optional = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === undefined || value === null ? null : read(value));
const rows = <T>(value: unknown, read: (value: unknown) => T): readonly T[] => (Array.isArray(value) && value.length <= 40 ? value.map(read) : invalid());
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown): T => values.find(each => each === value) ?? invalid();
const statement = (value: unknown): PmStatement => (isRecord(value) && typeof value.source === 'string' && SOURCE.test(value.source) ? { text: line(value.text), source: value.source } : invalid('Each statement needs its text and the https address of its source.'));
const moduleName = (value: unknown): string => (typeof value === 'string' && PM_MODULE_NAME.test(value) ? value : invalid('A module is a name, not a path.'));
const edit = (value: unknown): BoardEdit => (isRecord(value) && typeof value.old_text === 'string' && typeof value.new_text === 'string' ? { old_text: value.old_text, new_text: value.new_text } : invalid());
function invalid(detail?: string): never { throw new Refusal('invalid_input', detail); }

const answer = (value: unknown) => JSON.stringify(value);

/** `Affects:` and the notice name an issue once. */
const unique = (numbers: readonly number[]) => [...new Set(numbers)];

export function pmDispatchTools(context: PmDispatchContext): { readonly [N in Name]: HostTool & { readonly name: N } } {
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
  /** Resolve the current exact canonical writer claim and its bundle lead, never infer from a displayed pane. */
  const noticeTarget=async(target:number,changed:number,url:string,signal:AbortSignal):Promise<PmWorkerNotice|null>=>{
    const page=await comments(target,signal);
    const current=issueClaim(page,target);
    if(current.status!=='active'||current.role!=='writer'||!current.branch||current.branch==='none')return null;
    const members=current.bundle??[target];
    const first=protocolComments(page,CLAIM_HEADER).find(each=>each.url===current.url);
    const coordinator=first&&field(first.body,'Coordinator');
    if(!coordinator)return null;
    const claim_urls:string[]=[];
    for(const issue of members){
      const source=issue===target?page:await comments(issue,signal),claim=issueClaim(source,issue);
      if(claim.status!=='active'||claim.role!=='writer'||claim.branch!==current.branch
        ||JSON.stringify(claim.bundle??[issue])!==JSON.stringify(members))return null;
      const record=protocolComments(source,CLAIM_HEADER).find(each=>each.url===claim.url);
      if(!record||field(record.body,'Coordinator')!==coordinator||!claim.url.startsWith(itemUrl('issues',issue)+'#issuecomment-'))return null;
      claim_urls.push(claim.url);
    }
    return {target_issue:target,changed_issue:changed,report_url:url,lead_issue:members[0]!,claim_urls};
  };
  const tell = async (issues: readonly number[], changed: number, url: string, signal: AbortSignal) => {
    const admitted:number[]=[];
    const not_told:{issue:number;why:string}[]=[];
    const notices:{issue:number;status:PmWorkerNoticeReceipt['status'];message_id?:string}[]=[];
    let report:ReturnType<typeof parseScopeChangeComment>=null;
    try {
      const page=await comments(changed,signal);
      const record=page.comments.find(each=>each.url===url&&isObservedLocalWriteComment(each));
      report=record?parseScopeChangeComment(record):null;
    }catch{/* Canonical report read failed; no worker notice is submitted. */}
    for(const issue of issues){
      if(!report?.affects.includes(issue)){not_told.push({issue,why:'Scope-change report could not be verified.'});notices.push({issue,status:'pending'});continue;}
      let target:PmWorkerNotice|null=null;
      try {target=await noticeTarget(issue,changed,url,signal);}catch{/* No submission without exact claim evidence. */}
      if(!target){not_told.push({issue,why:'No exact active writer claim could be verified.'});notices.push({issue,status:'pending'});continue;}
      try {
        const result=await ports.notice(target,signal);
        if('message_id' in result){
          admitted.push(issue);notices.push({issue,status:result.status,message_id:result.message_id});
        }else{not_told.push({issue,why:result.reason});notices.push({issue,status:result.status});}
      } catch(error){not_told.push({issue,why:errorMessage(error)});notices.push({issue,status:'unknown'});}
    }
    return {admitted:unique(admitted),not_told,notices};
  };

  const setParent = async (parent: number, child: Issue, signal: AbortSignal): Promise<void> => {
    const linked = await write('POST', `repos/${name()}/issues/${parent}/sub_issues`, { sub_issue_id: child.id, replace_parent: true }, '{id}', signal);
    if (!isRecord(linked) || linked.id !== child.id || (await issueOf(child.number, signal)).parent !== parent) throw new Refusal('parent_failed', `#${child.number} exists, but GitHub did not put it under #${parent}. Set the parent again with change_issue.`);
  };
  const openParent = async (number: number, signal: AbortSignal) => {
    if ((await issueOf(number, signal)).state !== 'open') throw new Refusal('parent_closed');
  };

  const observedFeature = (id: string): FoundFeature | null => {
    const tree = context.features?.();
    if (tree?.state !== 'ready' || tree.snapshot.repository_id !== context.repository_id) return null;
    const found = findFeature(tree.snapshot.needs, id);
    return found && 'state' in found.node && found.node.state !== null && found.node.state !== 'cancelled' ? found : null;
  };
  const requestedFeature = (value: unknown): string | null => optional(value, value => {
    if (typeof value !== 'string' || value.length > 42 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value)) invalid('Use an existing leaf feature ID.');
    if (!observedFeature(value)) throw new Refusal('feature_unverified', 'The current project feature was not verified. Read the feature tree before linking it.');
    return value;
  });
  const labelsOf = (input: Readonly<Record<string, unknown>>, before: readonly string[]): readonly string[] => {
    const set = [
      [ROUTE_LABEL_PREFIX, optional(input.route, oneOf(ROUTING_CLASSES))] as const, [TIER_LABEL_PREFIX, optional(input.tier, oneOf(TIERS))] as const,
      [FEATURE_LABEL_PREFIX, requestedFeature(input.feature_id)] as const,
    ].filter(([, value]) => value !== null);
    return [...before.filter(label => !set.some(([prefix]) => label.startsWith(prefix))), ...set.map(([prefix, value]) => `${prefix}${value}`)];
  };
  // GitHub may silently omit an unknown issue label. Verify existence; only a complete successful label listing proves absence.
  const ensureFeatureLabel = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const id = requestedFeature(input.feature_id);
    if (id === null) return;
    const label = `${FEATURE_LABEL_PREFIX}${id}`;
    const path = `repos/${name()}/labels/${encodeURIComponent(label)}`;
    const exists = async () => { const read = await get([path, '--jq', '{name}'], signal); return isRecord(read) && read.name === label; };
    if (await exists()) return;
    for (let page = 1; page <= 20; page++) {
      const names = await get([`repos/${name()}/labels?per_page=100&page=${page}`, '--jq', '[.[].name]'], signal);
      if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) break;
      if (names.includes(label)) return;
      if (names.length < 100) {
        if (!observedFeature(id)) throw new Refusal('feature_unverified');
        const result = await write('POST', `repos/${name()}/labels`, { name: label, color: 'ededed', description: 'Product feature in docs/feature-tree.yaml' }, '{name}', signal);
        if (result !== null && isRecord(result) && result.name === label && await exists()) return;
        throw new Refusal('feature_label_unverified', 'The label write was not confirmed; read the label before retrying.');
      }
    }
    throw new Refusal('feature_label_unverified', 'The repository label could not be verified.');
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
    await ensureFeatureLabel(input, signal);
    const made = await write('POST', `repos/${name()}/issues`, { title, body, labels }, '{id, number}', signal);
    if (!isRecord(made) || typeof made.number !== 'number' || typeof made.id !== 'number') throw new Refusal('write_failed', 'GitHub did not confirm the new issue. Search for it before you try again.');
    const url = itemUrl('issues', made.number);
    context.acted({ kind: 'issue_created', number: made.number, url, text: title, parent, issues: [] });
    if (parent !== null) await setParent(parent, { id: made.id, number: made.number, url, state: 'open', body, labels, parent: null }, signal);
    if (input.feature_id != null) {
      const observed = await issueOf(made.number, signal);
      if (!labels.every(label => observed.labels.includes(label))) return { created: made.number, url, incomplete: 'The feature label was not confirmed on the new issue.' };
    }
    return { created: made.number, url };
  };

  const changeIssue = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const edits = optional(input.edits, value => rows(value, edit)) ?? [];
    const work_intent = optional(input.work_intent, oneOf(WORK_INTENTS));
    const modules = optional(input.modules, value => rows(value, moduleName));
    const why = edits.length > 0 || work_intent !== null || modules !== null ? line(input.why) : null;
    const words = optional(input.comment, text);
    const under = optional(input.parent, id);
    const affects = unique([number, ...(optional(input.affects, value => rows(value, id)) ?? [])]);
    const issue = await issueOf(number, signal);
    const labels = labelsOf(input, issue.labels);
    const parent = under === issue.parent ? null : under;
    const relabel = labels.length !== issue.labels.length || labels.some(label => !issue.labels.includes(label));
    if (edits.length === 0 && work_intent === null && modules === null && words === null && parent === null && !relabel) invalid('Nothing changes.');
    if (parent !== null) {
      if (parent === number) invalid('An issue is not its own parent.');
      await openParent(parent, signal);
    }
    let url: string | null = null;
    let written = words;
    if (edits.length > 0 || work_intent !== null || modules !== null) {
      const before = issue.body.replace(/\r\n?/gu, '\n');
      const after = edits.length > 0 ? applyBoardEdits(before, edits) : before;
      publicText(edits.map(each => each.new_text).join('\n'));
      const report = renderIssueChange({ edits, why: why!, affects, ...(work_intent !== null && { work_intent }), ...(modules !== null && { modules }) });
      publicText(words === null ? report : `${report}\n\n${words}`);
      // The report comes first, so no change stands without the old words.
      written = words === null ? report : `${report}\n\n${words}`;
      url = await comment(number, written, signal);
      const withdraw = () => comment(number, `The change in ${url} did not go into the issue.`, signal);
      if (edits.length > 0 && (await issueOf(number, signal)).body !== issue.body) {
        await withdraw();
        throw new Refusal('issue_changed', 'Somebody changed the issue. Read it again.');
      }
      if (edits.length > 0) await write('PATCH', `repos/${name()}/issues/${number}`, { body: after }, '{number}', signal);
      if (edits.length > 0 && (await issueOf(number, signal)).body.replace(/\r\n?/gu, '\n').trimEnd() !== after.trimEnd()) {
        await withdraw();
        throw new Refusal('write_failed', 'GitHub did not take the new text of the issue.');
      }
    } else if (words !== null) { written=renderIssueNotice(words,affects); url=await comment(number,publicText(written),signal); }
    let incomplete: string | undefined;
    try {
      if (relabel) {
        await ensureFeatureLabel(input, signal);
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
    const notice = url === null ? { admitted: [], not_told: [], notices: [] } : await tell(affects, number, url, signal);
    context.acted({ kind: 'issue_changed', number, url: url ?? issue.url, text: written ?? [...(relabel ? labels : []), ...(parent === null ? [] : [`#${parent}`])].join(', '), parent, issues: notice.admitted });
    return { changed: number, url: url ?? issue.url, ...notice, ...(incomplete === undefined ? {} : { incomplete }), ...(notice.admitted.length === 0 ? {} : { note: 'Mailbox admission is not confirmation of the scope change. Read the worker’s actual confirmation.' }) };
  };

  const dispatchIssue = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const work_intent = oneOf(WORK_INTENTS)(input.work_intent);
    const done = rows(input.done_when, statement);
    if (done.length === 0) invalid('Say when the work counts as done.');
    const { state, parent, labels } = await issueOf(number, signal);
    const base = renderInstruction({ work_intent, goal: statement(input.goal), limits: rows(input.limits, statement), done_when: done, modules: optional(input.modules, value => rows(value, moduleName)) ?? [] });
    const linked = labels.filter(label => label.startsWith(FEATURE_LABEL_PREFIX));
    const found = linked.length === 1 ? observedFeature(linked[0]!.slice(FEATURE_LABEL_PREFIX.length)) : null;
    const featureEvidence = found ? `\n\nFeature tree (observed source; recheck docs/feature-tree.yaml):\n${featureText(found)}` : linked.length ? `\n\nFeature linkage: ${linked.join(', ')} (current feature source unverified; recheck docs/feature-tree.yaml).` : '';
    const instruction = publicText(base + featureEvidence);
    if (state !== 'open') throw new Refusal('issue_closed');
    if (parent === null) throw new Refusal('no_parent', `#${number} has no parent issue. rh starts work from the board of a parent, so set one with change_issue, or create one for this goal.`);
    const dispatch = ['board', 'dispatch', '--parent', String(parent), '--issues', String(number)];
    // The rules of rh are asked first, so a refused start leaves no instruction on the issue.
    let plan = await ports.run_rh([...dispatch, '--dry-run'], signal);
    if (!plan.ok && plan.stderr.includes(NO_COORDINATOR_CLAIM)) {
      await comment(parent, [
        CLAIM_HEADER, 'Status: active', 'Role: coordinator', `Agent: project-pm, logical Bot (${WHITEBOARD_PM})`, 'Branch: none',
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

  const stopWork = async () => {
    throw new Refusal('worker_ownership_unavailable','An exact owning-machine stop receipt is not available. No worker or claim was changed.');
  };

  const reviewPullRequest = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => {
    const number = id(input.number);
    const url = itemUrl('pull', number);
    const { parent } = await openPullRequest(number, signal);
    const reviewers = context.continuation ? [] : (await seats(signal)).filter(each => each.seat_status === 'observed' && isReviewSeat(each.seat) && each.pr === number);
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
    const reviewCommand=['board','review','--parent',String(parent),'--pr',String(number),'--json',
      ...(context.continuation?['--expected-head',context.continuation.head_sha]:[])];
    if(context.continuation){
      if(parent!==context.continuation.parent)return {review:'pending: parent changed',collected};
      const check=await ports.run_rh([...reviewCommand,'--dry-run'],signal);
      if(!check.ok)return {review:'pending: native review refused',detail:said(check),collected};
      // A dry run can itself prove there is no eligible review to start.
      let planned:unknown;try{planned=JSON.parse(check.stdout);}catch{planned=null;}
      if(!isRecord(planned)||typeof planned.text!=='string'||!new RegExp(`^PR #${number} .*ready`, 'mu').test(planned.text))
        return {review:'pending: native review has no eligible current-head work',detail:said(check),collected};
    }
    if(context.continuation&&JSON.stringify(await context.verify_continuation?.(signal))!==JSON.stringify(context.continuation))
      return {review:'pending: exact continuation changed before start',collected};
    const run = await ports.run_rh(reviewCommand, signal);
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

  // The shared PM tool factory serializes and settles mutating calls, including board changes.
  const tool = <N extends Name>(own: N, description: string, inputSchema: HostTool['inputSchema'], run: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<unknown>): HostTool & { readonly name: N } => ({
    name: own, description, inputSchema,
    handler: async (input, { signal }) => {
      const source = context.source();
      if(source==='work'){
        if(own!=='review_pull_request'||!context.continuation||input.number!==context.continuation.pr
          ||!context.verify_continuation)return refused('continuation_unverified');
        const fresh=await context.verify_continuation(signal);
        if(!fresh||JSON.stringify(fresh)!==JSON.stringify(context.continuation))return refused('continuation_unverified');
      }else if(source!=='typed')return refused('no_change_in_this_turn');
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

  return {
    create_issue: tool('create_issue', 'Creates an issue in this repository. The body states the concise goal and acceptance outcome; dispatch_issue supplies the detailed assignment once.', toolInput({
      title: { type: 'string' }, body: { type: 'string', description: 'Markdown. It is as public as the repository.' }, ...labelInputs,
    }, ['title', 'body']), createIssue),
    change_issue: tool('change_issue', 'Changes the text of an issue or comments on it, and sets its parent, route, tier and optional feature ID. A material change of text or work intent posts a sourced scope-change comment with the old and new words when applicable. The current exact worker mailbox receives the report reference; pending delivery is explicit and requires actual worker confirmation.', toolInput({
      number,
      edits: { type: 'array', items: toolInput({ old_text: { type: 'string' }, new_text: { type: 'string' } }, ['old_text', 'new_text']), description: 'Each edit replaces one exact text, which occurs once in the body.' },
      work_intent: { type: 'string', enum: WORK_INTENTS, description: 'Change the current work intent only for a material authorized direction change; include why.' },
      modules: { type: 'array', items: { type: 'string' }, description: 'Explicitly replace the target module list after an authorized material change; [] clears it. Include why.' },
      why: { type: 'string', description: 'The real reason of the edits, changed work intent or modules, with the link to the decision.' },
      comment: { type: 'string', description: 'Words for the issue, for example an answer to its worker.' },
      affects: { type: 'array', items: number, description: 'Other issues that the change concerns.' },
      ...labelInputs,
    }, ['number']), changeIssue),
    dispatch_issue: tool('dispatch_issue', 'Starts a coding agent on one issue through rh, which selects the agent and its worktree. The instruction goes on the issue as a comment, and the worker reads it first.', toolInput({
      number,
      work_intent: { type: 'string', enum: WORK_INTENTS, description: 'Classify the work independently of route and risk. ' + WORK_INTENTS.map(intent => `${intent}: ${WORK_INTENT_GUIDANCE[intent]}`).join(' ') },
      goal: statementInput('The part of the goal that this work serves, including the approved target for a refactor.'),
      limits: { type: 'array', items: statementInput('Decided or dropped whiteboard entries and concrete contract boundaries. A gate needs a real actor, intended action and failure that the native harness or existing authority cannot already handle.') },
      done_when: { type: 'array', minItems: 1, items: statementInput('An observable outcome or comparison that proves the selected work intent, with its source.') },
      modules: { type: 'array', items: { type: 'string' }, description: 'The names of the modules that the work changes.' },
    }, ['number', 'work_intent', 'goal', 'limits', 'done_when']), dispatchIssue),
    stop_work: tool('stop_work', 'Unavailable until the exact current worker and owning-machine stop receipt can be verified. Does not stop or release a claim.', toolInput({ number }, ['number']), stopWork),
    review_pull_request: tool('review_pull_request', 'Has another agent review a pull request, or collects the result of a review that has ended. rh selects the reviewer, never the agent that wrote the code.', toolInput({ number }, ['number']), reviewPullRequest),
  };
}
