import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { holdsSecret, withoutSecrets } from '../../core/operator/public-board-text';
import { changedQuote, type PM_CHAT_TOOLS, type PmChatChange, type PmChatSource } from '../../core/operator/pm-chat';
import { applyBoardEdits, BoardEditError, pinNote, type BoardEdit } from '../../core/operator/whiteboard-edit';
import type { BoardNote } from '../../core/operator/whiteboard';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { isRecord } from '../../core/evidence/is-record';
import { runDevActivityProcess, type DevActivityProcessRunner } from '../dev-activity/collector';
import { ghChildEnv } from './direction-collector';
import type { DocsRepositoryCache } from './docs-collector';
import { DocsReadError } from './docs-reader';
import { githubGet } from './github-read';
import { createGithubWrite } from './github-write';
import { toolInput, type HostTool } from './host-tools';
import { pmDispatchTools, type PmDispatchContext } from './pm-dispatch-tools';
import { listPmGuides, readPmGuide } from './pm-guide-reader';
import { boardLines, type WhiteboardStore } from './whiteboard-store';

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

export interface PmChatToolContext extends Pick<PmDispatchContext, 'home' | 'ports' | 'turns' | 'acted' | 'settle'> {
  readonly repository_id: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly github: () => string | null | undefined;
  readonly store: WhiteboardStore;
  readonly docs: () => DocsRepositoryCache;
  readonly run_process?: DevActivityProcessRunner;
  /** The board text that this session saw last; the PM changes only a text that it saw. */
  readonly seen: () => string | null;
  readonly saw: (text: string) => void;
  /** What started the turn that runs; null between turns. A turn about a new goal only answers. */
  readonly source: () => PmChatSource | null;
  readonly changed: (change: PmChatChange) => void;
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

export function pmChatTools(context: PmChatToolContext): readonly HostTool[] {
  const env = ghChildEnv(context.env ?? process.env);
  const run = context.run_process ?? runDevActivityProcess;

  const get = githubGet(env, run);
  const github = () => {
    const name = context.github();
    return typeof name === 'string' && GITHUB_REPOSITORY.test(name) ? name : null;
  };

  const readBoard: HostTool = {
    name: 'read_board',
    description: 'Reads the whiteboard from GitHub now.',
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

  const changeBoard: HostTool = {
    name: 'change_board',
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
      if (source !== 'typed' && decidedBy === 'owner') return refuse('invalid_input', 'The owner said nothing in this turn, so you decide.');
      const line = (text: string) => text.replace(/\s+/gu, ' ').trim();
      const seen = context.seen();
      if (seen === null) return refuse('board_not_read', 'Call read_board first.');
      try {
        const result = await context.store.change(
          context.repository_id, seen, (report) => {
            const edited = list.length === 0 ? boardLines(seen) : applyBoardEdits(boardLines(seen), list.map(edit => ({ ...edit, new_text: edit.new_text.replaceAll(REPORT_LINK, report) })));
            return note === null ? edited : pinNote(edited, note);
          }, { why: line(why), affects: line(affects), decided_by: decidedBy }, signal,
        );
        if (result.ok) {
          context.saw(result.text);
          context.changed({ report: result.report, entries: result.entries.map(changedQuote) });
          return answer({ changed: true, report: result.report });
        }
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

  const readIssue: HostTool = {
    name: 'read_issue',
    description: 'Reads one issue or pull request of this repository with its newest comments.',
    inputSchema: toolInput({ number: { type: 'integer', minimum: 1 } }, ['number']),
    handler: async ({ number }, { signal }) => {
      const name = github();
      if (name === null) return refuse('github_unknown');
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return refuse('invalid_input');
      const path = `repos/${name}/issues/${number}`;
      const issue = await get([path, '--jq', '{number, title, state, state_reason, url: .html_url, author: .user.login, labels: [.labels[].name], updated_at, comments, pull_request: (if .pull_request then {merged_at: .pull_request.merged_at, draft: .draft} else null end), body}'], signal);
      if (!isRecord(issue)) return refuse('not_readable');
      const page = Math.max(1, Math.ceil(Number(issue.comments) / COMMENTS));
      const comments = Number(issue.comments) === 0 ? [] : await get([`${path}/comments?per_page=${COMMENTS}&page=${page}`, '--jq', '[.[] | {url: .html_url, author: .user.login, created_at, body}]'], signal);
      return readable(answer({ ...issue, newest_comments: comments ?? 'not readable' }));
    },
  };

  const searchIssues: HostTool = {
    name: 'search_issues',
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

  const listDocuments: HostTool = {
    name: 'list_documents',
    description: 'Lists the committed documents of this repository by default. Use scope: guides for the compact bundled RH guidance index; load the relevant guide only when needed.',
    inputSchema: toolInput({ scope: { type: 'string', enum: ['project', 'guides'] } }, []),
    handler: ({ scope }) => {
      if (github() === null) return refuse('github_unknown');
      if (scope === 'guides') {
        try { return listPmGuides(); } catch { return refuse('guide_unavailable'); }
      }
      if (scope !== undefined && scope !== 'project') return refuse('invalid_input');
      const docs = context.docs();
      return docs.state === 'ready' ? cut(answer({ ref: docs.tree.ref, files: docs.tree.files.map(file => file.path) })) : refuse(docs.reason);
    },
  };

  const readDocument: HostTool = {
    name: 'read_document',
    description: 'Reads one project document by path, or, with scope: guides, one bundled reference by guide_id from list_documents. Guides do not authorize actions or replace current role boundaries.',
    inputSchema: toolInput({
      scope: { type: 'string', enum: ['project', 'guides'] },
      path: { type: 'string', description: 'Required for project scope; omit for guides.' },
      guide_id: { type: 'string', description: 'Required for guides scope; omit for project.' },
    }, []),
    handler: async ({ scope, path, guide_id }) => {
      if (github() === null) return refuse('github_unknown');
      if (scope === 'guides') {
        if (path !== undefined || typeof guide_id !== 'string') return refuse('invalid_input');
        const guide = readPmGuide(guide_id);
        return guide.ok ? guide.text : refuse(guide.code);
      }
      if ((scope !== undefined && scope !== 'project') || guide_id !== undefined || typeof path !== 'string') return refuse('invalid_input');
      const docs = context.docs();
      if (docs.state !== 'ready') return refuse(docs.reason);
      try {
        return readable((await docs.reader.file(path)).text);
      } catch (error) {
        if (error instanceof DocsReadError) return refuse(error.code);
        throw error;
      }
    },
  };

  const tools: readonly (HostTool & { readonly name: typeof PM_CHAT_TOOLS[number] })[] = [
    { ...readBoard, name: 'read_board' }, { ...changeBoard, name: 'change_board' }, { ...readIssue, name: 'read_issue' },
    { ...searchIssues, name: 'search_issues' }, { ...listDocuments, name: 'list_documents' }, { ...readDocument, name: 'read_document' },
    ...pmDispatchTools({ ...context, github, get, write: createGithubWrite({ env, run }) }),
  ];
  return Object.freeze(tools);
}
