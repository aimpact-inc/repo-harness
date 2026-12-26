import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'node:crypto';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { seedReviewAdmissionFixture } from '../helpers/review-admission-fixture';
import * as processes from '../../src/effects/process-runner';
import { executeAdmittedVerification } from '../../src/effects/evidence/verification-execution';
import { initGitRepo, commitAll, withTempRepo } from '../helpers/repo-fixture';

const ROOT = join(import.meta.dir, '..', '..');

describe('verifier evidence lifecycle cutover', () => {
  test('admitted checks receive a one-hour default deadline and report timing evidence', () => {
    withTempRepo('verification-deadline-', cwd => withTempRepo('verification-home-', home => {
      initGitRepo(cwd);
      writeFileSync(join(cwd, '.gitignore'), '.ai/harness/evidence/\n.ai/harness/runs/\n');
      writeFileSync(join(cwd, 'source.txt'), 'fixture\n');
      commitAll(cwd, 'fixture');
      const { source } = seedReviewAdmissionFixture(cwd, home);
      const started = Date.now();
      const clock = spyOn(Date, 'now').mockReturnValue(started);
      const runner = spyOn(processes, 'runProcess');
      try {
        const report = executeAdmittedVerification({ repoRoot: cwd, authority: source });
        expect(report.status).toBe('passed');
        const check = runner.mock.calls.find(([, args]) => args.at(-1) === 'true');
        expect(check?.[2]?.deadlineMs).toBe(started + 3_600_000);
        expect(report.results[0]).toMatchObject({ duration_ms: 0, timed_out: false, signal: null });
      } finally {
        runner.mockRestore();
        clock.mockRestore();
      }
    }));
  }, 30_000);

  test('verifier rejects evidence producers before execution', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'repo-harness-verifier-producer-'));
    const home = mkdtempSync(join(tmpdir(), 'repo-harness-producer-authority-'));
    try {
      initGitRepo(cwd);
      writeFileSync(join(cwd, 'source.txt'), 'fixture\n');
      commitAll(cwd, 'fixture');
      const approval = seedReviewAdmissionFixture(cwd, home);
      const report = join(cwd, 'report.json');
      // Negative protected-store fixture: valid byte identities cannot authorize
      // an evidence producer. The real admission reader must reject plan syntax.
      const record = JSON.parse(readFileSync(join(approval.directory, `${approval.grant.slice(7)}.json`), 'utf8'));
      record.admission.verification_plan.checks[0].command = 'bun run benchmark:harness --require-authoritative';
      const digest = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
      const { admission_sha256: _previous, ...basis } = record.admission;
      record.admission.admission_sha256 = digest(canonicalize(basis));
      const bytes = canonicalize(record) + '\n';
      const grant = digest(bytes);
      writeFileSync(join(approval.directory, `${grant.slice(7)}.json`), bytes, { mode: 0o600 });
      writeFileSync(join(approval.directory, 'active.json'), JSON.stringify({ protocol: 1, revision: 2, grant_sha256: grant }), { mode: 0o600 });
      const source = { ...approval.source, expectedGrantSha256: grant };
      const args = ['execute', '--repo', cwd,
        '--repository-id', source.repository_id, '--issue-id', source.issue_id,
        '--campaign-id', source.campaign_id, '--grant-sha256', source.expectedGrantSha256,
        '--policy-sha256', source.expectedPolicySha256, '--actor', source.expectedActor,
        '--report-file', report];
      const result = spawnSync(process.execPath, ['-e', `
        const { main } = await import(${JSON.stringify(join(ROOT, 'scripts/verification-plan.ts'))});
        const source = ${JSON.stringify(source)};
        source.runner = args => ({ stdout: JSON.stringify(args.includes('repos/acme/widgets/issues/903')
          ? ${JSON.stringify(approval.issue)} : { id: 'R_provider', full_name: 'acme/widgets', html_url: 'https://github.com/acme/widgets' }) });
        process.exit(await main(${JSON.stringify(args)}, () => source));
      `], { cwd, encoding: 'utf-8' });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('evidence producer');
      expect(existsSync(report)).toBe(false);
      expect(existsSync(join(cwd, '.ai/harness/runs'))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
