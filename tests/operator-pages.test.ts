import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CARD_COMPONENTS,
  CARD_KINDS,
  renderCardText,
  type CardV1,
  type PermissionGateCardV1,
  type PlanReviewCardV1,
  type InlineTextDiffCardV1,
  type ArtifactCardV1,
} from '../src/core/board/cards';
import {
  PAGE_CSP,
  PAGE_MAX_BYTES,
  PAGE_MAX_VERSIONS,
  PageError,
  PAGE_STORE_DIR,
  parseClaudeArtifactFrames,
} from '../src/core/operator/pages';
import { createAskQuestion, questionCard } from '../src/core/board/attention-inbox/ask-question';
import {
  listPages,
  readPageVersion,
  savePage,
  type PublishedPageV1,
  type SavedPageV1,
} from '../src/effects/operator/pages';
import { buildPageCommand } from '../src/cli/commands/page';
import { buildProgram } from '../src/cli/index';
import { decodeOperatorPageVersion, decodeOperatorPages } from '../src/core/operator/pages-read';
import { startOperatorServer } from '../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../src/effects/repo-registry';
import { registeredReposFixture, writeRegistry } from './helpers/registered-repos';
import { commitAll, initGitRepo, run, sandboxEnv, tmpWorkspace, writeShellExecutableFixture } from './helpers/repo-fixture';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(prefix: string): string {
  const root = tmpWorkspace(prefix);
  roots.push(root);
  initGitRepo(root);
  return root;
}

function git(cwd: string, args: readonly string[]): string {
  const result = run('git', [...args], cwd);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const CLI = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const PR_URL = 'https://github.com/fixture/pages/pull/7';
const SOURCE_URL = 'https://claude.ai/artifact/synthetic';

function streamJson(...frames: unknown[]): string {
  return frames.map(frame => JSON.stringify(frame)).join('\n') + '\n';
}

function artifactFrames(path: string, metadata: Record<string, unknown> = {}, id = 'tool-1') {
  const tool = { type: 'tool_use', name: 'Artifact', id, input: { file_path: path } };
  const reply = { type: 'tool_result', tool_use_id: tool.id, is_error: false, content: 'private-tool-output' };
  const assistant = { type: 'assistant', message: { role: 'assistant', content: [tool] } };
  const user = {
    type: 'user', message: { role: 'user', content: [reply] },
    tool_use_result: { url: SOURCE_URL, path, title: 'Page', ...metadata },
  };
  return { assistant, user, tool, reply };
}

function fileToolFrames(name: 'Write' | 'Edit', path: string) {
  const tool = { type: 'tool_use', name, id: 'file-' + name, input: { file_path: path, content: 'private-draft' } };
  return [
    { type: 'assistant', message: { role: 'assistant', content: [tool] } },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, is_error: false, content: 'done' }] },
      tool_use_result: { url: 'https://claude.ai/artifact/unrelated', path: 'other.html', title: 'discard', version: 'discard' },
    },
  ];
}

function artifactSave(root: string, env: NodeJS.ProcessEnv, input: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, 'page', 'save', ...args, '--claude-artifact-result', '--json'], {
    cwd: root, env: sandboxEnv(env), input, encoding: 'utf8',
  });
}

function publicationFixture(root: string, trackingHead?: string) {
  const dir = tmpWorkspace('page-publication');
  roots.push(dir);
  const bare = join(dir, 'pages.git');
  git(root, ['clone', '--bare', '--local', root, bare]);
  git(root, ['remote', 'add', 'origin', 'git@github.com:fixture/pages.git']);
  if (trackingHead !== undefined) {
    git(root, ['update-ref', 'refs/remotes/origin/main', trackingHead]);
    git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  }
  const ssh = join(dir, 'ssh');
  const gh = join(dir, 'gh');
  const log = join(dir, 'gh.log');
  // Only the two local Git transports can run. No command or path comes from the SSH arguments.
  writeShellExecutableFixture(dir, ssh, `#!/bin/sh
case "$*" in
  *git-upload-pack*) exec git upload-pack "$PAGE_REMOTE" ;;
  *git-receive-pack*)
    if [ -f "$PAGE_REMOTE/reject" ]; then echo transport-diagnostic >&2; exit 1; fi
    if [ -f "$PAGE_REMOTE/race" ]; then
      read -r ref oid < "$PAGE_REMOTE/race"
      git --git-dir="$PAGE_REMOTE" update-ref "$ref" "$oid" '' || exit 1
      rm "$PAGE_REMOTE/race"
    fi
    exec git receive-pack "$PAGE_REMOTE" ;;
  *) exit 1 ;;
esac
`);
  writeShellExecutableFixture(dir, gh, `#!/bin/sh
printf '%s\\n' "$@" >> "$PAGE_LOG"
[ "$1 $2" = "pr create" ] || exit 1
case "$*" in
  *"--head fail-pr "*) echo provider-diagnostic >&2; exit 1 ;;
  *"--head wrong-url "*) echo https://github.com/fixture/other/pull/1 ;;
  *) echo ${PR_URL} ;;
esac
`);
  const env = {
    ...registeredReposFixture(dir).env,
    GIT_ALLOW_PROTOCOL: 'ssh', GIT_SSH_COMMAND: `"${ssh}"`, GIT_SSH_VARIANT: 'ssh', PAGE_REMOTE: bare,
    REPO_HARNESS_GH_BIN: gh, PAGE_LOG: log, GH_REPO: 'fixture/elsewhere',
  };
  const cli = (...args: string[]) => run(process.execPath, [CLI, 'page', ...args], root, env);
  const publish = (...args: string[]): PublishedPageV1 => {
    const result = cli('publish', ...args, '--json');
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  return { bare, log, cli, publish, env };
}

const MODEL_ID = 'capability.runtime-harness.operator';
const MODEL_NODE = '.archcontext/model/nodes/capability.runtime-harness.operator.yaml';

function writeModelNode(root: string, extra = ''): void {
  mkdirSync(join(root, '.archcontext', 'model', 'nodes'), { recursive: true });
  writeFileSync(join(root, MODEL_NODE), [
    'schemaVersion: archcontext.node/v2',
    `id: ${MODEL_ID}`,
    'kind: capability',
    'name: Operator Board',
    'source:',
    '  include:',
    '    - src/effects/operator/**',
    '  entrypoints: []',
    extra,
  ].join('\n'));
}

function sampleCards(): readonly CardV1[] {
  const question = createAskQuestion({
    question_id: 'q-card-format',
    repository_id: '42',
    thread_id: 'issue:4360',
    issue: 4360,
    question: 'Proceed with the page?',
    boundary: 'ordinary',
    choices: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    created_at: '2026-12-19T00:00:00.000Z',
  });
  const permission: PermissionGateCardV1 = {
    protocol: 1,
    kind: CARD_KINDS.PermissionGate,
    component: 'PermissionGate',
    request_id: 'req-1',
    action: 'Run tests',
    resource: 'worktree',
    reason: 'Verify the change',
    details: [],
    status: 'pending',
  };
  const plan: PlanReviewCardV1 = {
    protocol: 1,
    kind: CARD_KINDS.PlanReview,
    component: 'PlanReview',
    plan_id: 'plan-1',
    title: 'Page store',
    summary: 'Add the bounded page store',
    steps: [{ id: 's1', title: 'Store', detail: 'Write a version' }],
    status: 'pending',
  };
  const diff: InlineTextDiffCardV1 = {
    protocol: 1,
    kind: CARD_KINDS.InlineTextDiff,
    component: 'InlineTextDiff',
    change_id: 'change-1',
    path: 'src/core/operator/pages.ts',
    hunks: [{
      header: '-1,1 +1,2',
      lines: [{ kind: 'remove', text: 'old' }, { kind: 'add', text: 'new' }],
    }],
    additions: 1,
    deletions: 1,
  };
  const artifact: ArtifactCardV1 = {
    protocol: 1,
    kind: CARD_KINDS.ArtifactCard,
    component: 'ArtifactCard',
    artifact_id: 'demo',
    title: 'Demo',
    version: 1,
    media_type: 'text/html',
    size_bytes: 100,
    sha256: 'a'.repeat(64),
    path: '.repo-harness/artifacts/demo/v0001.html',
  };
  return [questionCard(question), permission, plan, diff, artifact];
}

describe('card data format', () => {
  test('the question card is the DecisionPrompt member of the one card format', () => {
    const cards = sampleCards();
    expect(cards.map(card => card.component)).toEqual([...CARD_COMPONENTS]);
    for (const card of cards) {
      expect(renderCardText(card)).toContain(card.component);
    }
    expect(renderCardText(cards[1]!)).toBe([
      'PermissionGate',
      'Request ID: req-1',
      'Action: Run tests',
      'Resource: worktree',
      'Reason: Verify the change',
      'Status: pending',
    ].join('\n'));
    const question = createAskQuestion({
      question_id: 'q-member',
      repository_id: '42',
      thread_id: 'issue:4360',
      issue: 4360,
      question: 'Ship this?',
      boundary: 'ordinary',
      choices: [{ id: 'yes', label: 'Yes' }],
      created_at: '2026-12-19T00:00:00.000Z',
    });
    const card = questionCard(question);
    expect(card.kind).toBe(CARD_KINDS.DecisionPrompt);
    expect(renderCardText(card)).toContain('Question ID: q-member');
  });
});

describe('page store', () => {
  test('a Claude Artifacts page and a host page share .repo-harness/artifacts with a CSP shell', () => {
    const root = repo('page-store-shared');
    const file = join(root, 'page.html');
    writeFileSync(file, '<h1>From Claude Artifacts</h1>');
    const { assistant, user } = artifactFrames(file);
    const saved = artifactSave(root, registeredReposFixture(root).env, streamJson(assistant, user),
      'native-artifact', '--file', 'page.html', '--title', 'Native Artifacts');
    expect(saved.status, saved.stderr).toBe(0);
    const native: SavedPageV1 = JSON.parse(saved.stdout);
    expect(native.page.claude_artifact).toEqual({ url: SOURCE_URL, title: 'Page' });
    expect(native.card.claude_artifact).toEqual(native.page.claude_artifact);
    const host = savePage(root, {
      name: 'host-page',
      html: '<p>From a host without Artifacts</p>',
      now: () => '2026-12-19T00:00:00.000Z',
    });
    expect(native.page.path).toBe(`${PAGE_STORE_DIR}/native-artifact/v0001.html`);
    expect(host.page.path).toBe(`${PAGE_STORE_DIR}/host-page/v0001.html`);
    expect(host.page).not.toHaveProperty('claude_artifact');
    expect(host.card).not.toHaveProperty('claude_artifact');
    const nativeFile = join(root, native.page.path);
    const hostFile = join(root, host.page.path);
    expect(existsSync(nativeFile)).toBe(true);
    expect(existsSync(hostFile)).toBe(true);
    const html = readFileSync(nativeFile, 'utf8');
    expect(html).toContain(`http-equiv="Content-Security-Policy" content="${PAGE_CSP}"`);
    expect(html).toContain('From Claude Artifacts');
    expect(readFileSync(join(root, PAGE_STORE_DIR, '.gitignore'), 'utf8')).toBe('*\n');
    expect(run('git', ['check-ignore', '-q', native.page.path], root).status).toBe(0);
    expect(listPages(root).map(page => page.name)).toEqual(['host-page', 'native-artifact']);
    expect(renderCardText(native.card)).toContain('Native Artifacts');
    const stored = readPageVersion(root, 'native-artifact');
    expect(stored.page).toEqual(native.page);
    expect(stored.page.sha256).toBe(native.page.sha256);
    expect(stored.html).toBe(html);
  });

  test('a page saved from a linked worktree stays in the primary checkout after worktree removal', () => {
    const root = repo('page-store-primary');
    writeFileSync(join(root, 'README.md'), 'base\n');
    commitAll(root, 'base');
    const worktreeParent = tmpWorkspace('page-store-linked-parent');
    roots.push(worktreeParent);
    const linked = join(worktreeParent, 'wt');
    expect(run('git', ['worktree', 'add', '-b', 'feature', linked], root).status).toBe(0);
    savePage(linked, { name: 'kept-page', html: '<p>kept in primary</p>' });
    expect(existsSync(join(root, PAGE_STORE_DIR, 'kept-page', 'v0001.html'))).toBe(true);
    expect(existsSync(join(linked, PAGE_STORE_DIR, 'kept-page', 'v0001.html'))).toBe(false);
    expect(readPageVersion(linked, 'kept-page').html).toContain('kept in primary');
    const removed = run('git', ['worktree', 'remove', linked], root);
    expect(removed.status).toBe(0);
    expect(existsSync(linked)).toBe(false);
    expect(readPageVersion(root, 'kept-page').html).toContain('kept in primary');
  });

  test('a bare or separate git common directory is refused', () => {
    const bare = tmpWorkspace('page-store-bare');
    roots.push(bare);
    expect(run('git', ['init', '--bare'], bare).status).toBe(0);
    let bareCode: string | null = null;
    try { savePage(bare, { name: 'page', html: '<p>x</p>' }); } catch (error) { bareCode = error instanceof PageError ? error.code : null; }
    expect(bareCode).toBe('page_store_not_primary');

    const container = tmpWorkspace('page-store-separate');
    roots.push(container);
    const work = join(container, 'work');
    const gitdir = join(container, 'gitdir');
    mkdirSync(work);
    expect(run('git', ['init', '-b', 'main', '--separate-git-dir', gitdir], work).status).toBe(0);
    let separateCode: string | null = null;
    try { savePage(work, { name: 'page', html: '<p>x</p>' }); } catch (error) { separateCode = error instanceof PageError ? error.code : null; }
    expect(separateCode).toBe('page_store_not_primary');
  });

  test('versions stop at 50 and refuse the next one', () => {
    const root = repo('page-store-versions');
    for (let index = 1; index <= PAGE_MAX_VERSIONS; index++) {
      const saved = savePage(root, { name: 'capped', html: `<p>${index}</p>` });
      expect(saved.page.version).toBe(index);
    }
    let code: string | null = null;
    try {
      savePage(root, { name: 'capped', html: '<p>51</p>' });
    } catch (error) {
      code = error instanceof PageError ? error.code : null;
    }
    expect(code).toBe('page_version_limit');
    expect(existsSync(join(root, PAGE_STORE_DIR, 'capped', 'v0051.html'))).toBe(false);
  });

  test('a page over 512 KiB is refused without writing a version', () => {
    const root = repo('page-store-size');
    let code: string | null = null;
    try {
      savePage(root, { name: 'huge', html: `<p>${'a'.repeat(PAGE_MAX_BYTES)}</p>` });
    } catch (error) {
      code = error instanceof PageError ? error.code : null;
    }
    expect(code).toBe('page_content_too_large');
    expect(existsSync(join(root, PAGE_STORE_DIR, 'huge'))).toBe(false);
  });

  test('page names stay lower-case inside the folder and never overwrite a foreign file', () => {
    const root = repo('page-store-safety');
    for (const name of ['../escape', 'nested/name', '.hidden', 'a..b', 'Case']) {
      let code: string | null = null;
      try { savePage(root, { name, html: '<p>x</p>' }); } catch (error) { code = error instanceof PageError ? error.code : null; }
      expect(code).toBe('page_name_invalid');
    }
    const foreign = join(root, PAGE_STORE_DIR, 'demo', 'v0001.html');
    mkdirSync(join(root, PAGE_STORE_DIR, 'demo'), { recursive: true });
    writeFileSync(foreign, 'user content');
    const saved = savePage(root, { name: 'demo', html: '<p>rh page</p>' });
    expect(saved.page.version).toBe(2);
    expect(readFileSync(foreign, 'utf8')).toBe('user content');
    const paths = [saved.page.path, `${PAGE_STORE_DIR}/demo/v0002.json`];
    expect(git(root, ['check-ignore', ...paths]).split('\n')).toEqual(paths);
  });

  test('save refuses a user-owned ignore file in an existing artifact directory', () => {
    const root = repo('page-store-ignore');
    mkdirSync(join(root, PAGE_STORE_DIR), { recursive: true });
    const guard = join(root, PAGE_STORE_DIR, '.gitignore');
    writeFileSync(guard, 'user-rule\n');
    expect(() => savePage(root, { name: 'demo', html: '<p>rh</p>' })).toThrow(PageError);
    expect(readFileSync(guard, 'utf8')).toBe('user-rule\n');
    expect(existsSync(join(root, PAGE_STORE_DIR, 'demo'))).toBe(false);
  });

  test('a symlinked page folder is refused', () => {
    const root = repo('page-store-symlink');
    const outside = tmpWorkspace('page-store-outside');
    roots.push(outside);
    mkdirSync(join(root, PAGE_STORE_DIR), { recursive: true });
    symlinkSync(outside, join(root, PAGE_STORE_DIR, 'linked'));
    let code: string | null = null;
    try {
      savePage(root, { name: 'linked', html: '<p>x</p>' });
    } catch (error) {
      code = error instanceof PageError ? error.code : null;
    }
    expect(code).toBe('page_store_unsafe');
    expect(existsSync(join(outside, 'v0001.html'))).toBe(false);
  });
});

describe('rh page command and publish', () => {
  test('requires correlated native Artifact exchanges for the selected file and a single URL', () => {
    const { assistant, user, tool, reply } = artifactFrames('page.html');
    const call = (change: object) => ({ ...assistant, message: { content: [{ ...tool, ...change }] } });
    const answer = (change: object) => ({ ...user, message: { content: [{ ...reply, ...change }] } });
    const output = (change: object) => ({ ...user, tool_use_result: { ...user.tool_use_result, ...change } });
    const update = artifactFrames('page.html', { version: 'stable', title: 'Changed' }, 'tool-2');
    const mixed = artifactFrames('page.html', { url: 'https://claude.ai/artifact/mixed' }, 'tool-2');
    const invalid = [
      '', '{private-invalid-json', streamJson(user.tool_use_result), streamJson(user), streamJson(assistant),
      streamJson(assistant, { ...user, tool_use_result: undefined }),
      streamJson(call({ name: 'mcp__fixture__Artifact' }), user),
      streamJson(call({ input: { file_path: 'other.html' } }), user),
      ...['type_url', 'files', 'edits', 'quickstart'].map(key =>
        streamJson(call({ input: { ...tool.input, [key]: 'private' } }), user)),
      streamJson(assistant, { ...user, tool_use_result: { artifacts: [user.tool_use_result] } }),
      streamJson(assistant, answer({ tool_use_id: 'other' })),
      streamJson(assistant, answer({ is_error: true })),
      streamJson(assistant, answer({ is_error: undefined })),
      streamJson(assistant, assistant, user), streamJson(assistant, user, user),
      streamJson(assistant, user, assistant, user),
      streamJson(assistant, update.assistant, user, update.user),
      streamJson(assistant, user, mixed.assistant, mixed.user),
      streamJson(assistant, user, ...fileToolFrames('Edit', 'page.html'), mixed.assistant, mixed.user),
      streamJson(assistant, output({ version: 'stable' }), update.assistant, update.user),
      streamJson(...fileToolFrames('Write', 'page.html')),
      streamJson(assistant, user, ...fileToolFrames('Write', 'page.html')),
      streamJson(assistant, user, call({ id: 'edit', name: 'Edit', input: {} }), answer({ tool_use_id: 'edit' })),
      streamJson(assistant, user, fileToolFrames('Edit', 'page.html')[0]),
      streamJson(assistant, { ...user, message: { content: [reply, reply] } }),
      streamJson({ ...assistant, session_id: 'one' }, { ...user, session_id: 'two' }),
      streamJson(assistant, user, { type: 'result', is_error: true }),
      streamJson(assistant, output({ path: 'other.html' })),
      streamJson(assistant, output({ version: { path: 'private' } })),
      streamJson(assistant, output({ audience: 'a'.repeat(1025) })),
      ...['http://claude.ai/artifact/a', 'https://claude.ai.evil.test/artifact/a', 'https://user@claude.ai/artifact/a',
        'https://claude.ai/share/a', SOURCE_URL + '/more', SOURCE_URL + '?private', SOURCE_URL + '#private']
        .map(url => streamJson(assistant, output({ url }))),
    ];
    for (const input of invalid) {
      expect(() => parseClaudeArtifactFrames(input, path => path === 'page.html'), input).toThrow(PageError);
    }
    const unrelated = streamJson(assistant, user, ...fileToolFrames('Edit', 'other.html'));
    expect(parseClaudeArtifactFrames(unrelated, path => path === 'page.html')).toEqual({ url: SOURCE_URL, title: 'Page' });
  });

  test('an edit after publication requires a confirmed update before the CLI saves the first version', () => {
    const root = repo('page-artifact-edit');
    const { env } = registeredReposFixture(root);
    const file = join(root, 'page.html');
    writeFileSync(file, '<p>edited draft</p>');
    const first = artifactFrames('page.html', { version: 1 });
    const update = artifactFrames(file, { version: 2 }, 'tool-2');
    const edited = [
      ...fileToolFrames('Write', file), first.assistant, first.user, ...fileToolFrames('Edit', './page.html'),
    ];
    const save = (...frames: unknown[]) => artifactSave(root, env,
      streamJson(...edited, ...frames, { type: 'result', subtype: 'success', is_error: false }), 'demo', '--file', 'page.html');
    const stale = save();
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('page_artifact_invalid');
    expect(stale.stderr).not.toContain('private');
    expect(existsSync(join(root, PAGE_STORE_DIR))).toBe(false);

    const saved = save(update.assistant, update.user);
    expect(saved.status, saved.stderr).toBe(0);
    const { page, html } = readPageVersion(root, 'demo', 1);
    expect(page.claude_artifact).toEqual({ url: SOURCE_URL, title: 'Page', version: 2 });
    expect(html).toContain('<p>edited draft</p>');
    expect(html).not.toContain('private');
  });

  test('the CLI rejects missing or non-HTML files and never echoes private input', () => {
    const root = repo('page-artifact-refusal');
    const { env } = registeredReposFixture(root);
    const file = join(root, 'private-missing.html');
    const { assistant, user } = artifactFrames(file);
    const frames = streamJson(assistant, user);
    const other = artifactFrames('private.txt');
    writeFileSync(join(root, 'private.txt'), 'not HTML');
    const binary = artifactFrames('private.html');
    writeFileSync(join(root, 'private.html'), new Uint8Array([0xff, 0xfe]));
    for (const result of [
      artifactSave(root, env, frames, 'demo'),
      artifactSave(root, env, frames, 'demo', '--file', '-'),
      artifactSave(root, env, streamJson(other.assistant, other.user), 'demo', '--file', 'private.txt'),
      artifactSave(root, env, streamJson(binary.assistant, binary.user), 'demo', '--file', 'private.html'),
      artifactSave(root, env, frames, 'demo', '--file', file),
      artifactSave(root, env, '{private-invalid-json', 'demo', '--file', file),
    ]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/page_(?:artifact_invalid|content_unreadable)/u);
      expect(result.stderr).not.toContain(root);
      expect(result.stderr).not.toContain('private');
    }
    expect(existsSync(join(root, PAGE_STORE_DIR))).toBe(false);
  });

  test('a mismatched result stops the CLI before any HTML read', async () => {
    const root = repo('page-artifact-read');
    writeFileSync(join(root, 'page.html'), '<p>selected</p>');
    const { assistant, user } = artifactFrames('./page.html', { path: 'other.html' });
    const reads: string[] = [];
    const command = buildPageCommand({
      cwd: root, stderr: () => {},
      readFile: path => { reads.push(path); return streamJson(assistant, user); },
    });
    const previous = process.exitCode;
    try {
      await command.parseAsync(['save', 'demo', '--file', 'page.html', '--claude-artifact-result'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(reads).toEqual(['-']);
      expect(listPages(root)).toEqual([]);
    } finally {
      process.exitCode = previous ?? 0;
    }
  });

  test('only publish pushes the stored page and its ownership in one PR without touching the checkout or main', () => {
    const root = repo('page-publish');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { bare, cli, publish, log, env } = publicationFixture(root, base);
    writeFileSync(join(root, 'draft.html'), '<h1>Demo 頁面</h1>\r\n');
    git(root, ['add', 'draft.html']);
    const { assistant, user } = artifactFrames(join(root, 'draft.html'), {
      title: 'private-title', audience: 'private-audience', version: 'private-version', extra: 'private-extra',
    });
    const saved = artifactSave(root, env, streamJson(assistant, user), 'demo', '--file', 'draft.html', '--title', 'Demo Page');
    expect(saved.status, saved.stderr).toBe(0);
    const bytes = readFileSync(join(root, JSON.parse(saved.stdout).page.path));
    expect(bytes.toString('utf8')).toContain('<h1>Demo 頁面</h1>\r\n');
    const shown = cli('show', 'demo');
    expect(shown.status, shown.stderr).toBe(0);
    expect(Buffer.from(shown.stdout)).toEqual(bytes);
    expect(cli('list').status).toBe(0);
    expect(existsSync(log)).toBe(false);
    expect(git(bare, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe('refs/heads/main');
    const published = publish('demo');
    expect(published.branch).toBe('artifacts/demo-v1');
    expect(published.base_commit).toBe(base);
    expect(published.base_branch).toBe('main');
    expect(published.pr_url).toBe(PR_URL);
    expect(readFileSync(log, 'utf8').split('\n').slice(0, 8)).toEqual([
      'pr', 'create', '--repo', 'fixture/pages', '--head', published.branch, '--base', 'main',
    ]);
    expect(git(bare, ['rev-parse', 'main'])).toBe(base);
    expect(git(bare, ['rev-parse', published.branch])).toBe(published.commit);
    expect(git(bare, ['diff', '--name-only', base, published.commit]).split('\n')).toEqual([MODEL_NODE, published.path]);
    expect(published.path).toBe('docs/artifacts/demo.html');
    expect(published.ownership).toEqual({
      node_path: MODEL_NODE,
      owner_id: MODEL_ID,
    });
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${published.branch}`])).toBe('1');
    expect(existsSync(join(root, 'docs', 'artifacts', 'demo.html'))).toBe(false);
    const html = run('git', ['show', `${published.branch}:docs/artifacts/demo.html`], root).stdout;
    expect(html).toBe(bytes.toString('utf8'));
    const model = run('git', ['show', `${published.branch}:${MODEL_NODE}`], root).stdout;
    const publication = [html, model, git(bare, ['log', '-1', '--format=%B', published.commit]), readFileSync(log, 'utf8')].join('\n');
    for (const value of [root, SOURCE_URL, 'private-', 'claude_artifact']) expect(publication).not.toContain(value);
    expect(model).toContain('    - docs/artifacts/**\n');
    expect(model.endsWith('\n')).toBe(true);
    expect(git(root, ['diff', '--numstat', `${base}..${published.branch}`, '--', MODEL_NODE])).toBe(`1\t0\t${MODEL_NODE}`);
    expect(git(root, ['branch', '--show-current'])).toBe('main');
    expect(git(root, ['diff', '--cached', '--name-only'])).toBe('draft.html');
  });

  test('publish from a feature branch puts exactly one commit above the remote default branch and uses its model', () => {
    const root = repo('page-publish-feature');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { bare, cli, publish, log } = publicationFixture(root, base);
    expect(run('git', ['checkout', '-b', 'feature'], root).status).toBe(0);
    writeFileSync(join(root, 'feature.txt'), 'feature only\n');
    writeFileSync(join(root, MODEL_NODE), readFileSync(join(root, MODEL_NODE), 'utf8') + 'feature_only: true\n');
    commitAll(root, 'feature');
    savePage(root, { name: 'demo', html: '<p>feature branch</p>' });
    const published = publish('demo');
    expect(published.base_commit).toBe(base);
    expect(git(root, ['rev-parse', `${published.branch}^`])).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${published.branch}`])).toBe('1');
    expect(run('git', ['show', `${published.branch}:feature.txt`], root).status).not.toBe(0);
    const model = run('git', ['show', `${published.branch}:${MODEL_NODE}`], root).stdout;
    expect(model).not.toContain('feature_only');
    expect(model).toContain('    - docs/artifacts/**\n');
    expect(git(root, ['diff', '--numstat', `${base}..${published.branch}`, '--', MODEL_NODE])).toBe(`1\t0\t${MODEL_NODE}`);
    savePage(root, { name: 'explicit', html: '<p>explicit base</p>' });
    const explicit = publish('explicit', '--base', 'main');
    expect(explicit.base_commit).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${explicit.branch}`])).toBe('1');
    git(bare, ['branch', 'release', base]);
    git(root, ['branch', 'release', base]);
    const release = cli('publish', 'explicit', '--base', 'release', '--branch', 'docs/release');
    expect(release.status, release.stderr).toBe(0);
    expect(release.stdout).toContain(PR_URL);
    expect(readFileSync(log, 'utf8')).toContain('--head\ndocs/release\n--base\nrelease\n');
  });

  test('publish returns an existing owner and refuses a missing base, an existing branch and a foreign file', () => {
    const noBase = repo('page-publish-nobase');
    writeFileSync(join(noBase, 'README.md'), 'base\n');
    commitAll(noBase, 'base');
    savePage(noBase, { name: 'demo', html: '<p>rh</p>' });
    const withoutTracking = publicationFixture(noBase);
    expect(withoutTracking.cli('publish', 'demo').stderr).toContain('page_publish_base_missing');
    const noBaseHead = git(noBase, ['rev-parse', 'HEAD']);
    const publishedWithBase = withoutTracking.publish('demo', '--base', noBaseHead);
    expect(publishedWithBase.base_commit).toBe(noBaseHead);

    const root = repo('page-publish-refusals');
    writeModelNode(root);
    mkdirSync(join(root, 'docs', 'artifacts'), { recursive: true });
    writeFileSync(join(root, 'docs', 'artifacts', 'foreign.html'), 'user page');
    writeFileSync(join(root, '.archcontext', 'model', 'nodes', 'capability.other.yaml'), [
      'schemaVersion: archcontext.node/v2',
      'id: capability.other',
      'kind: capability',
      'name: Other',
      'source:',
      '  include:',
      '    - docs/artifacts/**',
      '',
    ].join('\n'));
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { cli, publish } = publicationFixture(root, base);
    savePage(root, { name: 'foreign', html: '<p>rh</p>' });
    expect(cli('publish', 'foreign').stderr).toContain('page_publish_foreign');
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    const existingOwner = publish('demo');
    expect(existingOwner.ownership).toEqual({
      node_path: '.archcontext/model/nodes/capability.other.yaml',
      owner_id: 'capability.other',
    });
    expect(git(root, ['diff', '--name-only', `${base}..${existingOwner.branch}`])).toBe('docs/artifacts/demo.html');
    expect(cli('publish', 'demo', '--version', '1', '--branch', 'artifacts/demo-v1').stderr).toContain('page_publish_branch_exists');
  });

  test('refuses existing remote heads, a stale base and a different push repository before creating a branch', () => {
    const root = repo('page-publish-target');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { bare, log, cli } = publicationFixture(root, base);
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    git(bare, ['branch', 'trunk', base]);
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    git(bare, ['branch', 'existing', base]);
    for (const branch of ['main', 'trunk', 'existing']) {
      const result = cli('publish', 'demo', '--branch', branch);
      expect(result.status).toBe(1);
      expect(git(bare, ['rev-parse', branch])).toBe(base);
    }
    writeFileSync(join(root, 'local.txt'), 'local only\n');
    commitAll(root, 'local');
    expect(cli('publish', 'demo', '--base', 'main').stderr).toContain('page_publish_base_missing');
    git(root, ['remote', 'set-url', '--push', 'origin', 'git@github.com:fixture/other.git']);
    expect(cli('publish', 'demo').stderr).toContain('page_publish_invalid');
    expect(git(root, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe('refs/heads/main');
    expect(existsSync(log)).toBe(false);
  });

  test('partial publication reports the retained commit without exposing Git or gh diagnostics', () => {
    const root = repo('page-publish-recovery');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { bare, log, cli } = publicationFixture(root, base);
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    for (const branch of ['fail-pr', 'wrong-url', 'fail-push']) {
      const pushFailed = branch === 'fail-push';
      if (pushFailed) writeFileSync(join(bare, 'reject'), '');
      const result = cli('publish', 'demo', '--branch', branch, '--json');
      const commit = git(root, ['rev-parse', `refs/heads/${branch}`]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(pushFailed ? 'page_publish_push_failed' : 'page_publish_pr_failed');
      expect(result.stderr).toContain(branch);
      expect(result.stderr).toContain(commit);
      expect(result.stderr).not.toContain('-diagnostic');
      expect(git(bare, ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`])).toBe(pushFailed ? '' : commit);
    }
    expect(readFileSync(log, 'utf8')).not.toContain('fail-push');
    expect(git(bare, ['rev-parse', 'main'])).toBe(base);
  });

  test('publish never updates a remote branch created after the preflight read', () => {
    const root = repo('page-publish-race');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    const { bare, log, cli } = publicationFixture(root, base);
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    // The fixture creates this ref when the push connects, after ls-remote has returned.
    writeFileSync(join(bare, 'race'), `refs/heads/raced ${base}\n`);
    const result = cli('publish', 'demo', '--branch', 'raced', '--json');
    expect(existsSync(join(bare, 'race'))).toBe(false);
    expect({
      remote: git(bare, ['rev-parse', 'refs/heads/raced']),
      ghCalled: existsSync(log),
      status: result.status,
      stdout: result.stdout,
    }).toEqual({ remote: base, ghCalled: false, status: 1, stdout: '' });
    expect(result.stderr).toContain('page_publish_push_failed');
    const commit = git(root, ['rev-parse', 'refs/heads/raced']);
    expect(git(root, ['rev-parse', `${commit}^`])).toBe(base);
    expect(result.stderr).toContain(commit);
    expect(git(bare, ['rev-parse', 'main'])).toBe(base);
  });

  test('rh page CLI saves and renders the ArtifactCard as text', async () => {
    const root = repo('page-cli');
    const input = join(root, 'page.html');
    writeFileSync(input, '<h1>CLI Page</h1>');
    let out = '';
    let err = '';
    const command = buildPageCommand({
      cwd: root,
      stdout: line => { out += `${line}\n`; },
      stderr: line => { err += `${line}\n`; },
    });
    await command.parseAsync(['save', 'cli-demo', '--file', input, '--title', 'CLI Page'], { from: 'user' });
    expect(err).toBe('');
    expect(out).toContain('ArtifactCard');
    expect(out).toContain('Title: CLI Page');
    expect(buildProgram().commands.some(child => child.name() === 'page')).toBe(true);
  });
});

describe('operator page read projection', () => {
  test('saves only the final Artifact per stream and serves both local versions from the registered primary checkout', async () => {
    const root = tmpWorkspace('page-read-server');
    roots.push(root);
    const fixture = registeredReposFixture(root);
    const repoPath = join(root, 'repo');
    mkdirSync(repoPath);
    expect(run('git', ['init', '-b', 'main'], repoPath).status).toBe(0);
    const sources = [
      { url: SOURCE_URL, title: 'Private A', version: '007-rev', seq: 77, updated: false },
      { url: SOURCE_URL, title: 'Private B', version: 108, seq: '078', updated: true, audience: 'fixture-only' },
    ];
    const file = join(repoPath, 'page.html');
    for (const [index, source] of sources.entries()) {
      const body = `<h1>${index === 0 ? 'one' : 'two'}</h1>`;
      writeFileSync(file, body);
      const first = artifactFrames('page.html', { ...sources[0], visibility: 'discard', extra: 'discard' });
      const last = artifactFrames(file, source, 'tool-2');
      const input = streamJson(
        { type: 'system', subtype: 'init', cwd: '/ignored' },
        ...fileToolFrames('Write', file), first.assistant, first.user,
        ...(index === 0 ? [] : [...fileToolFrames('Edit', file), last.assistant, last.user]),
        { type: 'result', subtype: 'success', is_error: false },
      );
      const saved = artifactSave(repoPath, fixture.env, input, 'demo', '--file', './page.html');
      expect(saved.status, saved.stderr).toBe(0);
      const { page, card }: SavedPageV1 = JSON.parse(saved.stdout);
      expect(page.version).toBe(index + 1);
      expect(page.title).toBe('demo');
      expect(page.claude_artifact).toEqual(source);
      expect(card.claude_artifact).toEqual(source);
      const raw = readFileSync(join(repoPath, page.path.replace(/\.html$/u, '.json')), 'utf8');
      expect(JSON.parse(raw)).toEqual(page);
      for (const value of [repoPath, 'discard', 'private-tool-output']) expect(raw).not.toContain(value);
      const html = readFileSync(join(repoPath, page.path), 'utf8');
      expect(html).toContain(body);
      expect(html).not.toContain(source.title);
      const shown = run(process.execPath, [CLI, 'page', 'show', 'demo', '--version', String(index + 1), '--json'], repoPath, fixture.env);
      expect(shown.status, shown.stderr).toBe(0);
      expect(JSON.parse(shown.stdout)).toEqual({ page, card });
    }
    const listed = run(process.execPath, [CLI, 'page', 'list', '--json'], repoPath, fixture.env);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({ pages: listPages(repoPath) });
    expect(JSON.parse(listed.stdout).pages[0].latest.claude_artifact).toEqual(sources[1]);
    const id = repoHarnessRepoIdFor(repoPath);
    writeRegistry(fixture, [repoPath]);
    const server = await startOperatorServer({ port: 0, env: fixture.env });
    try {
      const listResponse = await fetch(`${server.url}/api/v1/repositories/${id}/pages`);
      expect(listResponse.status).toBe(200);
      const list = decodeOperatorPages(await listResponse.json());
      expect(list.repository_id).toBe(id);
      expect(list.pages.map(page => page.name)).toEqual(['demo']);
      expect(list.pages[0]?.versions.map(page => page.version)).toEqual([1, 2]);
      expect(list.pages[0]?.card.version).toBe(2);
      expect(list.pages[0]?.versions.map(page => page.claude_artifact)).toEqual(sources);
      const entry = list.pages[0]!;
      expect(entry.card.claude_artifact).toEqual(sources[1]);
      const stale = { ...entry.card, claude_artifact: sources[0] };
      expect(() => decodeOperatorPages({ ...list, pages: [{ ...entry, card: stale }] })).toThrow();

      const versionResponse = await fetch(`${server.url}/api/v1/repositories/${id}/pages/demo/versions/1`);
      expect(versionResponse.status).toBe(200);
      const version = decodeOperatorPageVersion(await versionResponse.json());
      expect(version.page.version).toBe(1);
      expect(version.html).toBe(readPageVersion(repoPath, 'demo', 1).html);
      expect(version.html).toContain('<h1>one</h1>');
      expect(version.page.claude_artifact).toEqual(sources[0]);
      expect(version.card.claude_artifact).toEqual(sources[0]);
      for (const bad of [{ path: file }, { url: 'https://example.test' }, { updated: [] }]) {
        const claude_artifact = { ...sources[0], ...bad };
        expect(() => decodeOperatorPageVersion({
          ...version, page: { ...version.page, claude_artifact }, card: { ...version.card, claude_artifact },
        })).toThrow();
      }

      expect((await fetch(`${server.url}/api/v1/repositories/${id}/pages?x=1`)).status).toBe(400);
      expect((await fetch(`${server.url}/api/v1/repositories/unregistered/pages`)).status).toBe(404);
      expect((await fetch(`${server.url}/api/v1/repositories/${id}/pages/demo/versions/9`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
