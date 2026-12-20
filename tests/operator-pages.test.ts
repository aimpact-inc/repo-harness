import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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
} from '../src/core/operator/pages';
import { createAskQuestion, questionCard } from '../src/core/board/attention-inbox/ask-question';
import {
  listPages,
  publishPage,
  readPageVersion,
  savePage,
} from '../src/effects/operator/pages';
import { buildPageCommand } from '../src/cli/commands/page';
import { buildProgram } from '../src/cli/index';
import { decodeOperatorPageVersion, decodeOperatorPages } from '../src/core/operator/pages-read';
import { startOperatorServer } from '../src/effects/operator/server';
import { repoHarnessRepoIdFor } from '../src/effects/repo-registry';
import { registeredReposFixture, writeRegistry } from './helpers/registered-repos';
import { commitAll, initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';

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

function setOriginHead(root: string, commit: string): void {
  git(root, ['update-ref', 'refs/remotes/origin/main', commit]);
  git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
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
    const native = savePage(root, {
      name: 'native-artifact',
      title: 'Native Artifacts',
      html: '<h1>From Claude Artifacts</h1>',
      now: () => '2026-12-19T00:00:00.000Z',
    });
    const host = savePage(root, {
      name: 'host-page',
      html: '<p>From a host without Artifacts</p>',
      now: () => '2026-12-19T00:00:00.000Z',
    });
    expect(native.page.path).toBe(`${PAGE_STORE_DIR}/native-artifact/v0001.html`);
    expect(host.page.path).toBe(`${PAGE_STORE_DIR}/host-page/v0001.html`);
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
  test('publish prepares a branch commit in docs/artifacts and registers path ownership without touching HEAD', () => {
    const root = repo('page-publish');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    setOriginHead(root, base);
    const saved = savePage(root, { name: 'demo', title: 'Demo Page', html: '<h1>Demo</h1>' });
    const published = publishPage(root, { name: 'demo' });
    expect(published.branch).toBe('artifacts/demo-v1');
    expect(published.base_commit).toBe(base);
    expect(published.path).toBe('docs/artifacts/demo.html');
    expect(published.ownership).toEqual({
      node_path: MODEL_NODE,
      owner_id: MODEL_ID,
    });
    expect(git(root, ['rev-parse', 'HEAD'])).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${published.branch}`])).toBe('1');
    expect(existsSync(join(root, 'docs', 'artifacts', 'demo.html'))).toBe(false);
    const html = run('git', ['show', `${published.branch}:docs/artifacts/demo.html`], root).stdout;
    expect(html).toBe(readFileSync(join(root, saved.page.path), 'utf8'));
    const model = run('git', ['show', `${published.branch}:${MODEL_NODE}`], root).stdout;
    expect(model).toContain('    - docs/artifacts/**\n');
    expect(model.endsWith('\n')).toBe(true);
    expect(git(root, ['diff', '--numstat', `${base}..${published.branch}`, '--', MODEL_NODE])).toBe(`1\t0\t${MODEL_NODE}`);
    expect(git(root, ['branch', '--show-current'])).toBe('main');
  });

  test('publish from a feature branch puts exactly one commit above the remote default branch and uses its model', () => {
    const root = repo('page-publish-feature');
    writeModelNode(root);
    commitAll(root, 'base');
    const base = git(root, ['rev-parse', 'HEAD']);
    setOriginHead(root, base);
    expect(run('git', ['checkout', '-b', 'feature'], root).status).toBe(0);
    writeFileSync(join(root, 'feature.txt'), 'feature only\n');
    writeFileSync(join(root, MODEL_NODE), readFileSync(join(root, MODEL_NODE), 'utf8') + 'feature_only: true\n');
    commitAll(root, 'feature');
    savePage(root, { name: 'demo', html: '<p>feature branch</p>' });
    const published = publishPage(root, { name: 'demo' });
    expect(published.base_commit).toBe(base);
    expect(git(root, ['rev-parse', `${published.branch}^`])).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${published.branch}`])).toBe('1');
    expect(run('git', ['show', `${published.branch}:feature.txt`], root).status).not.toBe(0);
    const model = run('git', ['show', `${published.branch}:${MODEL_NODE}`], root).stdout;
    expect(model).not.toContain('feature_only');
    expect(model).toContain('    - docs/artifacts/**\n');
    expect(git(root, ['diff', '--numstat', `${base}..${published.branch}`, '--', MODEL_NODE])).toBe(`1\t0\t${MODEL_NODE}`);
    savePage(root, { name: 'explicit', html: '<p>explicit base</p>' });
    const explicit = publishPage(root, { name: 'explicit', base: 'main' });
    expect(explicit.base_commit).toBe(base);
    expect(git(root, ['rev-list', '--count', `${base}..${explicit.branch}`])).toBe('1');
  });

  test('publish returns an existing owner and refuses a missing base, an existing branch and a foreign file', () => {
    const noBase = repo('page-publish-nobase');
    writeFileSync(join(noBase, 'README.md'), 'base\n');
    commitAll(noBase, 'base');
    savePage(noBase, { name: 'demo', html: '<p>rh</p>' });
    let missingBaseCode: string | null = null;
    try { publishPage(noBase, { name: 'demo' }); } catch (error) { missingBaseCode = error instanceof PageError ? error.code : null; }
    expect(missingBaseCode).toBe('page_publish_base_missing');
    const noBaseHead = git(noBase, ['rev-parse', 'HEAD']);
    const publishedWithBase = publishPage(noBase, { name: 'demo', base: noBaseHead });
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
    setOriginHead(root, base);
    savePage(root, { name: 'foreign', html: '<p>rh</p>' });
    let code: string | null = null;
    try { publishPage(root, { name: 'foreign' }); } catch (error) { code = error instanceof PageError ? error.code : null; }
    expect(code).toBe('page_publish_foreign');
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    const existingOwner = publishPage(root, { name: 'demo' });
    expect(existingOwner.ownership).toEqual({
      node_path: '.archcontext/model/nodes/capability.other.yaml',
      owner_id: 'capability.other',
    });
    expect(git(root, ['diff', '--name-only', `${base}..${existingOwner.branch}`])).toBe('docs/artifacts/demo.html');
    let branchCode: string | null = null;
    try { publishPage(root, { name: 'demo', version: 1, branch: 'artifacts/demo-v1' }); } catch (error) { branchCode = error instanceof PageError ? error.code : null; }
    expect(branchCode).toBe('page_publish_branch_exists');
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
  test('serves stored pages and versions from the registered primary checkout', async () => {
    const root = tmpWorkspace('page-read-server');
    roots.push(root);
    const fixture = registeredReposFixture(root);
    const repoPath = join(root, 'repo');
    mkdirSync(repoPath);
    expect(run('git', ['init', '-b', 'main'], repoPath).status).toBe(0);
    savePage(repoPath, { name: 'demo', title: 'Demo Page', html: '<h1>one</h1>' });
    savePage(repoPath, { name: 'demo', title: 'Demo Page', html: '<h1>two</h1>' });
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

      const versionResponse = await fetch(`${server.url}/api/v1/repositories/${id}/pages/demo/versions/1`);
      expect(versionResponse.status).toBe(200);
      const version = decodeOperatorPageVersion(await versionResponse.json());
      expect(version.page.version).toBe(1);
      expect(version.html).toBe(readPageVersion(repoPath, 'demo', 1).html);

      expect((await fetch(`${server.url}/api/v1/repositories/${id}/pages?x=1`)).status).toBe(400);
      expect((await fetch(`${server.url}/api/v1/repositories/unregistered/pages`)).status).toBe(404);
      expect((await fetch(`${server.url}/api/v1/repositories/${id}/pages/demo/versions/9`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
