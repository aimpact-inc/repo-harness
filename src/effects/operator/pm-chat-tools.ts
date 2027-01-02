import { randomUUID } from 'node:crypto';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Hex } from '../../core/evidence/sha256';
import { decodeBbsContext, type BbsContextV1 } from '../../core/board/bbs';
import { readPmWorkContract } from '../../core/board/pm-work-intent';
import type { JsonValue } from '../../core/evidence/types';
import { holdsSecret } from '../../core/security/secret-patterns';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { withoutSecrets } from '../../core/security/public-board-text';
import { changedQuote, PM_GUIDE_INDEX, PM_CHAT_TOOLS, PM_CHAT_TOOL_REGISTRY, type PmChatToolName, type PmChatChange, type PmChatSource } from '../../core/operator/pm-chat';
import { applyBoardEdits, BoardEditError, boardDifferences, pinNote, type BoardEdit } from '../../core/operator/whiteboard-edit';
import { reportToCome } from '../../core/operator/whiteboard-local';
import type { BoardNote } from '../../core/operator/whiteboard';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { isRecord } from '../../core/evidence/is-record';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { ghChildEnv } from './direction-collector';
import type { DocsRepositoryCache } from './docs-collector';
import { DocsReadError } from './docs-reader';
import { githubGet, readIssueCommentPage, readIssueWorkContract } from './github-read';
import { createGithubWrite } from './github-write';
import { toolInput, type HostTool } from './host-tools';
import type { PmResources } from './pm-resources';
import { pmDispatchTools, type PmDispatchContext } from './pm-dispatch-tools';
import { boardLines, type WhiteboardStore } from './whiteboard-store';
import { runOperatorWrite } from './write-run';
import { pmToolReference, pmToolTarget } from './pm-tool-audit';
import { FeatureProposalRefusal, proposeFeatureTree, readFeatureProposalSource, type FeatureProposalPorts } from './pm-feature-tree-proposal';
import { ARCHITECTURE_CAPABILITY_ID, ARCHITECTURE_FAILURES, decodeArchitectureModuleDetail, decodeArchitectureModuleIndex, type ArchitectureRequest } from '../../core/operator/architecture';
import { readOperatorTaskProcess } from './supervised-read-process';
import { decodeContractDriftPacket } from 'archctx-contracts';
import { observedArchitectureFinding, projectPublicContractDrift } from '../../core/operator/architecture-steward';

/**
 * The tools of one PM chat session. The PM reads the issues, the pull requests
 * and the committed documents of its own repository. It writes the whiteboard,
 * always with a report, and it coordinates the work with `pmDispatchTools`. It
 * has no code, no release and no credentials.
 */

const TEXT_MAX_CHARS = 24_000;
const COMMENTS = 20;
const SEARCH_RESULTS = 20;
/** An entry whose only source is this conversation links to the public report of its change. */
const REPORT_LINK = '{report}';

export interface PmChatToolContext extends Pick<PmDispatchContext, 'home' | 'ports' | 'turns' | 'acted' | 'continuation' | 'verify_continuation' | 'features'> {
  readonly repository_id: string;
  readonly repository_database_id?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly github: () => string | null | undefined;
  readonly store: WhiteboardStore;
  /** Available only during the exact running local-only PM turn. */
  readonly local_current?: () => boolean;
  readonly docs: () => DocsRepositoryCache;
  readonly read_resources?: (signal: AbortSignal) => Promise<PmResources | null>;
  readonly read_bbs?: (since: string | undefined, signal: AbortSignal) => Promise<BbsContextV1 | null>;
  readonly run_process?: DevActivityProcessRunner;
  /** The board text that this session saw last; the PM changes only a text that it saw. */
  readonly seen: () => string | null;
  readonly saw: (text: string) => void;
  /** What started the turn that runs; null between turns. A turn about a new goal only answers. */
  readonly source: () => PmChatSource | null;
  readonly changed: (change: PmChatChange) => void;
  readonly attempt_id: () => string | null;
  /** Current typed owner message, never substituted with observations, recovery text or model output. */
  readonly owner_instruction?: () => string | null;
  /** One tracked settlement covers the whole tool, including board writes. */
  readonly settle: <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  /** Covers an unavailable audit result as well as a persisted unknown. */
  readonly effect_unknown: (attemptId: string) => void;
  readonly effect_audited: (attemptId: string) => void;
}

/** The model gets no credential that somebody left in an issue or a document. */
const readable = (text: string): string | CallToolResult => {
  const shown = withoutSecrets(text);
  return holdsSecret(shown) ? refuse('holds_secret', 'This text holds a credential, so it is not shown.') : cut(shown);
};
const cut = (text: string) => ([...text].length > TEXT_MAX_CHARS ? `${[...text].slice(0, TEXT_MAX_CHARS).join('')}\n[cut]` : text);
const answer = (value: unknown) => JSON.stringify(value);
const refuse = (code: string, detail?: string): CallToolResult =>
  ({ content: [{ type: 'text', text: answer({ refused: code, ...(detail === undefined ? {} : { detail }) }) }], isError: true });

function edits(value: unknown): BoardEdit[] | null {
  if (!Array.isArray(value) || value.length > 40) return null;
  return value.every(each => isRecord(each) && typeof each.old_text === 'string' && typeof each.new_text === 'string') ? value as BoardEdit[] : null;
}

/** Null without a note, undefined for one that is not a note. */
function noteOf(value: unknown): Omit<BoardNote, 'id'> | null | undefined {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || typeof value.text !== 'string') return undefined;
  const line = (text: unknown) => (typeof text === 'string' && text.trim() !== '' ? text.replace(/\s+/gu, ' ').trim() : null);
  const text = line(value.text);
  return text === null ? undefined : { on: line(value.on), text, when: line(value.when) };
}

export function pmChatTools(context: PmChatToolContext): readonly (HostTool & { readonly name: PmChatToolName })[] {
  const env = ghChildEnv(context.env ?? process.env);
  const run = context.run_process ?? runDevActivityProcess;

  const get = githubGet(env, run);
  const github = () => {
    const name = context.github();
    return typeof name === 'string' && GITHUB_REPOSITORY.test(name) ? name : null;
  };

  // The factory is per project. Mutations share one queue; each has its own audited intent.
  type Observation = { writes: boolean; runtime_pending: number; runtime_resolved: number; uncertain: boolean; references: Set<string> };
  let observation: Observation | null = null;
  let last: Promise<unknown> = Promise.resolve();
  const uncertainCalls = new Set<string>();
  let observedAttempt: string | null = null;
  const possible = () => { if (observation !== null) observation.writes = true; };
  const uncertain = () => { if (observation !== null) observation.uncertain = true; };
  const reference = (value: unknown) => {
    const repo = github();
    if (observation !== null && repo !== null && pmToolReference(value, repo)) observation.references.add(value);
  };
  const rawGithubWrite = createGithubWrite({ env, run });
  const trackedWrite: ReturnType<typeof createGithubWrite> = async (method, path, input, jq, signal) => {
    let submitted = false;
    const result = await rawGithubWrite(method, path, input, jq, signal, () => { submitted = true; possible(); });
    if (result === null && submitted) uncertain();
    else if (isRecord(result)) reference(result.url);
    return result;
  };
  const runtimeBegin = () => { if (observation !== null) observation.runtime_pending++; };
  const runtimeObserved = (value: string | readonly string[]) => {
    const repo = github();
    const urls = typeof value === 'string' ? [value] : value;
    if (observation === null || observation.runtime_pending === 0 || repo === null || urls.length === 0 || !urls.every(url => pmToolReference(url, repo))) return false;
    for (const url of urls) reference(url);
    observation.runtime_pending--;
    observation.runtime_resolved++;
    return true;
  };
  const runtimeNone = () => { if (observation !== null && observation.runtime_pending > 0) observation.runtime_pending--; };
  // Native operational acknowledgement is distinct from business/task completion.
  const ports: PmDispatchContext['ports'] = {
    ...context.ports,
    run_rh: async (argv, signal) => {
      const mutates = !argv.includes('--dry-run') && argv.join(' ') !== 'board seats --json';
      if (mutates) runtimeBegin();
      const result = await context.ports.run_rh(argv, signal);
      if (mutates && result.not_submitted === true) runtimeNone();
      return result;
    },
    notice: async (...args) => {
      runtimeBegin();
      const result=await context.ports.notice(...args);
      if(result.status==='pending')runtimeNone();
      else if(result.status==='queued'||result.status==='acknowledged'){
        if(result.report_url!==args[0].report_url||!/^pm-notice:[a-f0-9]{64}:[a-f0-9]{32}$/u.test(result.message_id)
          ||!runtimeObserved(result.report_url))return {status:'unknown',reason:'The worker notice receipt could not be verified.'};
      }
      // An unresolved mailbox insertion leaves the runtime effect pending for the existing audit.
      return result;
    },
  };

  const audited = (tool: HostTool): HostTool => ({
    ...tool,
    handler(input, { signal }) {
      const attempt = context.attempt_id();
      if (attempt === null || signal.aborted) return refuse('no_change_in_this_turn');
      // Track the queued write before the native response can end the turn.
      const lastBefore = last;
      const next = context.settle(async settlementSignal => {
        await lastBefore;
        if (context.attempt_id() !== attempt || signal.aborted || settlementSignal.aborted) return refuse('no_change_in_this_turn');
        if (observedAttempt !== attempt) { observedAttempt = attempt; uncertainCalls.clear(); }
        const inputValue = input as JsonValue;
        const binding = sha256Hex(canonicalize({ tool: tool.name, input: inputValue }));
        if (uncertainCalls.has(binding)) return refuse('reconcile_required', 'This exact tool action has an unresolved effect. Read the target before retrying.');
        const digest = sha256Hex(canonicalize({ attempt, binding }));
        const request = tool.name === 'propose_feature_tree'
          ? `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-8${digest.slice(17,20)}-${digest.slice(20,32)}`
          : randomUUID();
        const effect: Observation = { writes: false, runtime_pending: 0, runtime_resolved: 0, uncertain: false, references: new Set() };
        const execution: { reply: string | CallToolResult | null; entered: boolean } = { reply: null, entered: false };
        // Even an intent whose execution never starts must be included in the final audit readback.
        context.effect_audited(attempt);
        const result = await runOperatorWrite(request, {
          operation: `pm_${tool.name}`, target: pmToolTarget(context.repository_id, attempt),
          input: inputValue,
          execute: async () => {
            execution.entered = true;
            observation = effect;
            try {
              execution.reply = await tool.handler(input, { signal: settlementSignal });
            } catch {
              execution.reply = refuse('tool_failed');
              if (effect.writes || effect.runtime_pending > 0 || effect.runtime_resolved > 0) effect.uncertain = true;
            } finally { observation = null; }
            const error = execution.reply === null || (typeof execution.reply !== 'string' && execution.reply.isError === true);
            const attempted = effect.writes || effect.runtime_pending > 0 || effect.runtime_resolved > 0;
            if (effect.runtime_pending > 0 || (attempted && (error || effect.references.size === 0 || effect.references.size > 32))) effect.uncertain = true;
            const status = effect.uncertain ? 409 : error ? 400 : 200;
            return { status, body: { effect: effect.uncertain ? 'unknown' : attempted ? 'resolved' : 'none', references: attempted ? [...effect.references].slice(0, 32) : [] } };
          },
        }, context.env);
        const reply = execution.reply;
        const auditBody = result.body;
        const known = isRecord(auditBody) && (auditBody.effect === 'none' || auditBody.effect === 'resolved' || auditBody.effect === 'unknown');
        if (effect.uncertain || (execution.entered && !known) || (isRecord(auditBody) && auditBody.effect === 'unknown')) {
          uncertainCalls.add(binding);
          context.effect_unknown(attempt);
          // Keep the tool's original details (including partial successes), but never advertise a complete outcome.
          const extra = { effect_status: 'unknown', next_action: 'Read the actual target before retrying; this attempt may have changed it.' };
          if (typeof reply === 'string') {
            const parsed: unknown = JSON.parse(reply);
            return answer(isRecord(parsed) ? { ...parsed, ...extra } : extra);
          }
          return refuse('reconcile_required', reply === null ? extra.next_action : JSON.stringify({ result: reply, ...extra }));
        }
        if (tool.name === 'propose_feature_tree' && !execution.entered && isRecord(auditBody) && auditBody.effect === 'resolved'
          && Array.isArray(auditBody.references) && auditBody.references.length === 1 && github() !== null
          && pmToolReference(auditBody.references[0],github()!)) {
          return answer({proposed:true,changed:false,pr_url:auditBody.references[0],reconciled:true});
        }
        if (!known || reply === null) return refuse('audit_unavailable', 'The tool was not admitted; nothing was submitted.');
        // The no-op and attribution refusal are pre-write facts, not inferred from model text.
        if (tool.name === 'change_board') {
          const parsed: unknown = JSON.parse(typeof reply === 'string' ? reply : reply.content.find(each => each.type === 'text')?.text ?? 'null');
          const noOp = isRecord(parsed) && parsed.changed === false && parsed.reason === 'same';
          const attributionRefused = isRecord(parsed) && parsed.refused === 'owner_attribution_not_authorized';
          if ((noOp || attributionRefused)
            && (!isRecord(auditBody) || auditBody.effect !== 'none' || result.status !== (noOp ? 200 : 400) || !execution.entered)) {
            context.effect_unknown(attempt);
            return refuse('reconcile_required');
          }
        }
        return reply;
      });
      last = next.catch(() => {});
      return next;
    },
  });

  const readBoard: Omit<HostTool, 'name'> = {
    description: 'Reads the whiteboard now.',
    inputSchema: toolInput({}, []),
    handler: async (_input, { signal }) => {
      if (github() === null) return refuse('github_unknown');
      const board = await context.store.read(context.repository_id, signal);
      if (board.state !== 'ready') return refuse(board.reason);
      const text = boardLines(board.snapshot.issue.body);
      context.saw(text);
      return text;
    },
  };

  const readBbs: Omit<HostTool, 'name'> = {
    description: 'Read this project’s verified local BBS context page and its freshness. To continue, supply the exact returned cursor as since. This is evidence, not work or approval authority. No repository override.',
    inputSchema: toolInput({ since: { type: 'string', minLength: 1, maxLength: 4096 } }, []),
    handler: async (input, { signal }) => {
      const since = input.since;
      if (Object.keys(input).some(key => key !== 'since') || (since !== undefined && (typeof since !== 'string' || since.length === 0 || since.length > 4096))) return refuse('invalid_input');
      if (github() === null || context.attempt_id() === null || !context.read_bbs) return refuse('bbs_unavailable');
      try {
        const attempt = context.attempt_id();
        const result = await context.read_bbs(since, signal);
        if (signal.aborted || github() === null || attempt === null || context.attempt_id() !== attempt || result === null) return refuse('bbs_unavailable');
        const page = decodeBbsContext(result);
        return page.repository_id === context.repository_database_id ? readable(answer(page)) : refuse('bbs_unavailable');
      } catch { return refuse('bbs_unavailable'); }
    },
  };

  const readResources: Omit<HostTool, 'name'> = {
    description: 'Read owner-local private scheduling facts on demand: observed account allowances and machine load/connection. Unknown is not capacity. No provider probe, remote action or dispatch authority. Never copy raw resource data into public project records.',
    inputSchema: toolInput({}, []),
    handler: async (input, { signal }) => {
      const attempt = context.attempt_id();
      if (Object.keys(input).length !== 0) return refuse('invalid_input');
      if (github() === null || attempt === null || !context.read_resources) return refuse('resources_unavailable');
      try {
        const result = await context.read_resources(signal);
        if (signal.aborted || github() === null || context.attempt_id() !== attempt || result === null) return refuse('resources_unavailable');
        return readable(answer(result));
      } catch { return refuse('resources_unavailable'); }
    },
  };

  const changeBoard: Omit<HostTool, 'name'> = {
    description: `Changes the whiteboard and posts the change report. Each edit replaces one exact text, which occurs once in the board. Write ${REPORT_LINK} where an entry links to the report of this change, for example when the owner decided it here. The tool itself writes the section versions, the graphs, the first line and the old and new texts of the report: do not edit them. Pin a note with \`note\`; take one off with an edit that removes its line.`,
    inputSchema: toolInput({
      note: toolInput({
        on: { type: 'string', description: 'The id of the entry that it is pinned to, or G for the goal. Without it the note belongs to the whole board.' },
        text: { type: 'string', description: 'One line of at most 280 characters.' },
        when: { type: 'string', description: 'When it moves into the chart, for example `#12 merged` or `v1.2.0 released`, which the app checks on GitHub.' },
      }, ['text']),
      edits: { type: 'array', items: toolInput({ old_text: { type: 'string' }, new_text: { type: 'string' } }, ['old_text', 'new_text']) },
      why: { type: 'string', description: 'The reason, with the link to the evidence. It is public: quote no conversation, and name no person, customer or local branch that is not public already.' },
      decided_by: { type: 'string', enum: ['owner', 'pm'], description: '`owner` only for what the owner said in this conversation.' },
      affects: { type: 'string', description: 'The work that changes, or "nothing".' },
    }, ['why', 'decided_by', 'affects']),
    handler: async (input, { signal }) => {
      const source = context.source();
      if (source === null || source === 'goal') return refuse('no_change_in_this_turn');
      if (github() === null) return refuse('github_unknown');
      const list = edits(input.edits ?? []);
      const note = noteOf(input.note);
      const { why, affects, decided_by: decidedBy } = input;
      if (list === null || note === undefined || (list.length === 0 && note === null) || typeof why !== 'string' || typeof affects !== 'string' || why.trim() === '' || affects.trim() === '' || (decidedBy !== 'owner' && decidedBy !== 'pm')) return refuse('invalid_input');
      if (source !== 'typed' && decidedBy === 'owner') return refuse('owner_attribution_not_authorized', 'The owner said nothing in this turn, so you decide.');
      const line = (text: string) => text.replace(/\s+/gu, ' ').trim();
      const seen = context.seen();
      if (seen === null) return refuse('board_not_read', 'Call read_board first.');
      try {
        const result = await context.store.change(
          context.repository_id, seen, (report) => {
            const edited = list.length === 0 ? boardLines(seen) : applyBoardEdits(boardLines(seen), list.map(edit => ({ ...edit, new_text: edit.new_text.replaceAll(REPORT_LINK, report) })));
            return note === null ? edited : pinNote(edited, note);
          }, { why: line(why), affects: line(affects), decided_by: decidedBy },
        );
        if (result.ok) {
          // The change is on the board of this machine. GitHub gets it now, or later by itself.
          possible();
          // A fault of the exchange does not undo the change, which then waits.
          const after = await context.store.read(context.repository_id, signal).catch(() => context.store.local(context.repository_id));
          const outcome = context.store.outcome(context.repository_id, result.id);
          const now = after?.state === 'ready' ? boardLines(after.snapshot.issue.body) : result.text;
          if (outcome.state === 'off') {
            context.saw(now);
            return refuse('board_changed', `Somebody changed the same words on GitHub, and their words stand. Yours wait for the owner, who can choose them on the whiteboard page. To settle it yourself, change the words again. The board now:\n${now}`);
          }
          const report = outcome.state === 'sent' ? outcome.report : outcome.issue;
          // Words that somebody else changed in the meantime are new to this session.
          if (boardDifferences(result.text.replaceAll(reportToCome(report.replace(/#.*$/u, ''), result.id), report), now).length === 0) context.saw(now);
          reference(report);
          if (outcome.state === 'unknown') uncertain();
          context.changed({ report, entries: result.entries.map(changedQuote) });
          return answer({ changed: true, report, ...(outcome.state === 'sent' ? {} : { sent: false, detail: outcome.state === 'unknown' ? 'The change is saved here. GitHub did not confirm submission. Do not resend it; the app will look for the original.' : 'The change is saved here and waits to be sent in order.' }) });
        }
        if (result.code === 'same') return answer({ changed: false, reason: 'same' });
        if (result.code === 'private') return refuse('private_text', 'The board is public. Leave out credentials, local, home and network paths, and email addresses. Use public HTTPS links without credentials or session parameters. Write it as [words](address), or put a space after it.');
        if (result.code !== 'changed') return refuse(result.code);
        context.saw(result.text);
        return refuse('board_changed', `Somebody changed the board. Compare again. The board now:\n${result.text}`);
      } catch (error) {
        if (error instanceof BoardEditError) return refuse('invalid_edit', error.message);
        throw error;
      }
    },
  };

  const readIssue: Omit<HostTool, 'name'> = {
    description: 'Read an issue or PR and its recent comments. Set work_contract=true when reviewing the current task contract; the reader fetches older pages as needed and returns source/completeness. Use comments_page for other historical evidence.',
    inputSchema: toolInput({ number: { type: 'integer', minimum: 1 }, comments_page: { type: 'integer', minimum: 1, description: 'Optional earlier page number from comment_window; omit for the newest page.' }, work_contract: { type: 'boolean', description: 'Read the effective PM contract and subsequent material changes across pages on demand.' } }, ['number']),
    handler: async ({ number, comments_page, work_contract }, { signal }) => {
      const name = github();
      if (name === null) return refuse('github_unknown');
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return refuse('invalid_input');
      const path = `repos/${name}/issues/${number}`;
      const issue = await get([path, '--jq', '{number, title, state, state_reason, url: .html_url, author: .user.login, labels: [.labels[].name], updated_at, comments, parent_url: .parent_issue_url, pull_request: (if .pull_request then {merged_at: .pull_request.merged_at, draft: .draft} else null end), body}'], signal);
      if (!isRecord(issue)) return refuse('not_readable');
      const count = issue.comments;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return refuse('not_readable');
      const last = Math.max(1, Math.ceil(count / COMMENTS));
      const page = comments_page === undefined ? last : comments_page;
      if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > last) return refuse('invalid_input');
      if (work_contract !== undefined && typeof work_contract !== 'boolean') return refuse('invalid_input');
      const full = work_contract === true ? await readIssueWorkContract(get, name, number, count, signal, issue.parent_url) : null;
      const recentCount = count === 0 ? 0 : count - (last - 1) * COMMENTS;
      const comments = count === 0 ? [] : full !== null && full.status !== 'unavailable' && page === last
        ? full.recent.slice(-recentCount) : await readIssueCommentPage(get, name, number, page, COMMENTS, signal);
      const complete = comments !== null && last === 1 && comments.length === count && (full === null || full.status === 'complete');
      const contract = full?.contract ?? (comments === null ? null : readPmWorkContract(comments, number));
      const observed_work_contract = full !== null ? { status: full.status, reason: full.reason, ...full.contract, scope_sources: full.scope_sources }
        : contract === null ? { status: 'unavailable' } : { status: complete ? 'complete' : 'partial',
          instruction_url: contract.instruction?.url ?? null, scope_change_urls: contract.scope_changes.map(change => change.url), work_intent: contract.work_intent, modules: contract.modules };
      return readable(answer({ comment_window: { page, last, previous_page: page > 1 ? page - 1 : null, next_page: page < last ? page + 1 : null,
          complete }, observed_work_contract,
        ...issue, page_comments: comments ?? 'not readable',
      }));
    },
  };

  const searchIssues: Omit<HostTool, 'name'> = {
    description: 'Searches the issues and pull requests of this repository, in GitHub search words, for example `is:open is:pr installer`.',
    inputSchema: toolInput({ query: { type: 'string' } }, ['query']),
    handler: async ({ query }, { signal }) => {
      const name = github();
      if (name === null) return refuse('github_unknown');
      // The owner's sign-in can read other repositories. This chat is about one.
      if (typeof query !== 'string' || query.length > 256 || /\b(?:repo|org|user|owner|enterprise)\s*:/iu.test(query)) return refuse('invalid_input', 'The search covers only this repository.');
      const found = await get(['search/issues', '-f', `q=repo:${name} ${query}`, '-F', `per_page=${SEARCH_RESULTS}`, '--jq',
        '{total: .total_count, items: [.items[] | {number, title, state, url: .html_url, updated_at, labels: [.labels[].name], pull_request: (.pull_request != null)}]}'], signal);
      if (!isRecord(found) || !Array.isArray(found.items)) return refuse('not_readable');
      const own = `https://github.com/${name}/`.toLowerCase();
      return readable(answer({ ...found, items: found.items.filter(item => isRecord(item) && typeof item.url === 'string' && item.url.toLowerCase().startsWith(own)) }));
    },
  };

  const listDocuments: Omit<HostTool, 'name'> = {
    description: 'Lists the committed documents of this repository.',
    inputSchema: toolInput({}, []),
    handler: () => {
      if (github() === null && !context.local_current?.()) return refuse('project_scope_unverified');
      const docs = context.docs();
      return docs.state === 'ready' ? cut(answer({ ref: docs.tree.ref, files: docs.tree.files.map(file => file.path) })) : refuse(docs.reason);
    },
  };

  const readDocument: Omit<HostTool, 'name'> = {
    description: 'Reads one document that list_documents names.',
    inputSchema: toolInput({ path: { type: 'string' } }, ['path']),
    handler: async ({ path }) => {
      if (github() === null && !context.local_current?.()) return refuse('project_scope_unverified');
      const docs = context.docs();
      if (docs.state !== 'ready') return refuse(docs.reason);
      try {
        const file = await docs.reader.file(path);
        if (context.local_current && !context.local_current()) return refuse('project_scope_unverified');
        return readable(file.text);
      } catch (error) {
        if (error instanceof DocsReadError) return refuse(error.code);
        throw error;
      }
    },
  };

  const readGuide: Omit<HostTool, 'name'> = {
    description: 'Read one packaged Repo-Harness reference identified by the PM guide index. Uses the existing rh docs show command; no project or user configuration is changed.',
    inputSchema: toolInput({ id: { type: 'string', enum: Object.keys(PM_GUIDE_INDEX) } }, ['id']),
    handler: async ({ id }, { signal }) => {
      if (typeof id !== 'string' || !Object.hasOwn(PM_GUIDE_INDEX, id)) return refuse('invalid_input', 'Use an id from the guide index.');
      if (github() === null && !context.local_current?.()) return refuse('project_scope_unverified');
      const result = await context.ports.run_rh(['docs', 'show', id], signal);
      if (context.local_current && !context.local_current()) return refuse('project_scope_unverified');
      return result.ok ? readable(result.stdout) : refuse('guide_unavailable');
    },
  };

  const readArchitecture: Omit<HostTool, 'name'> = {
    description: 'Read the current registered project’s committed ArchContext module index, or one exact capability ID with responsibilities, flows and ADR links. The response names the independently observed local HEAD revision. No project path or command input.',
    inputSchema: toolInput({ capability_id: { type: 'string', description: 'Omit for the module index; otherwise an exact capability ID from that index.' } }, []),
    handler: async ({ capability_id }, { signal }) => {
      if (capability_id !== undefined && (typeof capability_id !== 'string' || capability_id.length > 160 || !ARCHITECTURE_CAPABILITY_ID.test(capability_id))) return refuse('invalid_input');
      if (github() === null && !context.local_current?.()) return refuse('project_scope_unverified');
      const request: ArchitectureRequest = capability_id === undefined
        ? { kind:'architecture_modules', repository_id:context.repository_id }
        : { kind:'architecture_module', repository_id:context.repository_id, capability_id:capability_id as string };
      try {
        const snapshot = await readOperatorTaskProcess({ env:context.env, kind:'architecture', request, failures:ARCHITECTURE_FAILURES,
          signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)]), decode:(value, req) => {
            if (req.kind === 'architecture_modules') return decodeArchitectureModuleIndex(value);
            if (req.kind !== 'architecture_module') throw new Error('identity');
            const detail = decodeArchitectureModuleDetail(value);
            if (detail.module.id !== req.capability_id) throw new Error('identity');
            return detail;
          } });
        if (signal.aborted || (github() === null && !context.local_current?.())) return refuse('project_scope_unverified');
        const docs = context.docs();
        const ref = docs.state === 'ready' ? docs.tree.commit : null;
        return readable(answer({ source:'local_committed_head', commit:snapshot.commit, documents_commit:ref,
          same_documents_revision:ref === null ? null : ref === snapshot.commit, model:snapshot }));
      } catch { return refuse('architecture_unavailable', 'The committed model could not be verified.'); }
    },
  };

  const readArchitectureDrift: Omit<HostTool, 'name'> = {
    description: 'Read the current project architecture drift finding identified by its exact observed packet digest. A changed, missing or unevaluated finding is not authority to dispatch. No path or command input.',
    inputSchema: toolInput({ finding_id: { type: 'string' }, packet_digest: { type: 'string' } }, ['finding_id', 'packet_digest']),
    handler: async ({ finding_id, packet_digest }, { signal }) => {
      if (typeof finding_id !== 'string' || !/^drift_[a-f0-9]{16}$/u.test(finding_id) ||
          typeof packet_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(packet_digest)) return refuse('invalid_input');
      const initialGithub = github();
      if (initialGithub === null) return refuse('github_unknown');
      const request: ArchitectureRequest = { kind:'architecture_drift', repository_id:context.repository_id, verify_green:false, expected_snapshot:null };
      try {
        const current = await readOperatorTaskProcess({ env:context.env, kind:'architecture', request, failures:ARCHITECTURE_FAILURES,
          signal:AbortSignal.any([signal,AbortSignal.timeout(60_000)]), decode:value => projectPublicContractDrift(context.repository_id, decodeContractDriftPacket(value)) });
        if (signal.aborted || github() !== initialGithub) return refuse('github_unknown');
        const finding = observedArchitectureFinding(current, context.repository_id, finding_id, packet_digest);
        if (!finding) return refuse('architecture_drift_changed', 'The observed finding is no longer present.');
        return readable(answer({ source:'current_architecture_drift', repository_id:context.repository_id, packet_digest:current.packet_digest, base_sha:current.base_sha, head_sha:current.head_sha, provenance:current.provenance, finding }));
      } catch { return refuse('architecture_unavailable', 'The current architecture drift could not be verified.'); }
    },
  };

  const featurePorts: FeatureProposalPorts = {
    github, repositoryId: context.repository_database_id, get, write: trackedWrite, home: context.home,
    ownerInstruction: () => context.source() === 'typed' && context.attempt_id() !== null ? context.owner_instruction?.() ?? null : null,
  };
  const readFeatureTree: Omit<HostTool, 'name'> = {
    description: 'Read the exact current default-branch docs/feature-tree.yaml, commit and blob. No path or repo override; a cached view is not a proposal base.',
    inputSchema: toolInput({},[]),
    handler: async (input,{signal}) => {
      if(Object.keys(input).length!==0 || context.attempt_id()===null)return refuse('invalid_input');
      try{return answer(await readFeatureProposalSource(featurePorts,signal));}
      catch(error){return error instanceof FeatureProposalRefusal ? refuse(error.code,error.detail) : refuse('feature_tree_unavailable');}
    },
  };
  const proposeTree: Omit<HostTool, 'name'> = {
    description:'Open a draft PR changing ONLY docs/feature-tree.yaml for an explicit current owner request. Read the exact source first. Supply the exact current owner message, not an invented or earlier authorization. A proposal is not a merge, canonical edit or acceptance.',
    inputSchema:toolInput({
      base_commit:{type:'string'}, source_blob:{type:'string'}, yaml:{type:'string'},
      mode:{type:'string',enum:['structural','owner_direction']}, why:{type:'string',description:'Public reason and evidence links; do not quote the private conversation.'},
      owner_instruction:{type:'string',description:'Exact current typed owner message proving this request is about the current turn. Not published.'},
      prune:{type:'array',items:toolInput({id:{type:'string'},reason:{type:'string'}},['id','reason'])},
    },['base_commit','source_blob','yaml','mode','why','owner_instruction','prune']),
    handler:async (input,{signal})=>{
      if(featurePorts.ownerInstruction()===null)return refuse('feature_proposal_not_authorized');
      try{return answer(await proposeFeatureTree(featurePorts,input,signal));}
      catch(error){return error instanceof FeatureProposalRefusal ? refuse(error.code,error.detail) : refuse('feature_tree_proposal_unavailable');}
    },
  };

  const definitions = {
    read_board: readBoard, read_bbs: readBbs, read_resources: readResources, change_board: changeBoard,
    read_issue: readIssue, search_issues: searchIssues, list_documents: listDocuments, read_document: readDocument,
    read_guide: readGuide, read_architecture: readArchitecture, read_architecture_drift: readArchitectureDrift,
    read_feature_tree: readFeatureTree, propose_feature_tree: proposeTree,
    ...pmDispatchTools({
      ...context, github, get, write: trackedWrite, ports, runtime_observed: runtimeObserved, runtime_none: runtimeNone,
      acted: action => { reference(action.url); context.acted(action); },
    }),
  } satisfies Record<PmChatToolName, Omit<HostTool, 'name'>>;
  return Object.freeze(PM_CHAT_TOOLS.map(name => {
    const tool = { ...definitions[name], name };
    return PM_CHAT_TOOL_REGISTRY[name].kind === 'read' ? tool : { ...audited(tool), name };
  }));
}
