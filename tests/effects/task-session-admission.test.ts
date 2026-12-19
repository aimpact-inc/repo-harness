import { expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { observeTaskSessionAdmission } from '../../src/effects/terminal/task-session-admission';
import { seedReviewAdmissionFixture } from '../helpers/review-admission-fixture';
import { tmpWorkspace, initGitRepo, commitAll, run } from '../helpers/repo-fixture';

const claim = { reference: 'https://github.com/acme/widgets/issues/903#issuecomment-1', revision: `sha256:${'c'.repeat(64)}` };
const spec = { task: 'review-fixture', role: 'deep-reasoner', harness_kind: 'codex' };
function fixture() {
  const directory = tmpWorkspace('task-session-admission');
  const root = join(directory, 'owner'), execution = join(directory, 'reviewer'), home = join(directory, 'authority');
  mkdirSync(root); mkdirSync(home, { mode: 0o700 });
  initGitRepo(root);
  writeFileSync(join(root, '.gitignore'), '.ai/\n');
  writeFileSync(join(root, 'source.txt'), 'source\n');
  commitAll(root, 'fixture');
  expect(run('git', ['worktree', 'add', '-b', 'reviewer', execution], root).status).toBe(0);
  const approved = seedReviewAdmissionFixture(root, home);
  return { directory, root, execution, home, approved, authority: { source: approved.source, claim } };
}

test('task admission binds upstream claim and actual linked runtime identity while HEAD stays provenance', () => {
  const f = fixture();
  try {
    const first = observeTaskSessionAdmission(f.execution, spec, 'herdr-core', f.authority);
    expect(first.identity).toMatchObject({ repository_id: f.approved.admission.repository_id,
      issue_id: f.approved.admission.issue_id, campaign_id: f.approved.admission.campaign_id,
      execution_actor: f.approved.admission.actor_id, claim, source_root: f.root, execution_root: f.execution,
      branch: 'refs/heads/reviewer', runtime: 'herdr-core', role: spec.role });
    expect(run('git', ['commit', '--allow-empty', '-m', 'provenance only'], f.execution).status).toBe(0);
    const moved = observeTaskSessionAdmission(f.execution, spec, 'herdr-core', f.authority);
    expect(moved.identity).toEqual(first.identity);
    expect(moved.head_revision).not.toBe(first.head_revision);
    const next = seedReviewAdmissionFixture(f.root, f.home, { allowedPaths: ['src/'] });
    const refreshed = observeTaskSessionAdmission(f.execution, spec, 'herdr-core', { source: next.source, claim });
    expect(refreshed.identity).toEqual(first.identity);
    expect(refreshed.approval.admission_sha256).not.toBe(first.approval.admission_sha256);
    expect(refreshed.approval.scope_sha256).not.toBe(first.approval.scope_sha256);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});
