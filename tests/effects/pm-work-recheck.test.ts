import { expect, test } from 'bun:test';
import { comparePmWorkFact, recheckPmWorkFact } from '../../src/effects/operator/pm-work-recheck';
import { pmCheckEvidence } from '../../src/core/board/pm-work-observation';
import type { PmWorkInput } from '../../src/core/board/mailbox';
import type { BoardPullRequestReadV1 } from '../../src/core/board/source';
import { readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { boardRestPullFixture } from '../helpers/board-rest-fixture';
import { installProfileStatePath } from '../../src/effects/host-config/install-state';
import { readPullRequestsWithRunner } from '../../src/effects/board/board-snapshot/collect-pull-requests';
import { requiredCheck } from '../../src/core/board/acceptance-gate/review-rules';

const at = '2027-01-01T00:00:00.000Z';
const head = 'a'.repeat(40);
const github = 'owner/repo';
const failed: PmWorkInput = { source: 'work', parent: 4, issue: 5, pr: 6, head_sha: head, fact: 'checks_failed',
  evidence: pmCheckEvidence({ status: 'failure', completed_at: at, contexts: [{ name: 'Verify', status: 'failure' }] }) };
const read: BoardPullRequestReadV1 = {
  number: 6, url: 'https://github.com/owner/repo/pull/6', state: 'open', is_draft: false, body: '',
  base_ref: 'main', base_sha: 'b'.repeat(40), head_ref: 'work', head_sha: head, head_committed_at: at, merged_at: null, files: [],
  comments: { truncated: false, comments: [] },
  readiness_inputs: { changed_files: 0, mergeable: 'MERGEABLE', cross_repository: false, updated_at: at, review_comment_count: 0,
    rollup: [{ type: 'CheckRun', name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE', started_at: at, completed_at: at, details_url: null, workflow: null }] },
};
const protection = { status: 'observed' as const, contexts: ['Verify'] };

test('current source uses the same required check rule and distinguishes same-head reruns', () => {
  expect(comparePmWorkFact(failed, github, read, protection)).toBe('same');
  const alter = (conclusion: string, completed_at: string) => ({ ...read, readiness_inputs: { ...read.readiness_inputs,
    rollup: read.readiness_inputs.rollup.map(row => ({ ...row, conclusion, completed_at })) } });
  expect(comparePmWorkFact(failed, github, alter('SUCCESS', at), protection)).toBe('changed');
  expect(comparePmWorkFact(failed, github, alter('FAILURE', '2027-01-01T00:01:00.000Z'), protection)).toBe('changed');
  expect(comparePmWorkFact(failed, github, read, { status: 'unavailable', reason: 'no verified required check set' })).toBe('unavailable');
  expect(comparePmWorkFact(failed, github, { ...read, head_sha: 'c'.repeat(40) }, protection)).toBe('obsolete');
  expect(comparePmWorkFact(failed, github, { ...read, url: 'https://github.com/foreign/repo/pull/6' }, protection)).toBe('unavailable');
});

test('no complete review evidence cannot be reported as resolved', () => {
  const review: PmWorkInput = { source: 'work', parent: 4, issue: 5, pr: 6, head_sha: head, fact: 'review_failed',
    evidence: { url: 'https://github.com/owner/repo/pull/6#issuecomment-1', recorded_at: at } };
  const record = { url: review.evidence.url, created_at: at, author_association: 'OWNER',
    body: `repo-harness acceptance record\nSeat: reviewer\nTier: medium\n| 1 | reviewer | ${head} | FAIL |` };
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: false, comments: [record] } }, null)).toBe('same');
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: false, comments: [{ ...record, url: record.url.replace('-1','-2') }] } }, null)).toBe('changed');
  expect(comparePmWorkFact(review, github, read, null)).toBe('changed');
  expect(comparePmWorkFact(review, github, { ...read, comments: { truncated: true, comments: [] } }, null)).toBe('unavailable');
  expect(comparePmWorkFact({ ...review, evidence: { ...review.evidence, url: 'https://github.com/foreign/repo/pull/6#issuecomment-1' } }, github, read, null)).toBe('unavailable');
});

test('actual shared REST collector and final identity fence recheck the exact event without writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rh-work-recheck-'));
  try {
    const repo = 'Ancienttwo/repo-harness';
    const env = { HOME: root, USERPROFILE: root, REPO_HARNESS_HOME: join(root, 'rh') };
    const state = installProfileStatePath(env);
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, JSON.stringify({ protocol: 5, core: { version: '1.0.0' }, plugins: [], selection: [], profile: 'cloud', transaction_id: 'fixture', applied_at: at, previous: null }));
    const pulls = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/board/pull-requests-1474.graphql.json'), 'utf8')).data.repository;
    let finalMoved = false, finalReads = 0;
    const source = async (args: readonly string[]) => {
      expect(args).not.toContain('--method');
      if (args[3]?.includes('/protection')) return { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: ['CI / Check'] } }) };
      if (args.includes('--jq')) {
        finalReads++;
        const raw = JSON.parse(boardRestPullFixture(args, pulls)!.stdout);
        return { status: 0, stdout: JSON.stringify({ number: raw.number, state: raw.state, draft: raw.draft,
          head: finalMoved ? 'b'.repeat(40) : raw.head.sha, base: raw.base.sha, base_ref: raw.base.ref, url: raw.html_url }) };
      }
      return boardRestPullFixture(args, pulls) ?? { status: 1, stdout: '' };
    };
    const [before] = await readPullRequestsWithRunner(source, 'Ancienttwo', 'repo-harness', [1491], { env });
    expect(before?.number).toBe(1491);
    const available = before!.readiness_inputs.rollup.find(check => check.status === 'COMPLETED' && check.completed_at !== null)!;
    expect(available).toBeDefined();
    const check = requiredCheck(before!, { status: 'observed', contexts: [available.name] });
    if (check.status !== 'success' && check.status !== 'failure') throw new Error('fixture requires settled check');
    const event: PmWorkInput = { source: 'work', parent: 1474, issue: 1475, pr: 1491, head_sha: before!.head_sha,
      fact: check.status === 'success' ? 'checks_green' : 'checks_failed', evidence: pmCheckEvidence(check) };
    const exact = async (args: readonly string[]) => args[3]?.includes('/protection')
      ? { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: [available.name] } }) } : source(args);
    expect(await recheckPmWorkFact(event, repo, exact, env)).toBe('same');
    finalMoved = true;
    expect(await recheckPmWorkFact(event, repo, exact, env)).toBe('obsolete');
    expect(finalReads).toBe(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
