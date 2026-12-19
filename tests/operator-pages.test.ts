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
  CardError,
  decodeCard,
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
import { commitAll, initGitRepo, run, tmpWorkspace } from './helpers/repo-fixture';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSyncTree(root);
});

function rmSyncTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function repo(prefix: string): string {
  const root = tmpWorkspace(prefix);
  roots.push(root);
  initGitRepo(root);
  return root;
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
    details: [{ label: 'scope', value: 'tests/operator-pages.test.ts' }],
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
    path: `.repo-harness/artifacts/demo/v0001.html`,
  };
  return [questionCard(question), permission, plan, diff, artifact];
}

describe('card data format', () => {
  test('the question card is the DecisionPrompt member of the one card format', () => {
    const cards = sampleCards();
    expect(cards.map(card => card.component)).toEqual([...CARD_COMPONENTS]);
    for (const card of cards) {
      const decoded = decodeCard(JSON.parse(JSON.stringify(card)));
      expect(decoded.component).toBe(card.component);
      expect(renderCardText(decoded)).toContain(card.component);
    }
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
    expect(renderCardText(decodeCard(card))).toContain('Question ID: q-member');
  });

  test('cards carry data only and unknown markup fields are refused', () => {
    const card = sampleCards()[1] as unknown as Record<string, unknown>;
    expect(() => decodeCard({ ...card, html: '<b>markup</b>' })).toThrow(CardError);
    expect(() => decodeCard({ ...card, component: 'Unknown', kind: 'repo-harness.unknown' })).toThrow(CardError);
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
    expect(renderCardText(decodeCard(native.card))).toContain('Native Artifacts');
    const stored = readPageVersion(root, 'native-artifact');
    expect(stored.page.sha256).toBe(native.page.sha256);
    expect(stored.html).toBe(html);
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

  test('page names stay inside the folder and never overwrite a foreign file', () => {
    const root = repo('page-store-safety');
    for (const name of ['../escape', 'nested/name', '.hidden', 'a..b']) {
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
    mkdirSync(join(root, '.archcontext', 'model', 'nodes'), { recursive: true });
    const nodePath = '.archcontext/model/nodes/capability.runtime-harness.operator.yaml';
    writeFileSync(join(root, nodePath), [
      'schemaVersion: archcontext.node/v2',
      'id: capability.runtime-harness.operator',
      'kind: capability',
      'name: Operator Board',
      'source:',
      '  include:',
      '    - src/effects/operator/**',
      '  entrypoints: []',
      '',
    ].join('\n'));
    commitAll(root, 'base');
    const base = run('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    const saved = savePage(root, { name: 'demo', title: 'Demo Page', html: '<h1>Demo</h1>' });
    const published = publishPage(root, { name: 'demo' });
    expect(published.branch).toBe('artifacts/demo-v1');
    expect(published.path).toBe('docs/artifacts/demo.html');
    expect(published.ownership).toEqual({
      node_path: nodePath,
      owner_id: 'capability.runtime-harness.operator',
    });
    expect(run('git', ['rev-parse', 'HEAD'], root).stdout.trim()).toBe(base);
    expect(existsSync(join(root, 'docs', 'artifacts', 'demo.html'))).toBe(false);
    const html = run('git', ['show', `${published.branch}:docs/artifacts/demo.html`], root).stdout;
    expect(html).toBe(readFileSync(join(root, saved.page.path), 'utf8'));
    const model = run('git', ['show', `${published.branch}:${nodePath}`], root).stdout;
    expect(model).toContain('    - docs/artifacts/**');
    expect(run('git', ['branch', '--show-current'], root).stdout.trim()).toBe('main');
  });

  test('publish refuses an existing branch and a foreign docs/artifacts file', () => {
    const root = repo('page-publish-refusals');
    mkdirSync(join(root, 'docs', 'artifacts'), { recursive: true });
    writeFileSync(join(root, 'docs', 'artifacts', 'foreign.html'), 'user page');
    commitAll(root, 'base');
    savePage(root, { name: 'foreign', html: '<p>rh</p>' });
    let code: string | null = null;
    try { publishPage(root, { name: 'foreign' }); } catch (error) { code = error instanceof PageError ? error.code : null; }
    expect(code).toBe('page_publish_foreign');
    savePage(root, { name: 'demo', html: '<p>rh</p>' });
    publishPage(root, { name: 'demo' });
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
