import { afterEach, beforeEach, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { CosignProposalError, serializeCosignProposal } from '../../src/core/board/acceptance-gate/cosign-proposal';
import { cosignBodyDigest } from '../../src/core/review/cosign';
import { CosignLiveError, findLiveCosignDecision, readLiveCosignProposal } from '../../src/effects/board/acceptance-gate/cosign-live';
import type { GhCallResult } from '../../src/effects/board/collect-gh';
import { gitExecFileSync } from '../../src/effects/git/runner';
import { tmpWorkspace } from '../helpers/repo-fixture';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const PRIVATE = '/Users/someone/private https://example.test/secret';
const api = 'https://api.github.com/repos/';
const url = (id: number) => `https://github.com/Owner/Repo/pull/42#issuecomment-${id}`;
const fields = { head_sha: HEAD, kind: 'scope_growth', decision: 'Include both paths.', scope: ['src/a.ts'], evidence: [url(2)] } as const;
const body = serializeCosignProposal(fields);
const joint = 'Joint decision (orchestrator + gatekeeper): Both paths are needed for the type check.';

const isolated = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
let root: string;
beforeEach(() => {
  root = tmpWorkspace('cosign-live');
  Object.assign(process.env, { HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1' });
  gitExecFileSync(['init', '-q'], { cwd: root });
  gitExecFileSync(['remote', 'add', 'origin', 'git@github.com:owner/repo.git'], { cwd: root });
});
afterEach(() => {
  for (const [key, value] of Object.entries(isolated)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function comment(id: number, text: string, extra: object = {}) {
  return { html_url: url(id), created_at: '2026-01-01T00:00:00Z', author_association: 'OWNER', user: { login: 'owner' }, body: text, performed_via_github_app: null, ...extra };
}

function issue(number: number, extra: object = {}) {
  return { number, state: 'open', title: 'Item', html_url: `https://github.com/Owner/Repo/issues/${number}`, labels: [], milestone: null,
    repository_url: `${api}Owner/Repo`, body: null, comments: 0, issue_dependencies_summary: { total_blocked_by: 0 },
    sub_issues_summary: { total: 0 }, parent_issue_url: `${api}Owner/Repo/issues/7`, ...extra };
}

function fixture() {
  const repo = { id: 101, full_name: 'Owner/Repo' };
  const pull = {
    number: 42, html_url: 'https://github.com/Owner/Repo/pull/42', state: 'open', merged: false, merged_at: null, draft: false, body: 'Refs #8',
    updated_at: null, changed_files: 1, comments: 2, review_comments: 0, mergeable: true,
    base: { ref: 'main', sha: NEXT, repo }, head: { ref: 'codex/item', sha: HEAD, repo },
  };
  const live = {
    repository: { ...repo, default_branch: 'main' }, pull, pullAfter: undefined as object | undefined,
    parent: issue(7, { parent_issue_url: null, sub_issues_summary: { total: 1 } }), parentRepository: 'Owner/Repo',
    items: [issue(8)], comments: [comment(1, body), comment(2, joint)], failing: '',
  };
  let pullReads = 0;
  // The reader turns a thrown error into a code, so an unexpected call is recorded for each test to check.
  const unexpected: string[] = [];
  const refused = (args: readonly string[]): GhCallResult => { unexpected.push(args.join(' ')); return { status: 1, stdout: '', stderr: 'unexpected' }; };
  const gh_runner = (args: readonly string[]): GhCallResult => {
    const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
    const endpoint = args[3]!;
    if (args.slice(0, 3).join(' ') !== 'api --hostname github.com') return refused(args);
    if (endpoint === live.failing) return { status: 1, stdout: '', stderr: `gh: ${PRIVATE} (HTTP 404)` };
    if (endpoint === 'repos/owner/repo') return ok(live.repository);
    if (endpoint === 'repos/Owner/Repo/pulls/42') return ok(pullReads++ > 0 ? live.pullAfter ?? live.pull : live.pull);
    if (endpoint === `repos/${live.parentRepository}/issues/7`) return ok(live.parent);
    if (endpoint === 'repos/Owner/Repo/collaborators/owner/permission') return ok({ permission: 'write', user: { login: 'owner' } });
    if (endpoint === `repos/${live.parentRepository}/issues/7/sub_issues?per_page=50`) return ok([live.items]);
    const page = /^repos\/Owner\/Repo\/issues\/42\/comments\?per_page=20&page=(\d+)$/u.exec(endpoint);
    if (page !== null) return ok(live.comments.slice((Number(page[1]) - 1) * 20, Number(page[1]) * 20));
    return refused(args);
  };
  const input = { repo_root: root, gh_runner, parent: 7, pr: 42 };
  return { live, unexpected, resolve: (parent_repository?: string) => readLiveCosignProposal({ ...input, parent_repository, decision_url: url(1) }), find: () => findLiveCosignDecision(input) };
}

function refusal(task: () => unknown): string {
  try { task(); } catch (error) {
    if (!(error instanceof CosignLiveError || error instanceof CosignProposalError)) throw error;
    expect(error.message).toBe(`cosign ${error instanceof CosignLiveError ? 'live read' : 'proposal'} refused: ${error.code}`);
    expect(error.cause).toBeUndefined();
    return error.code;
  }
  return 'resolved';
}

test('a live proposal binds the GitHub repository, the open head and the cited evidence across comment pages', () => {
  const { live, unexpected, resolve, find } = fixture();
  live.comments = [comment(1, body), ...Array.from({ length: 20 }, (_, at) => comment(100 + at, 'Note.')), comment(2, joint)];
  live.pull.comments = live.comments.length;
  const selected = { repository: 'Owner/Repo', repository_id: '101', parent: 7, parent_repository: 'Owner/Repo', pr: 42, head_sha: HEAD, head_ref: 'codex/item' };
  expect(resolve()).toEqual({
    ...selected,
    proposal: {
      subject: { repository_id: '101', pr: 42, head_sha: HEAD, kind: 'scope_growth', scope: ['src/a.ts'],
        decision: { url: url(1), body_sha256: cosignBodyDigest(body) },
        evidence: [{ url: url(2), body_sha256: cosignBodyDigest(joint) }] },
      decision_text: fields.decision,
      evidence_text: [{ url: url(2), body: joint }],
    },
  });
  expect(find()).toEqual({ ...selected, decision_url: url(1) });
  expect(unexpected).toEqual([]);
});

test('a parent in another repository binds its own items of the pull request repository', () => {
  const plans = `${api}Owner/Plans`;
  const { live, unexpected, resolve } = fixture();
  live.parentRepository = 'Owner/Plans';
  live.parent = issue(7, { repository_url: plans, parent_issue_url: null, sub_issues_summary: { total: 2 } });
  live.items = [issue(8, { parent_issue_url: `${plans}/issues/7` }), issue(9, { repository_url: plans, parent_issue_url: `${plans}/issues/7` })];
  expect(resolve('Owner/Plans')).toMatchObject({ repository: 'Owner/Repo', parent: 7, parent_repository: 'Owner/Plans' });
  live.pull.body = 'Refs #9';
  expect(refusal(() => resolve('Owner/Plans'))).toBe('board_unbound');
  live.items[0] = issue(8);
  expect(refusal(() => resolve('Owner/Plans'))).toBe('board_incomplete');
  expect(unexpected).toEqual([]);
});

test('a fresh live read refuses private data edited into any signed text', () => {
  const { live, resolve, unexpected } = fixture();
  expect(resolve().proposal.decision_text).toBe(fields.decision);
  for (const change of [{ decision: 'Check logs.\napi_key=TEST_PLACEHOLDER' }, { scope: ['src/password=TEST_PLACEHOLDER'] }]) {
    live.comments[0] = comment(1, serializeCosignProposal({ ...fields, ...change }));
    expect(refusal(resolve)).toBe('proposal_private');
  }
  live.comments[0] = comment(1, body);
  live.comments[1] = comment(2, joint + '\r\nmachine example.invalid login test password TEST_PLACEHOLDER');
  expect(refusal(resolve)).toBe('proposal_private');
  expect(unexpected).toEqual([]);
});

test('a changed, closed or unbound live state supplies no proposal', () => {
  type Live = ReturnType<typeof fixture>['live'];
  const cases: readonly (readonly [string, (live: Live) => void, string])[] = [
    ['renamed repository', live => { live.repository.full_name = 'Owner/Other'; }, 'repository_unverified'],
    ['another repository id', live => { live.repository.id = 102; }, 'repository_unverified'],
    ['not a pull request', live => { live.failing = 'repos/Owner/Repo/pulls/42'; }, 'pull_request_unavailable'],
    ['closed pull request', live => { live.pull.state = 'closed'; }, 'pull_request_not_open'],
    ['draft pull request', live => { live.pull.draft = true; }, 'pull_request_draft'],
    ['head moved during the read', live => { live.pullAfter = { ...live.pull, head: { ...live.pull.head, sha: NEXT } }; }, 'pull_request_changed'],
    ['body changed during the read', live => { live.pullAfter = { ...live.pull, body: 'Refs #9' }; }, 'pull_request_changed'],
    ['closed during the read', live => { live.pullAfter = { ...live.pull, state: 'closed' }; }, 'pull_request_not_open'],
    ['inaccessible board', live => { live.failing = 'repos/Owner/Repo/issues/7'; }, 'board_unavailable'],
    ['pull request as the parent', live => { live.parent = { ...live.parent, pull_request: {} } as typeof live.parent; }, 'board_unavailable'],
    ['closed parent', live => { live.parent.state = 'closed'; }, 'board_closed'],
    ['missing sub-issue row', live => { live.parent.sub_issues_summary.total = 2; }, 'board_incomplete'],
    ['sub-issue of another parent', live => { live.items = [issue(8, { parent_issue_url: `${api}Owner/Repo/issues/6` })]; }, 'board_incomplete'],
    ['link to the parent only', live => { live.pull.body = 'Refs #7'; }, 'board_unbound'],
    ['item with the same number in another repository', live => { live.items = [issue(8, { repository_url: `${api}Owner/Other` })]; }, 'board_unbound'],
    ['inaccessible comments', live => { live.failing = 'repos/Owner/Repo/issues/42/comments?per_page=20&page=1'; }, 'comments_unavailable'],
    ['comment posted during the read', live => { live.pullAfter = { ...live.pull, comments: 3 }; }, 'page_truncated'],
    ['proposal for an old head', live => { live.comments[0] = comment(1, serializeCosignProposal({ ...fields, head_sha: NEXT })); }, 'head_drift'],
    ['missing app provenance', live => { live.comments[1] = comment(2, 'Type check passed.', { performed_via_github_app: undefined }); }, 'comment_provenance_unobserved'],
  ];
  for (const [name, change, code] of cases) {
    const { live, unexpected, resolve } = fixture();
    change(live);
    expect(refusal(resolve), name).toBe(code);
    expect(unexpected, name).toEqual([]);
  }
  for (const origin of ['https://github.com/owner/fork.git', 'https://example.test/owner/repo.git']) {
    gitExecFileSync(['remote', 'set-url', 'origin', origin], { cwd: root });
    const { live, unexpected, resolve } = fixture();
    live.failing = 'repos/owner/fork';
    expect(refusal(resolve), origin).toBe('repository_unverified');
    expect(unexpected, origin).toEqual([]);
  }
});

test('the decision locator returns only the one proposal on the live head', () => {
  const cases = [
    ['old head only', [comment(1, serializeCosignProposal({ ...fields, head_sha: NEXT }))], 'comment_missing'],
    ['no write access', [comment(1, body, { author_association: 'NONE' })], 'comment_missing'],
    ['cloud comment', [comment(1, body, { performed_via_github_app: { slug: 'claude' } })], 'comment_missing'],
    ['two proposals', [comment(1, body), comment(2, body)], 'proposal_ambiguous'],
    ['missing app provenance', [comment(1, body, { performed_via_github_app: undefined })], 'comment_provenance_unobserved'],
    ['unread comment', [], 'page_truncated'],
  ] as const;
  for (const [name, comments, code] of cases) {
    const { live, unexpected, find } = fixture();
    live.comments = [...comments];
    live.pull.comments = Math.max(1, comments.length);
    expect(refusal(find), name).toBe(code);
    expect(unexpected, name).toEqual([]);
  }
});
