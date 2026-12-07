import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { runAdrContractCheck, runTestBudgetCheck } from '../src/cli/commands/rules';
import { readReviewScopeLineLimit } from '../src/core/board/hazards';
import { ADR_CONTRACT_RESULT_SCHEMA, renderAdrContractSummary } from '../src/core/ci/adr-contract';
import { RULES } from '../src/core/ci/rules';
import { isScopeProductPath, renderTestBudgetSummary, sumScopeProductAdditions, TEST_BUDGET_IMPLEMENTATION_VERSION } from '../src/core/ci/test-budget';
import { decodeWorkflowPolicy } from '../src/core/workflow/policy-schema';
import { tmpWorkspace } from './helpers/repo-fixture';

const ROOT = join(import.meta.dir, '..');
const workspaces: string[] = [];
afterAll(() => {
  for (const path of workspaces) rmSync(path, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(repo: string, files: Record<string, string | Buffer | null>): void {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      rmSync(join(repo, path));
      continue;
    }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
}

function commit(repo: string, files: Record<string, string | Buffer | null>): string {
  write(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'change');
  return git(repo, 'rev-parse', 'HEAD');
}

function lines(count: number, word = 'line'): string {
  return Array.from({ length: count }, (_, index) => `${word} ${index}\n`).join('');
}

const PARAMETERS = { ratio_cap: 2, file_cap: 1, test_paths: ['tests'], product_paths: ['src'] };
const ENABLED = JSON.stringify({ rules: { TestBudget: { enabled: true, ...PARAMETERS } } });

/** A repository whose base commit holds `policy` (null: no policy file). */
function repository(policy: string | null): { repo: string; base: string } {
  const repo = tmpWorkspace('test-budget');
  workspaces.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  const base = commit(repo, {
    'src/app.ts': lines(10),
    'tests/old.test.ts': lines(5),
    'tests/moved.test.ts': lines(5),
    'src/helper.ts': lines(20, 'helper'),
    'src/tab\tapp.ts': lines(10, 'tabapp'),
    'docs/tab\tdoc.md': lines(3, 'doc'),
    ...(policy === null ? {} : { '.ai/harness/policy.json': policy }),
  });
  git(repo, 'checkout', '-q', '-b', 'pr');
  return { repo, base };
}

function check(cwd: string, base: string, head: string) {
  return runTestBudgetCheck({ cwd, base, head }).result;
}

describe('TestBudget evaluation', () => {
  test('a PR over the budget passes and reports it; the measure starts at the merge-base', () => {
    const { repo, base } = repository(ENABLED);
    const head = commit(repo, { 'src/app.ts': lines(13), 'tests/new.test.ts': lines(30) });
    // A base commit after the fork point does not enter the diff.
    git(repo, 'checkout', '-q', 'main');
    const movedBase = commit(repo, { 'src/other.ts': lines(100) });
    const result = check(repo, movedBase, head);
    expect(result.state).toBe('pass');
    expect(result.bound.diff_start).toBe(base);
    expect(result.bound.head_sha).toBe(head);
    // The 0.34.0 merge readiness compares this field with the PR body; a body without an exception section gives null.
    expect(result.bound.exception_digest).toBeNull();
    expect(result.measured).toEqual({ added_test_lines: 30, added_product_lines: 3, added_test_files: 1, ratio: 10, ratio_cap: 2, file_cap: 1 });
    expect(result.over_budget).toBe(true);
    expect(renderTestBudgetSummary(result)).toStartWith('### TestBudget: over budget (report only)');
    // From a subdirectory the check still reads the policy at the repository root.
    expect(check(join(repo, 'src'), movedBase, head).over_budget).toBe(true);
  });

  test('a PR within the budget passes', () => {
    const { repo, base } = repository(ENABLED);
    const head = commit(repo, { 'src/app.ts': lines(20), 'tests/old.test.ts': lines(15) });
    const result = check(repo, base, head);
    expect(result.state).toBe('pass');
    expect(result.over_budget).toBe(false);
    expect(result.measured?.ratio).toBe(1);
  });

  test('file states: binary, renames, delete-then-recreate, deletes and paths with tabs', () => {
    const { repo, base } = repository(ENABLED);
    commit(repo, { 'tests/old.test.ts': null });
    const head = commit(repo, {
      // Deleted and created again between the endpoints: a modified file, not a new one.
      'tests/old.test.ts': lines(6),
      // A binary test fixture counts as a file and adds no line.
      'tests/fixtures/image.bin': Buffer.from([0, 1, 2, 0, 255, 0]),
      // A rename inside the test paths adds no test file.
      'tests/moved.test.ts': null,
      'tests/renamed.test.ts': lines(5),
      // A rename from a product path into the test paths adds a test file.
      'src/helper.ts': null,
      'tests/helper.test.ts': lines(20, 'helper'),
      'src/app.ts': null,
      'src/main.ts': lines(10),
      // A tab inside a path name stays part of the path.
      'tests/tab\tname.test.ts': lines(2, 'tabtest'),
      'src/tab\tapp.ts': lines(12, 'tabapp'),
      'docs/tab\tdoc.md': null,
    });
    const result = check(repo, base, head);
    expect(result.measured).toEqual({ added_test_lines: 3, added_product_lines: 2, added_test_files: 3, ratio: 1.5, ratio_cap: 2, file_cap: 1 });
    expect(result.over_budget).toBe(true);
  });

  test('test lines without a product line are over the budget', () => {
    const { repo, base } = repository(ENABLED);
    const head = commit(repo, { 'tests/old.test.ts': lines(6), 'docs/guide.md': lines(50) });
    const result = check(repo, base, head);
    expect(result.measured?.added_product_lines).toBe(0);
    expect(result.measured?.ratio).toBeNull();
    expect(result.over_budget).toBe(true);
  });

  test('the parameters come from the base commit, not from the PR', () => {
    const { repo, base } = repository(JSON.stringify({ rules: { TestBudget: { ...PARAMETERS, enabled: true, ratio_cap: 20, file_cap: 0 } } }));
    const head = commit(repo, {
      '.ai/harness/policy.json': JSON.stringify({ rules: { TestBudget: { enabled: false } } }),
      'src/app.ts': lines(11),
      'tests/new.test.ts': lines(5),
    });
    const result = check(repo, base, head);
    expect(result.over_budget).toBe(true);
    expect(result.measured).toMatchObject({ ratio_cap: 20, file_cap: 0, added_test_files: 1 });
  });

  test('no configuration and an explicit off are skipped with different policy digests', () => {
    const absent = repository(null);
    const off = repository(JSON.stringify({ rules: { TestBudget: { enabled: false } } }));
    const absentResult = check(absent.repo, absent.base, commit(absent.repo, { 'tests/new.test.ts': lines(50) }));
    const offResult = check(off.repo, off.base, commit(off.repo, { 'tests/new.test.ts': lines(50) }));
    expect(absentResult.state).toBe('skipped');
    expect(offResult.state).toBe('skipped');
    expect(absentResult.measured).toBeNull();
    expect(absentResult.bound.policy_digest).not.toBe(offResult.bound.policy_digest);
    expect(renderTestBudgetSummary(absentResult)).toStartWith('### TestBudget: skipped (no configuration');
    expect(renderTestBudgetSummary(offResult)).toStartWith('### TestBudget: skipped (rule off');
  });

  test('an invalid configuration is an error, not skipped', () => {
    const { ratio_cap: _omitted, ...withoutRatioCap } = PARAMETERS;
    for (const config of [{ ...PARAMETERS, enabled: true, test_paths: ['tests/**'] }, { ...withoutRatioCap, enabled: true }]) {
      const { repo, base } = repository(JSON.stringify({ rules: { TestBudget: config } }));
      const result = check(repo, base, commit(repo, { 'src/app.ts': lines(11) }));
      expect(result.state).toBe('error');
      expect(result.error?.code).toBe('policy_invalid');
      expect(result.measured).toBeNull();
      expect(result.bound.policy_digest).toBeNull();
      expect(renderTestBudgetSummary(result)).toStartWith('### TestBudget: not checked (invalid configuration)');
    }
  });

  test('a head without a merge-base with the base is an error', () => {
    const { repo, base } = repository(ENABLED);
    git(repo, 'checkout', '-q', '--orphan', 'unrelated');
    const head = commit(repo, { 'src/app.ts': lines(3) });
    const result = check(repo, base, head);
    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('merge_base_unavailable');
    expect(result.bound.diff_start).toBeNull();
  });
});

test('the CLI prints the document as a one-line notice, appends the summary and exits 0 over the budget', () => {
  const { repo, base } = repository(ENABLED);
  const head = commit(repo, { 'src/app.ts': lines(13), 'tests/new.test.ts': lines(30) });
  const summaryFile = join(repo, '..', `${repo.split('/').pop()}-summary.md`);
  workspaces.push(summaryFile);
  writeFileSync(summaryFile, '');
  const run = spawnSync('bun', [join(ROOT, 'src/cli/index.ts'), 'rules', 'check', 'TestBudget', '--base', base, '--head', head,
    '--github-annotation', '--github-summary', summaryFile], { cwd: repo, encoding: 'utf8' });
  expect(run.status).toBe(0);
  const [document, notice] = run.stdout.trimEnd().split('\n');
  expect(JSON.parse(document!)).toMatchObject({ state: 'pass', over_budget: true });
  expect(notice!.startsWith('::notice title=repo-harness/test-budget-result/v1::')).toBe(true);
  const message = notice!.slice(notice!.indexOf('::', 2) + 2);
  expect(message.replace(/%0A/g, '\n').replace(/%0D/g, '\r').replace(/%25/g, '%')).toBe(document!);
  const summary = readFileSync(summaryFile, 'utf8');
  expect(summary).toStartWith('### TestBudget: over budget (report only)');
  expect(summary).toContain('| Measured | 30 | 3 | 1 |');
});

describe('board review scope product-path classification and scope_line_limit policy (#3864)', () => {
  test('classifies src/ and scripts/ as product paths while excluding generated outputs, docs, changelog, and tests', () => {
    expect(TEST_BUDGET_IMPLEMENTATION_VERSION).toBe(1);
    expect(isScopeProductPath('src/core/board/review.ts')).toBe(true);
    expect(isScopeProductPath('scripts/check-state-boundaries.ts')).toBe(true);
    for (const excluded of [
      'tests/board-review.test.ts',
      'docs/reference-configs/agentic-development-flow.md',
      'docs/changelog.d/3864.md',
      'docs/architecture/modules/organization/board.md',
      'README.md',
      'dist/index.js',
      '.archcontext/model/nodes/capability.organization.board.yaml',
      'src/core/board/table.generated.ts',
    ]) {
      expect(isScopeProductPath(excluded)).toBe(false);
    }
    expect(isScopeProductPath('src/generated/index.ts', ['src/generated/**'])).toBe(false);
    expect(isScopeProductPath('src/generated/index.ts')).toBe(true);

    expect(sumScopeProductAdditions(
      [
        'src/core/board/review.ts',
        'scripts/helper.ts',
        'tests/board-review.test.ts',
        'docs/changelog.d/3864.md',
        'docs/guide.md',
        'src/generated/index.ts',
      ],
      {
        'src/core/board/review.ts': 120,
        'scripts/helper.ts': 30,
        'tests/board-review.test.ts': 500,
        'docs/changelog.d/3864.md': 10,
        'docs/guide.md': 200,
        'src/generated/index.ts': 4000,
      },
      ['src/generated/**'],
    )).toBe(150);

    // Missing or invalid per-file additions fail closed (null).
    expect(sumScopeProductAdditions(['src/core/board/review.ts'], {})).toBeNull();
    expect(sumScopeProductAdditions(['src/core/board/review.ts'], { 'src/core/board/review.ts': -1 })).toBeNull();
  });

  test('readReviewScopeLineLimit defaults to 1500 and rejects non-positive or non-integer values', () => {
    expect(readReviewScopeLineLimit(decodeWorkflowPolicy(null))).toEqual({ status: 'present', limit: 1500 });
    expect(readReviewScopeLineLimit(decodeWorkflowPolicy('{}'))).toEqual({ status: 'present', limit: 1500 });
    expect(readReviewScopeLineLimit(decodeWorkflowPolicy('{"review":{"scope_line_limit":900}}'))).toEqual({ status: 'present', limit: 900 });
    for (const invalid of [
      '{"review":{"scope_line_limit":0}}',
      '{"review":{"scope_line_limit":-50}}',
      '{"review":{"scope_line_limit":12.5}}',
      '{"review":{"scope_line_limit":"1500"}}',
      '[]',
    ]) {
      expect(readReviewScopeLineLimit(decodeWorkflowPolicy(invalid)).status).toBe('invalid');
    }
  });
});

describe('AdrContract evaluation and CLI gate', () => {
  const VALID_MANIFEST = [
    'schemaVersion: "archcontext.manifest/v1"',
    'content:',
    '  decisions: "docs/adr"',
    '  generated: ".archcontext/generated"',
    '',
  ].join('\n');

  const VALID_NODE = [
    'schemaVersion: archcontext.node/v2',
    'id: capability.demo',
    'kind: capability',
    'name: Demo',
    '',
  ].join('\n');

  const VALID_ADR = [
    '---',
    'schemaVersion: archcontext.adr/v1',
    'title: Keep only in-force ADR contracts',
    'decidedAt: 2026-12-07',
    'appliesTo:',
    '  - capability.demo',
    '---',
    '',
    '# ADR-0001: Keep only in-force ADR contracts',
    '',
    '## Decision',
    '',
    'Only active contracts live under `docs/adr/`.',
    '',
    '```markdown',
    '- Status: ok inside fenced example',
    '## Amendment inside fenced example',
    '```',
    '',
  ].join('\n');

  function adrRepo(initialFiles: Record<string, string>): { repo: string; base: string } {
    const repo = tmpWorkspace('adr-contract');
    workspaces.push(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'test');
    const base = commit(repo, { 'src/app.ts': 'export const ok = true;\n', ...initialFiles });
    git(repo, 'checkout', '-q', '-b', 'pr');
    return { repo, base };
  }

  function runCli(repo: string, args: string[]) {
    return spawnSync('bun', [join(ROOT, 'src/cli/index.ts'), 'rules', 'check', ...args], { cwd: repo, encoding: 'utf8' });
  }

  test('clean in-force ADR passes in both --head and working-tree modes (and skips when no ADRs exist)', () => {
    const empty = adrRepo({});
    expect(runAdrContractCheck({ cwd: empty.repo, base: empty.base }).result.state).toBe('skipped');
    expect(runCli(empty.repo, ['AdrContract', '--base', empty.base]).status).toBe(0);

    const { repo, base } = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
    });
    // Working-tree untracked new ADR passes before commit.
    write(repo, { 'docs/adr/ADR-0001-demo.md': VALID_ADR });
    const wtRun = runCli(repo, ['AdrContract', '--base', base]);
    expect(wtRun.status).toBe(0);
    expect(JSON.parse(wtRun.stdout.trim())).toMatchObject({
      schema: ADR_CONTRACT_RESULT_SCHEMA,
      state: 'pass',
      checked_files: 1,
      findings: [],
      carried: [],
      error: null,
    });
    expect(wtRun.stderr).toContain('[adr] AdrContract: pass.');

    // Committed ADR with explicit --head, --github-annotation and --github-summary passes.
    const head = commit(repo, { 'docs/adr/ADR-0001-demo.md': VALID_ADR });
    const summaryFile = join(repo, '..', `${repo.split('/').pop()}-adr-summary.md`);
    workspaces.push(summaryFile);
    writeFileSync(summaryFile, '');
    const headRun = runCli(repo, [
      'AdrContract', '--base', base, '--head', head,
      '--github-annotation', '--github-summary', summaryFile,
    ]);
    expect(headRun.status).toBe(0);
    const [doc, notice] = headRun.stdout.trimEnd().split('\n');
    const parsed = JSON.parse(doc!);
    expect(parsed).toMatchObject({ state: 'pass', checked_files: 1, findings: [], carried: [] });
    expect(notice!.startsWith(`::notice title=${ADR_CONTRACT_RESULT_SCHEMA}::`)).toBe(true);
    expect(readFileSync(summaryFile, 'utf8')).toBe(renderAdrContractSummary(parsed));
  });

  test('changed violating ADRs and unbound manifest fail closed with exit 1 while ignoring fenced examples', () => {
    const { repo, base } = adrRepo({
      '.archcontext/manifest.yaml': 'schemaVersion: "archcontext.manifest/v1"\ncontent:\n  generated: ".archcontext/generated"\n',
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
      'docs/adr/ADR-0001-old.md': VALID_ADR,
    });
    const badAdr = [
      '---',
      'schemaVersion: archcontext.adr/v1',
      'title: Violating ADR',
      'status: proposed',
      'date: 2026-12-07',
      'appliesTo: [capability.demo, capability.unknown]',
      'supersedes: [ADR-0001]',
      '---',
      '',
      '# ADR-0002: Violating ADR',
      '',
      '- Status: Accepted',
      '状态：实施中',
      '',
      '```markdown',
      '- Status: ok',
      '状态：示例',
      '## Amendment inside fence',
      '```',
      '',
      '## Amendment (2026-12-07)',
      '',
      'Stacked amendment text.',
      '',
    ].join('\n');
    const head = commit(repo, { 'docs/adr/ADR-0002-bad.md': badAdr });
    const run = runCli(repo, ['AdrContract', '--base', base, '--head', head]);
    expect(run.status).toBe(1);
    const result = JSON.parse(run.stdout.trim());
    expect(result.state).toBe('violation');
    expect(result.carried).toEqual([]);
    const byField = (field: string) => result.findings.filter((f: { field: string }) => f.field === field);
    expect(byField('status')).toHaveLength(1);
    expect(byField('date')).toHaveLength(1);
    expect(byField('appliesTo')).toHaveLength(1);
    expect(byField('appliesTo')[0].problem).toContain('capability.unknown');
    expect(byField('supersedes')).toHaveLength(1);
    expect(byField('supersedes')[0].problem).toContain('ADR-0001-old.md');
    // Only the two top-level prose status lines match; the two inside ```markdown are skipped.
    expect(byField('Status')).toHaveLength(2);
    expect(byField('Amendment')).toHaveLength(1);
    expect(byField('content.decisions')).toHaveLength(1);
    expect(byField('content.decisions')[0].path).toBe('.archcontext/manifest.yaml');
    expect(run.stderr).toContain('[adr] AdrContract: violation.');
    expect(run.stderr).toContain(RULES.AdrContract.repair!);
  });

  test('untouched base ADR defects are carried on unrelated PRs, and fail with --all or when modified', () => {
    const legacyAdr = [
      '---',
      'schemaVersion: archcontext.adr/v1',
      'title: Legacy ADR',
      'status: accepted',
      'decidedAt: 2026-11-01',
      'appliesTo:',
      '  - capability.demo',
      '---',
      '',
      '# ADR-0001: Legacy ADR',
      '',
    ].join('\n');
    const { repo, base } = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
      'docs/adr/ADR-0001-legacy.md': legacyAdr,
    });
    const unrelatedHead = commit(repo, { 'src/app.ts': 'export const ok = 2;\n' });

    const carriedRun = runCli(repo, ['AdrContract', '--base', base, '--head', unrelatedHead]);
    expect(carriedRun.status).toBe(0);
    const carriedResult = JSON.parse(carriedRun.stdout.trim());
    expect(carriedResult.state).toBe('pass');
    expect(carriedResult.findings).toEqual([]);
    expect(carriedResult.carried).toHaveLength(1);
    expect(carriedResult.carried[0]).toMatchObject({ path: 'docs/adr/ADR-0001-legacy.md', field: 'status' });

    const allRun = runCli(repo, ['AdrContract', '--base', base, '--head', unrelatedHead, '--all']);
    expect(allRun.status).toBe(1);
    const allResult = JSON.parse(allRun.stdout.trim());
    expect(allResult.state).toBe('violation');
    expect(allResult.findings).toHaveLength(1);
    expect(allResult.carried).toEqual([]);

    // Touching the legacy ADR without removing status turns the carried defect into a blocking violation.
    const touchedHead = commit(repo, { 'docs/adr/ADR-0001-legacy.md': `${legacyAdr}\nExtra note.\n` });
    const touchedRun = runCli(repo, ['AdrContract', '--base', base, '--head', touchedHead]);
    expect(touchedRun.status).toBe(1);
    expect(JSON.parse(touchedRun.stdout.trim())).toMatchObject({
      state: 'violation',
      carried: [],
    });
  });

  test('invalid base ref, missing merge-base and TestBudget without --head exit 2', () => {
    const { repo, base } = adrRepo({ 'docs/adr/ADR-0001-demo.md': VALID_ADR });

    const badBase = runCli(repo, ['AdrContract', '--base', 'no-such-ref']);
    expect(badBase.status).toBe(2);
    expect(JSON.parse(badBase.stdout.trim())).toMatchObject({
      state: 'error',
      error: { code: 'base_unavailable' },
    });

    git(repo, 'checkout', '-q', '--orphan', 'unrelated-adr');
    const orphanHead = commit(repo, { 'src/app.ts': 'export const orphan = true;\n', 'docs/adr/ADR-0001-demo.md': VALID_ADR });
    expect(orphanHead).not.toBe(base);
    const noMergeBase = runCli(repo, ['AdrContract', '--base', base, '--head', orphanHead]);
    expect(noMergeBase.status).toBe(2);
    expect(JSON.parse(noMergeBase.stdout.trim())).toMatchObject({
      state: 'error',
      bound: { head_sha: orphanHead, diff_start: null },
      error: { code: 'merge_base_unavailable' },
    });

    const missingHead = runCli(repo, ['TestBudget', '--base', base]);
    expect(missingHead.status).toBe(2);
    expect(missingHead.stderr).toContain("required option '--head <rev>' not specified");
  });

  test('rejects invalid YAML frontmatter, newly broken references on unchanged ADRs, and deleted manifest', () => {
    // 1. Invalid YAML scalar (unquoted ": ") must fail closed via Bun.YAML.parse.
    const brokenYaml = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
    });
    const brokenAdr = [
      '---',
      'schemaVersion: archcontext.adr/v1',
      'title: Example: broken YAML',
      'decidedAt: 2026-12-07',
      'appliesTo:',
      '  - capability.demo',
      '---',
      '',
      '# ADR-0001: Broken',
      '',
    ].join('\n');
    const brokenHead = commit(brokenYaml.repo, { 'docs/adr/ADR-0001-broken.md': brokenAdr });
    const brokenResult = runAdrContractCheck({ cwd: brokenYaml.repo, base: brokenYaml.base, head: brokenHead }).result;
    expect(brokenResult.state).toBe('violation');
    expect(brokenResult.carried).toEqual([]);
    expect(brokenResult.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'docs/adr/ADR-0001-broken.md', field: 'frontmatter' }),
      ]),
    );

    // 2. Deleting a model node referenced by an unchanged ADR blocks instead of carrying.
    const nodeDelete = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
      'docs/adr/ADR-0001-demo.md': VALID_ADR,
    });
    const nodeDeleteHead = commit(nodeDelete.repo, { '.archcontext/model/nodes/capability.demo.yaml': null });
    const nodeDeleteResult = runAdrContractCheck({ cwd: nodeDelete.repo, base: nodeDelete.base, head: nodeDeleteHead }).result;
    expect(nodeDeleteResult.state).toBe('violation');
    expect(nodeDeleteResult.carried).toEqual([]);
    expect(nodeDeleteResult.findings).toEqual([
      expect.objectContaining({ path: 'docs/adr/ADR-0001-demo.md', field: 'appliesTo' }),
    ]);

    // 3. Restoring a superseded ADR referenced by an unchanged ADR blocks instead of carrying.
    const successorAdr = [
      '---',
      'schemaVersion: archcontext.adr/v1',
      'title: Superseding contract',
      'decidedAt: 2026-12-07',
      'appliesTo:',
      '  - capability.demo',
      'supersedes:',
      '  - ADR-0001',
      '---',
      '',
      '# ADR-0002: Superseding contract',
      '',
    ].join('\n');
    const restoreSuperseded = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
      'docs/adr/ADR-0002-new.md': successorAdr,
    });
    const restoreHead = commit(restoreSuperseded.repo, { 'docs/adr/ADR-0001-old.md': VALID_ADR });
    const restoreResult = runAdrContractCheck({
      cwd: restoreSuperseded.repo,
      base: restoreSuperseded.base,
      head: restoreHead,
    }).result;
    expect(restoreResult.state).toBe('violation');
    expect(restoreResult.carried).toEqual([]);
    expect(restoreResult.findings).toEqual([
      expect.objectContaining({ path: 'docs/adr/ADR-0002-new.md', field: 'supersedes' }),
    ]);

    // 4. Deleting .archcontext/manifest.yaml while docs/adr/ records remain blocks.
    const manifestDelete = adrRepo({
      '.archcontext/manifest.yaml': VALID_MANIFEST,
      '.archcontext/model/nodes/capability.demo.yaml': VALID_NODE,
      'docs/adr/ADR-0001-demo.md': VALID_ADR,
    });
    const manifestDeleteHead = commit(manifestDelete.repo, { '.archcontext/manifest.yaml': null });
    const manifestDeleteResult = runAdrContractCheck({
      cwd: manifestDelete.repo,
      base: manifestDelete.base,
      head: manifestDeleteHead,
    }).result;
    expect(manifestDeleteResult.state).toBe('violation');
    expect(manifestDeleteResult.carried).toEqual([]);
    expect(manifestDeleteResult.findings).toEqual([
      expect.objectContaining({ path: '.archcontext/manifest.yaml', field: 'content.decisions' }),
    ]);
  });
});
