import { describe, expect, test } from 'bun:test';
import {
  acceptance,
  carriedPassContext,
  confinedCarriedPasses,
  reviewForRule,
} from '../../src/core/board/acceptance-gate/review-rules';
import type { BoardCommentV1, BoardPullRequestReadV1 } from '../../src/core/board/source';
import type { BoardRequiredCheckV1 } from '../../src/core/board/board-contract';
import { appendClosingTrailers, checkClosingReferences } from '../../src/core/publication/closing-references';
import { observeRollbackBoundary } from '../../src/effects/publication/merge-readiness-rollback';
import type { ProviderIdentityData, ProviderJsonValue, ProviderReader } from '../../src/effects/publication/merge-readiness-transport';

const REPO = 'example/repo-harness';
const BASE = 'b'.repeat(40);
const PARENT = 'c'.repeat(40);
const HEAD_PREV = '1'.repeat(40);
const HEAD_NEXT = '2'.repeat(40);

function makeReader(routes: Record<string, ProviderJsonValue>): ProviderReader {
  return {
    profile: 'local',
    fail(code, detail) {
      throw new Error(`${code}: ${detail}`);
    },
    object(value, label) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`provider_data_incomplete: ${label} must be an object`);
      }
      return value as Record<string, unknown>;
    },
    string(value, label) {
      if (typeof value !== 'string') throw new Error(`provider_data_incomplete: ${label} must be a string`);
      return value;
    },
    gh(args) {
      const path = args[1] ?? '';
      if (!(path in routes)) throw new Error(`unexpected gh api path: ${path}`);
      return routes[path]!;
    },
    ghOptional(args) {
      const path = args[1] ?? '';
      return path in routes ? routes[path]! : null;
    },
    driveRequests(protocol) {
      let step = protocol.next();
      while (!step.done) {
        const key = step.value.args?.[1] ?? '';
        step = protocol.next(routes[key]);
      }
      return step.value;
    },
  };
}

const IDENTITY: ProviderIdentityData = {
  repo_name_with_owner: REPO,
  base_ref: 'main',
  base_sha: BASE,
} as ProviderIdentityData;

const ACTIVATION: ProviderJsonValue = {
  type: 'file',
  path: '.github/workflows/ci-report.yml',
  sha: 'a'.repeat(40),
};

describe('observeRollbackBoundary non-squash parents', () => {
  test('returns not_active on 0-PR direct commit', () => {
    const reader = makeReader({
      [`repos/${REPO}/contents/.github/workflows/ci-report.yml?ref=${BASE}`]: ACTIVATION,
      [`repos/${REPO}/commits/${BASE}/pulls?per_page=100`]: [],
    });
    expect(observeRollbackBoundary(IDENTITY, reader)).toEqual({ status: 'not_active' });
  });

  test('returns not_active on 2-PR commit', () => {
    const pr = (n: number): ProviderJsonValue => ({
      number: n,
      merged_at: '2027-01-01T00:00:00Z',
      merge_commit_sha: BASE,
      base: { ref: 'main' },
    });
    const reader = makeReader({
      [`repos/${REPO}/contents/.github/workflows/ci-report.yml?ref=${BASE}`]: ACTIVATION,
      [`repos/${REPO}/commits/${BASE}/pulls?per_page=100`]: [pr(10), pr(11)],
    });
    expect(observeRollbackBoundary(IDENTITY, reader)).toEqual({ status: 'not_active' });
  });

  test('returns not_active on multi-commit rebase PR', () => {
    const pr: ProviderJsonValue = {
      number: 10,
      merged_at: '2027-01-01T00:00:00Z',
      merge_commit_sha: BASE,
      base: { ref: 'main' },
    };
    const reader = makeReader({
      [`repos/${REPO}/contents/.github/workflows/ci-report.yml?ref=${BASE}`]: ACTIVATION,
      [`repos/${REPO}/commits/${BASE}/pulls?per_page=100`]: [pr],
      [`repos/${REPO}/git/commits/${BASE}`]: { sha: BASE, parents: [{ sha: PARENT }] },
      [`repos/${REPO}/pulls/10`]: { number: 10, merged: true, merge_commit_sha: BASE, base: { ref: 'main' } },
      [`repos/${REPO}/commits/${PARENT}/pulls?per_page=100`]: [{ number: 10 }],
    });
    expect(observeRollbackBoundary(IDENTITY, reader)).toEqual({ status: 'not_active' });
  });
});

describe('closing references linked_only vs message_only vs unsupported', () => {
  test('accepts linked_only and formats Closes trailer', () => {
    const check = checkClosingReferences({
      repository: REPO,
      commit_headline: 'Ship (#42)',
      commit_body: 'Refs #12',
      linked: { has_next_page: false, references: [{ repository: REPO, number: 12 }] },
    });
    expect(check).toEqual({ ok: true, references: [`${REPO}#12`], linked_only: [`${REPO}#12`] });
    expect(appendClosingTrailers('Refs #12', check.ok ? check.linked_only ?? [] : [])).toBe(`Refs #12\n\nCloses ${REPO}#12`);
  });

  test('refuses message_only unlinked claim', () => {
    const check = checkClosingReferences({
      repository: REPO,
      commit_headline: 'Ship (#42)',
      commit_body: 'Closes #99',
      linked: { has_next_page: false, references: [] },
    });
    expect(check).toMatchObject({ ok: false, code: 'closing_references_mismatch', message_only: [`${REPO}#99`], linked_only: [] });
  });

  test('refuses unsupported PR URL target', () => {
    const pull = 'https://github.com/example/repo-harness/pull/9';
    const check = checkClosingReferences({
      repository: REPO,
      commit_headline: 'Ship (#42)',
      commit_body: `Fixes ${pull}`,
      linked: { has_next_page: false, references: [] },
    });
    expect(check).toMatchObject({ ok: false, code: 'closing_references_mismatch', unsupported: [pull] });
  });
});

function acceptanceComment(opts: {
  id: number;
  round: number;
  seat: 'gatekeeper' | 'reviewer';
  model: string;
  subject: string;
  verdict: 'PASS' | 'FAIL';
  createdAt: string;
}): BoardCommentV1 {
  return {
    url: `https://github.com/${REPO}/pull/1#issuecomment-${opts.id}`,
    created_at: opts.createdAt,
    author_association: 'OWNER',
    author_login: 'bot',
    body: [
      'repo-harness acceptance record',
      `Seat: ${opts.seat}`,
      'Tier: high',
      '',
      '| Round | Role | Subject | Verdict |',
      '|---|---|---|---|',
      `| ${opts.round} | ${opts.seat} (${opts.model}), read-only | \`${opts.subject}\` | ${opts.verdict}: 0 P0-P2 |`,
      '',
      'Model relation: different-family',
      '',
      'Findings:',
      '',
      '- none',
    ].join('\n'),
  };
}

function claimComment(id: number, subject: string, seat: 'gatekeeper' | 'reviewer', createdAt: string): BoardCommentV1 {
  return {
    url: `https://github.com/${REPO}/pull/1#issuecomment-${id}`,
    created_at: createdAt,
    author_association: 'OWNER',
    author_login: 'bot',
    body: [
      'repo-harness review start',
      `Seat: ${seat}`,
      `Subject: ${subject}`,
      'Round: 1',
    ].join('\n'),
  };
}

const GREEN_CHECK: BoardRequiredCheckV1 = {
  status: 'success',
  completed_at: '2027-01-01T01:00:00Z',
  contexts: [{ name: 'CI', status: 'success' }],
};

function makeRead(headSha: string, comments: BoardCommentV1[]): BoardPullRequestReadV1 {
  return {
    number: 1,
    state: 'open',
    url: `https://github.com/${REPO}/pull/1`,
    head_sha: headSha,
    comments: { comments, truncated: false },
    files: ['src/foo.ts'],
    file_details: [],
    check_runs: [],
    statuses: [],
    labels: [],
  } as unknown as BoardPullRequestReadV1;
}

describe('acceptance() round 4-5 cap and zero-FAIL clean-rebase PASS carry', () => {
  test.each([4, 5])('accepts Round %i dual PASS rows on head_sha', (round) => {
    const comments = [
      claimComment(1001, HEAD_NEXT, 'gatekeeper', '2027-01-01T00:00:00Z'),
      claimComment(1002, HEAD_NEXT, 'reviewer', '2027-01-01T00:00:01Z'),
      acceptanceComment({ id: 2001, round, seat: 'gatekeeper', model: 'claude-sonnet-4', subject: HEAD_NEXT, verdict: 'PASS', createdAt: '2027-01-01T00:01:00Z' }),
      acceptanceComment({ id: 2002, round, seat: 'reviewer', model: 'gpt-5', subject: HEAD_NEXT, verdict: 'PASS', createdAt: '2027-01-01T00:02:00Z' }),
    ];
    const read = makeRead(HEAD_NEXT, comments);
    const result = acceptance(reviewForRule(read, 'dual', []), GREEN_CHECK, ['high']);
    expect(result.status).toBe('accepted');
  });

  test('rejects Round 6 PASS rows on head_sha', () => {
    const comments = [
      claimComment(1001, HEAD_NEXT, 'gatekeeper', '2027-01-01T00:00:00Z'),
      claimComment(1002, HEAD_NEXT, 'reviewer', '2027-01-01T00:00:01Z'),
      acceptanceComment({ id: 2001, round: 6, seat: 'gatekeeper', model: 'claude-sonnet-4', subject: HEAD_NEXT, verdict: 'PASS', createdAt: '2027-01-01T00:01:00Z' }),
      acceptanceComment({ id: 2002, round: 6, seat: 'reviewer', model: 'gpt-5', subject: HEAD_NEXT, verdict: 'PASS', createdAt: '2027-01-01T00:02:00Z' }),
    ];
    const read = makeRead(HEAD_NEXT, comments);
    const result = acceptance(reviewForRule(read, 'dual', []), GREEN_CHECK, ['high']);
    expect(result.status).toBe('not_accepted');
  });

  test('carries zero-FAIL prior PASS on safe observed delta and refuses on unobserved or protected delta', () => {
    const comments = [
      claimComment(1001, HEAD_PREV, 'gatekeeper', '2027-01-01T00:00:00Z'),
      acceptanceComment({ id: 2001, round: 2, seat: 'gatekeeper', model: 'claude-sonnet-4', subject: HEAD_PREV, verdict: 'PASS', createdAt: '2027-01-01T00:01:00Z' }),
    ];
    const read = makeRead(HEAD_NEXT, comments);
    const ctx = carriedPassContext(read);
    expect(ctx.subject_sha).toBe(HEAD_PREV);
    expect(ctx.fail_rows).toEqual([]);
    expect(ctx.hops).toEqual([{ from: HEAD_PREV, to: HEAD_NEXT }]);
    expect(ctx.rows).toHaveLength(1);

    // Safe observed delta carries.
    expect(confinedCarriedPasses(ctx, ['src/safe.ts'])).toHaveLength(1);
    // Unobserved delta refuses carry.
    expect(confinedCarriedPasses(ctx, null)).toEqual([]);
    // Protected I3 path delta refuses carry.
    expect(confinedCarriedPasses(ctx, ['src/core/other/rule.ts'], { i3_paths: ['src/core/other/**'] })).toEqual([]);
    // Credentials PR refuses carry.
    expect(confinedCarriedPasses(ctx, ['src/safe.ts'], { touches_credentials: true })).toEqual([]);
  });
});
