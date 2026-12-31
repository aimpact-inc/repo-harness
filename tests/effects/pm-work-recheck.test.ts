import { expect, test } from 'bun:test';
import { comparePmWorkFact } from '../../src/effects/operator/pm-work-recheck';
import { pmCheckEvidence } from '../../src/core/board/pm-work-observation';
import type { PmWorkInput } from '../../src/core/board/mailbox';
import type { BoardPullRequestReadV1 } from '../../src/core/board/source';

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
