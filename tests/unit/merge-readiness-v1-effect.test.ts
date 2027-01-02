import { describe, expect, test } from 'bun:test';
import { recordPluginSelection } from '../helpers/install-ownership';
import { restCheckPages } from '../helpers/publication-merge-fake-gh';
import { selectAttemptTestArtifacts, testArtifactAttempt, type RequiredCheckTestExecutionV1 } from '../../src/core/evidence/test-execution-evidence';
import { readTestExecutionEvidence } from '../../src/effects/publication/test-execution-evidence';
import { notStackMemberDetail, projectPullRequestMergeReadiness, type MergeReadinessBlockerCode } from '../../src/core/publication/merge-readiness';

import {
  MergeReadinessError,
  observeProviderReadinessFacts,
  observeProviderReadinessIdentity,
  collectPullRequestMergeReadiness,
  type PullRequestReadinessInput,
  type PublicationReadinessInput,
} from '../../src/effects/publication/merge-readiness';
import {
  observeCommitChecks,
  protectedChecks,
  readBaseRequiredStatusChecks,
} from '../../src/effects/publication/merge-readiness-checks';
import { createProviderReader } from '../../src/effects/publication/merge-readiness-transport';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const receipt = { provider_repo_id: 'R_readiness_effect', pr_number: 42,
  pr_url: 'https://github.com/example/repo-harness/pull/42', branch: 'codex/readiness-effect', target_ref: 'main' };

const providerIdentity = {
  provider_repo_id: receipt.provider_repo_id,
  repo_name_with_owner: 'example/repo-harness',
  pr_number: receipt.pr_number,
  pr_url: receipt.pr_url,
  state: 'OPEN',
  is_draft: false,
  head_sha: HEAD,
  head_ref: receipt.branch,
  base_sha: BASE,
  base_ref: receipt.target_ref,
  body: 'Provider PR description',
  review_decision: null,
  changed_files: 0,
  mergeable: 'MERGEABLE' as const,
};

const REQUIRED_CI = 'Required / CI';
const REQUIRED_CI_LINK = 'https://github.com/example/repo-harness/actions/runs/123/job/456';

interface FakeGhOptions {
  readonly wrongBase?: boolean;
  /** Policy file text at the base; null is an absent file (404). */
  readonly policy?: string | null;
  /** Changed paths the provider reports for the PR head, as one REST page. */
  readonly changedPaths?: readonly string[];
  /** Explicit REST pages; a full page of 100 entries asks for the next page. */
  readonly changedFilePages?: readonly (readonly { readonly filename: string; readonly previous_filename?: string }[])[];
  /** Buckets `pr checks --required` reports for the required CI check. */
  readonly requiredBucket?: 'pass' | 'pending' | 'fail' | 'skipping' | 'cancel';
  /** The unfiltered `pr checks` answer, used only for the waiver lookup. */
  readonly allChecks?: readonly { readonly name: string; readonly bucket: string }[];
}

function fakeGh(options: FakeGhOptions = {}): NonNullable<PublicationReadinessInput['gh_runner']> {
  const pr = {
    number: receipt.pr_number, html_url: receipt.pr_url, state: 'open', merged: false, draft: false,
    head: { sha: HEAD, ref: receipt.branch }, base: { sha: BASE, ref: receipt.target_ref, repo: restRepo },
    body: 'Provider PR description',
    changed_files: options.changedFilePages?.flat().length ?? options.changedPaths?.length ?? 0,
    mergeable: true,
  };
  const requiredBucket = options.requiredBucket ?? 'pending';
  const requiredChecks = [{ name: REQUIRED_CI, bucket: requiredBucket, link: REQUIRED_CI_LINK }];
  return (args) => {
    const command = `${args[0]} ${args[1]}`;
    if (args[1] === 'repos/example/repo-harness') return json(restRepo);
    if (args[1] === PR_PATH) return json(pr);
    if (command === 'api repos/example/repo-harness/branches/main/protection') return json({ required_status_checks: { contexts: [REQUIRED_CI] } });
    if (isCheckRead(args)) return checkReply([...requiredChecks, ...(options.allChecks ?? []).filter(check => check.name !== REQUIRED_CI)]);
    if (args[1]?.includes('/status?')) return json([{ sha: HEAD, total_count: 0, statuses: [] }]);
    if (args[1]?.includes('/rules/branches/')) return json([[]]);
    if (args[1]?.endsWith('/reviews?per_page=100')) return json([[]]);
    if (command === 'api graphql') return json(reviewGraph());
    if (args[0] === 'api' && args[1]?.startsWith('repos/example/repo-harness/pulls/42/files?')) {
      const page = Number(new URLSearchParams(args[1].slice(args[1].indexOf('?') + 1)).get('page'));
      const pages = options.changedFilePages
        ?? [(options.changedPaths ?? []).map((filename) => ({ filename }))];
      return { status: 0, stdout: JSON.stringify(pages[page - 1] ?? []) };
    }
    if (args[0] === 'api' && args[1] === `repos/example/repo-harness/contents/.ai/harness/policy.json?ref=${BASE}`) {
      if (options.policy === undefined || options.policy === null) return { status: 1, stdout: JSON.stringify({ status: '404', message: 'Not Found' }) };
      return { status: 0, stdout: JSON.stringify({ type: 'file', path: '.ai/harness/policy.json', encoding: 'base64', content: Buffer.from(options.policy).toString('base64') }) };
    }
    if (args[0] === 'api' && args[1]?.includes('/contents/.github/workflows/ci-report.yml')) return { status: 1, stdout: JSON.stringify({ status: '404', message: 'Not Found' }) };
    if (command === 'api repos/example/repo-harness/actions/runs/123') {
      return { status: 0, stdout: JSON.stringify({ path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD,
        status: 'completed', conclusion: 'success',
        pull_requests: [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: options.wrongBase ? '9'.repeat(40) : BASE } }] }) };
    }
    return { status: 2, stdout: '', stderr: `unexpected fake gh args: ${args.join(' ')}` };
  };
}



const PR_PATH = 'repos/example/repo-harness/pulls/42';
const restRepo = { id: 1001, node_id: receipt.provider_repo_id, full_name: 'example/repo-harness', default_branch: receipt.target_ref };
const reviewGraph = (baseSha = BASE) => ({
  data: {
    node: {
      id: receipt.provider_repo_id,
      pullRequest: {
        number: receipt.pr_number,
        headRefOid: HEAD,
        baseRefOid: baseSha,
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] as Record<string, unknown>[] },
      },
    },
  },
});
const json = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
const isPrRead = (args: readonly string[]) => args[1] === PR_PATH;
const isCheckRead = (args: readonly string[]) => args[1]?.includes('/check-runs?') === true;
const isStackRead = (args: readonly string[]) => args[1]?.includes('/pulls?head=') === true;
const checkReply = (checks: Parameters<typeof restCheckPages>[0]) => json(restCheckPages(checks, HEAD));

const input: PullRequestReadinessInput = { repo_root: '/tmp/merge-readiness-effect-fixture', repository: 'example/repo-harness',
  provider_repository_id: '1001', pr_number: 42, expected_head_sha: HEAD, expected_base_sha: BASE };


function passingGh(): NonNullable<PublicationReadinessInput['gh_runner']> {
  return fakeGh({ requiredBucket: 'pass' });
}

interface StackParent {
  readonly number: number;
  readonly head_ref: string;
  readonly head_sha: string;
  readonly base_ref: string;
  readonly base_sha: string;
  readonly state?: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly cross_repository?: boolean;
}

/** The member PR keeps its own identity; only its base ref and the chain list differ. */
function stackGh(options: {
  readonly member_base_ref: string;
  readonly member_base_sha?: string;
  readonly parents: readonly StackParent[];
  readonly default_branch?: string;
}): NonNullable<PublicationReadinessInput['gh_runner']> {
  const source = passingGh();
  const memberBaseSha = options.member_base_sha ?? BASE;
  const defaultBranch = options.default_branch ?? 'main';
  return (args) => {
    if (isStackRead(args)) {
      const head = new URLSearchParams(args[1]!.split('?')[1]).get('head')?.slice('example:'.length);
      return json(options.parents.filter(parent => parent.head_ref === head).map(parent => ({
        number: parent.number, state: parent.state === undefined || parent.state === 'OPEN' ? 'open' : 'closed',
        merged_at: parent.state === 'MERGED' ? '2026-10-25T00:00:00Z' : null,
        head: { sha: parent.head_sha, ref: parent.head_ref, repo: parent.cross_repository ? { id: 6 } : restRepo },
        base: { sha: parent.base_sha, ref: parent.base_ref, repo: restRepo },
      })));
    }
    const result = source(args);
    if (isPrRead(args)) {
      const pr = JSON.parse(result.stdout);
      return json({ ...pr, base: { ...pr.base, sha: memberBaseSha, ref: options.member_base_ref } });
    }
    if (args[0] === 'api' && args[1] === 'repos/example/repo-harness') {
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), default_branch: defaultBranch }) };
    }
    return result;
  };
}

describe('explicit PR readiness effects', () => {
  test('rejects the retired publication selector even alongside an explicit PR', () => {
    expect(() => collectPullRequestMergeReadiness({ ...input, publication_id: 'retired' } as PullRequestReadinessInput)).toThrow('publication_id');
  });

  test.each(['stable', 'one-torn', 'torn', 'body-only'] as const)('fences provider identity and retries once: %s', scenario => {
    const source = passingGh(); let reads = 0;
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
      const result = source(args);
      if (!isPrRead(args)) return result;
      reads++;
      const changed = scenario === 'torn' ? reads % 2 === 0 : scenario === 'one-torn' && reads === 2;
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout),
        ...(changed ? { head: { ...JSON.parse(result.stdout).head, sha: 'd'.repeat(40) } } : {}), body: scenario === 'body-only' ? `body ${reads}` : '' }) };
    } });
    expect(verdict.ready).toBe(scenario !== 'torn');
    expect(verdict.expected_head_sha).toBe(HEAD); expect(verdict.expected_base_sha).toBe(BASE);
    expect(reads).toBe(['torn','one-torn'].includes(scenario) ? 4 : 2);
    if (scenario === 'torn') expect(verdict.blockers).toContainEqual({ code: 'changed_during_read', attention_owner: 'external' });
    expect('publication_id' in verdict).toBe(false);
  });
  test('unavailable and incomplete responses cannot authorize readiness', () => {
    for (const response of [{ status: 1, stdout: '' }, { status: 0, stdout: '{}' }]) {
      const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: () => response });
      expect(verdict.ready).toBe(false);
      expect(verdict.blockers[0]?.code).toBe(response.status ? 'provider_unavailable' : 'provider_data_incomplete');
    }
  });
  test('pending exit 8, mismatched CI base, pending and invalid mergeability remain blocked and name the field', () => {
    expect(collectPullRequestMergeReadiness({ ...input, gh_runner: fakeGh() }).blockers.map(b => b.code)).toContain('checks_pending');
    const passing = passingGh();
    const wrongBase = collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
      const result = passing(args);
      if (args[0] !== 'api' || args[1] !== 'repos/example/repo-harness/actions/runs/123') return result;
      const run = JSON.parse(result.stdout);
      run.pull_requests[0].base.sha = '9'.repeat(40);
      return { ...result, stdout: JSON.stringify(run) };
    } });
    expect(wrongBase.ready).toBe(false);
    expect(wrongBase.blockers).toEqual([{ code: 'provider_data_incomplete', attention_owner: 'external',
      detail: 'required check run does not bind this PR/head/base' }]);
    const withMergeable = (mergeable: string | null) => collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
      const result = passing(args);
      if (!isPrRead(args)) return result;
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), mergeable }) };
    } });
    // GitHub answers UNKNOWN while it recomputes after a base move (#2383).
    expect(withMergeable(null).blockers).toEqual([{ code: 'mergeability_pending', attention_owner: 'external' }]);
    expect(withMergeable('BOGUS').blockers).toEqual([{ code: 'provider_data_incomplete', attention_owner: 'external',
      detail: 'provider PR mergeable is invalid' }]);
  });
});

describe('stacked pull request readiness reads', () => {
  const PARENT_HEAD = 'c'.repeat(40);
  const FINAL_BASE = 'd'.repeat(40);
  const ONE_LEVEL: StackParent = {
    number: 41, head_ref: 'feat/base', head_sha: PARENT_HEAD, base_ref: 'main', base_sha: FINAL_BASE,
  };

  test('a non-stack PR keeps the current ready verdict and reads no chain', () => {
    const calls: string[][] = [];
    const source = passingGh();
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => { calls.push([...args]); return source(args); } });
    expect(verdict.ready).toBe(true);
    expect(verdict.stack).toEqual(notStackMemberDetail());
    expect(calls.some(args => isStackRead(args))).toBe(false);
  });

  test('a one-level stack is blocked with the observed chain and no own-base facts', () => {
    const source = stackGh({ member_base_ref: ONE_LEVEL.head_ref, parents: [ONE_LEVEL] });
    const calls: string[][] = [];
    const verdict = collectPullRequestMergeReadiness({
      ...input, gh_runner: args => { calls.push([...args]); return source(args); },
    });
    const expectedStack = {
      member: true, depth: 1,
      chain: [
        { pr_number: 42, head_ref: receipt.branch, head_sha: HEAD, base_ref: ONE_LEVEL.head_ref, base_sha: BASE },
        { pr_number: 41, head_ref: ONE_LEVEL.head_ref, head_sha: PARENT_HEAD, base_ref: 'main', base_sha: FINAL_BASE },
      ],
      final_base_sha: FINAL_BASE, status: 'complete' as const,
    };
    expect(verdict.ready).toBe(false);
    expect(verdict.attention_owner).toBe('agent');
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member']);
    expect(verdict.stack).toEqual(expectedStack);
    expect(verdict.check_failures).toEqual([]);
    expect(verdict.required_check_coverage).toBeNull();
    // The member is blocked without any own-base check, review or coverage read.
    expect(calls.some(args => isCheckRead(args))).toBe(false);
    expect(calls.some(args => args[0] === 'api' && (args[1]?.includes('/contents/') || args[1]?.includes('/reviews?')))).toBe(false);
  });

  test('a multi-level chain is ordered from the PR to the default branch', () => {
    const parent: StackParent = {
      number: 41, head_ref: 'feat/b', head_sha: PARENT_HEAD, base_ref: 'feat/a', base_sha: 'e'.repeat(40),
    };
    const root: StackParent = {
      number: 40, head_ref: 'feat/a', head_sha: 'e'.repeat(40), base_ref: 'main', base_sha: FINAL_BASE,
    };
    const verdict = collectPullRequestMergeReadiness({
      ...input, gh_runner: stackGh({ member_base_ref: parent.head_ref, parents: [parent, root] }),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.stack.status).toBe('complete');
    expect(verdict.stack.depth).toBe(2);
    expect(verdict.stack.chain.map((entry) => entry.pr_number)).toEqual([42, 41, 40]);
    expect(verdict.stack.chain.map((entry) => entry.head_ref)).toEqual([receipt.branch, 'feat/b', 'feat/a']);
    expect(verdict.stack.final_base_sha).toBe(FINAL_BASE);
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member']);
  });

  test('a cycle fails closed with the proven edges', () => {
    const parent: StackParent = {
      number: 41, head_ref: 'feat/a', head_sha: PARENT_HEAD, base_ref: 'feat/b', base_sha: 'e'.repeat(40),
    };
    const root: StackParent = {
      number: 40, head_ref: 'feat/b', head_sha: 'e'.repeat(40), base_ref: 'feat/a', base_sha: 'f'.repeat(40),
    };
    const verdict = collectPullRequestMergeReadiness({
      ...input, gh_runner: stackGh({ member_base_ref: parent.head_ref, parents: [parent, root] }),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.stack.status).toBe('cycle');
    // #40 points back to feat/a before it can become a valid ancestor, so the
    // proven chain stops at the parent that introduced the repeating edge.
    expect(verdict.stack.depth).toBe(1);
    expect(verdict.stack.chain.map((entry) => entry.pr_number)).toEqual([42, 41]);
    expect(verdict.stack.final_base_sha).toBeNull();
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member', 'stack_cycle']);
  });

  test.each([
    ['missing', [], 'base_pr_missing', 'stack_base_pr_missing'],
    ['closed', [{ ...ONE_LEVEL, state: 'CLOSED' as const }], 'base_pr_not_open', 'stack_base_pr_not_open'],
    ['foreign', [{ ...ONE_LEVEL, cross_repository: true }], 'foreign_pr', 'stack_foreign_pr'],
  ] as const)('a %s base PR fails closed', (_label, parents, status, code) => {
    const verdict = collectPullRequestMergeReadiness({
      ...input, gh_runner: stackGh({ member_base_ref: ONE_LEVEL.head_ref, parents }),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.stack.status).toBe(status);
    expect(verdict.stack.chain.map((entry) => entry.pr_number)).toEqual([42]);
    expect(verdict.stack.depth).toBe(0);
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member', code]);
  });

  test('the depth cap stops a chain that never reaches the default branch', () => {
    const parents: StackParent[] = Array.from({ length: 21 }, (_, index) => ({
      number: 1000 + index,
      head_ref: `feat/${index}`,
      head_sha: (index + 10).toString(16).padStart(2, '0').repeat(20),
      base_ref: `feat/${index + 1}`,
      base_sha: (index + 11).toString(16).padStart(2, '0').repeat(20),
    }));
    const verdict = collectPullRequestMergeReadiness({
      ...input, gh_runner: stackGh({ member_base_ref: 'feat/0', parents }),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.stack.status).toBe('depth_exceeded');
    expect(verdict.stack.depth).toBe(20);
    expect(verdict.stack.chain).toHaveLength(21);
    expect(verdict.stack.final_base_sha).toBeNull();
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member', 'stack_depth_exceeded']);
  });

  test('a base that moves during the chain read is changed_during_read', () => {
    const source = stackGh({ member_base_ref: ONE_LEVEL.head_ref, parents: [ONE_LEVEL] });
    let reads = 0;
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: (args) => {
      if (!isStackRead(args)) return source(args);
      reads++;
      const observed = source(args);
      return { ...observed, stdout: JSON.stringify(JSON.parse(observed.stdout).map((entry: Record<string, unknown>) => ({
        ...entry, head: { ...(entry.head as object), sha: reads.toString(16).padStart(40, '0') },
      }))) };
    } });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['changed_during_read']);
    expect(verdict.stack.status).toBe('unobserved');
    expect(reads).toBeGreaterThanOrEqual(4);
  });

  test('caller-supplied chain data cannot turn a member into a ready verdict', () => {
    const forged = { member: false, depth: 0, chain: [], final_base_sha: null, status: 'not_member' };
    const verdict = collectPullRequestMergeReadiness({
      ...input, stack: forged, gh_runner: stackGh({ member_base_ref: ONE_LEVEL.head_ref, parents: [ONE_LEVEL] }),
    } as PullRequestReadinessInput);
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.map((blocker) => blocker.code)).toEqual(['stack_member']);
    expect(verdict.stack.chain.map((entry) => entry.pr_number)).toEqual([42, 41]);
  });
});

test.each([['missing', undefined], ['blank', ' '], ['unknown string', 'UNKNOWN'], ['array', []], ['object', {}]] as const)('the REST identity adapter rejects malformed mergeability %s', (_label, mergeable) => {
  const source = fakeGh();
  expect(() => observeProviderReadinessIdentity({ ...input, gh_runner: args => {
    if (!isPrRead(args)) return source(args);
    return json({ ...JSON.parse(source(args).stdout), mergeable });
  } })).toThrow('provider PR mergeable is invalid');
});

test.each([
  ['trunk', 'trunk', true], ['trunk', 'main', false], [undefined, 'main', false], ['', 'main', false],
] as const)('identity binds the PR base to the repository default branch %j (base %s)', (defaultBranch, baseRef, accepted) => {
  const source = fakeGh();
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
    const observed = source(args);
    if (isPrRead(args)) return { ...observed, stdout: JSON.stringify({ ...JSON.parse(observed.stdout), base: { ...JSON.parse(observed.stdout).base, ref: baseRef } }) };
    if (args[0] === 'api' && args[1] === 'repos/example/repo-harness') {
      const { default_branch: _ignored, ...repository } = JSON.parse(observed.stdout);
      return { ...observed, stdout: JSON.stringify(defaultBranch === undefined ? repository : { ...repository, default_branch: defaultBranch }) };
    }
    return observed;
  };
  if (accepted) {
    expect(observeProviderReadinessIdentity({ ...input, gh_runner }).base_ref).toBe(baseRef);
  } else {
    expect(() => observeProviderReadinessIdentity({ ...input, gh_runner })).toThrow(MergeReadinessError);
  }
});

test.each([
  [['Governance Verify'], true],
  [[], false],
  [['Governance Verify', 'missing'], false],
] as const)('standalone readiness reads protected contexts %j', (contexts, ready) => {
  const source = passingGh();
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
    if (args[1] === 'repos/example/repo-harness/branches/main/protection') {
      return { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts } }) };
    }
    if (isCheckRead(args)) {
      return checkReply([{ name: 'Governance Verify', bucket: 'pass' }]);
    }
    return source(args);
  };
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner });
  expect(verdict.ready).toBe(ready);
  expect(verdict.blockers.map(blocker => blocker.code)).toEqual(ready ? [] : ['provider_data_incomplete']);
});

test.each([
  ['pass', true, []],
  ['fail', false, ['checks_failed']],
  ['pending', false, ['checks_pending']],
] as const)('an unprotected base requires every check that ran on the head: %s', (bucket, ready, blockers) => {
  const source = passingGh();
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
    if (args[1] === 'repos/example/repo-harness/branches/main/protection') {
      return { status: 1, stdout: JSON.stringify({ message: 'Branch not protected', status: '404' }) };
    }
    if (args[1] === 'repos/example/repo-harness/branches/main') return json({ name: 'main', protected: false, commit: { sha: BASE } });
    if (isCheckRead(args)) {
      return checkReply([{ name: 'Governance Verify', bucket: 'pass' }, { name: 'Lint', bucket }, { name: 'Nightly', bucket: 'skipping' }]);
    }
    return source(args);
  };
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner });
  expect(verdict.ready).toBe(ready);
  expect(verdict.blockers.map(blocker => blocker.code)).toEqual([...blockers]);
});

test('ordinary PR consumer uses trusted CI head/base once and needs no local artifact or marker', () => {
  const source = fakeGh(); let ciCalls = 0;
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
    const observed = source(args);
    if (isPrRead(args)) return { ...observed, stdout: JSON.stringify({ ...JSON.parse(observed.stdout), body: 'Ordinary PR goal/change/verification/risk/rollback' }) };
    if (isCheckRead(args)) { ciCalls++; return checkReply([{ name: REQUIRED_CI, bucket: 'pass', link: REQUIRED_CI_LINK }]); }
    if (args[0] === 'api' && args[1]?.includes('/actions/runs/')) return { ...observed, stdout: JSON.stringify({ ...JSON.parse(observed.stdout), status: 'completed', conclusion: 'success' }) };
    return observed;
  };
  const verdict = collectPullRequestMergeReadiness({ repository: 'example/repo-harness', provider_repository_id: '1001', repo_root: '/tmp/absent-local-artifacts', pr_number: 42,
    expected_head_sha: HEAD, expected_base_sha: BASE, gh_runner });
  expect(verdict.ready).toBe(true); expect(ciCalls).toBe(1);
  expect('publication_id' in verdict).toBe(false);
  const moved = collectPullRequestMergeReadiness({ repository: 'example/repo-harness', provider_repository_id: '1001', repo_root: '/tmp/absent-local-artifacts', pr_number: 42,
    expected_head_sha: HEAD, expected_base_sha: '9'.repeat(40), gh_runner });
  expect(moved.blockers.map(blocker => blocker.code)).toContain('base_moved_since_verification');
});

test.each(['changes', 'threads', 'bot-thread-unanswered', 'bot-thread-answered', 'bot-thread-resolved', 'deleted-author-threads',
  'thread-comments-malformed', 'dismissed', 'approved', 'outdated-unresolved', 'review-truncated', 'threads-truncated', 'malformed',
  'graphql-error', 'wrong-head', 'wrong-pr', 'wrong-repo', 'unavailable'])('the ordinary consumer enforces provider review state: %s', scenario => {
  const source = passingGh();
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
    const path = args[1];
    if (path?.includes('/reviews?')) {
      if (scenario === 'unavailable') return { status: 1, stdout: '', stderr: 'provider unavailable' };
      if (scenario === 'review-truncated') return json([]);
      const reviewStates: Record<string, string> = { changes: 'CHANGES_REQUESTED', dismissed: 'DISMISSED', approved: 'APPROVED', malformed: 'UNKNOWN' };
      const state = reviewStates[scenario];
      return json([state === undefined ? [] : [{ id: 1, state, user: { id: 2 } }, { id: 2, state: 'COMMENTED', user: { id: 2 } }]]);
    }
    if (args[0] === 'api' && path === 'graphql') {
      const graph = reviewGraph();
      const pr = graph.data.node.pullRequest;
      const bot = { author: { __typename: 'Bot' } };
      if (scenario === 'threads' || scenario === 'outdated-unresolved') pr.reviewThreads.nodes = [{ isResolved: false, comments: { nodes: [{ author: { __typename: 'User' } }] } }];
      if (scenario === 'bot-thread-unanswered') pr.reviewThreads.nodes = [{ isResolved: false, comments: { pageInfo: { hasNextPage: false }, nodes: [bot, bot] } }];
      if (scenario === 'bot-thread-answered') pr.reviewThreads.nodes = [{ isResolved: false, comments: { pageInfo: { hasNextPage: false }, nodes: [bot, { author: { __typename: 'User' } }] } }];
      if (scenario === 'bot-thread-resolved') pr.reviewThreads.nodes = [{ isResolved: true, comments: { pageInfo: { hasNextPage: false }, nodes: [bot] } }];
      if (scenario === 'deleted-author-threads') pr.reviewThreads.nodes = [{ isResolved: false, comments: { nodes: [{ author: null }] } }];
      if (scenario === 'thread-comments-malformed') pr.reviewThreads.nodes = [{ isResolved: false, comments: {} }];
      if (scenario === 'outdated-unresolved') Object.assign(pr.reviewThreads.nodes[0]!, { isOutdated: true });
      if (scenario === 'threads-truncated') pr.reviewThreads.pageInfo.hasNextPage = true;
      if (scenario === 'wrong-head') pr.headRefOid = '9'.repeat(40);
      if (scenario === 'wrong-pr') pr.number = 43;
      if (scenario === 'wrong-repo') graph.data.node.id = 'R_other';
      if (scenario === 'graphql-error') Object.assign(graph, { errors: [{ message: 'partial response' }] });
      return json(graph);
    }
    return source(args);
  };
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner });
  const expected: MergeReadinessBlockerCode[] = scenario === 'changes' ? ['changes_requested']
    : ['threads', 'deleted-author-threads', 'outdated-unresolved'].includes(scenario) ? ['unresolved_threads']
    : scenario === 'bot-thread-unanswered' ? ['unanswered_bot_threads']
    : ['bot-thread-answered', 'bot-thread-resolved', 'dismissed', 'approved'].includes(scenario) ? []
    : [scenario === 'unavailable' ? 'provider_unavailable' : 'provider_data_incomplete'];
  expect(verdict.blockers.map(blocker => blocker.code)).toEqual(expected);
});

test('merge-readiness review threads split by recorded install profile with no cross-path fallback', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'readiness-profile-split-'));
  try {
    const localHome = join(tempRoot, 'local-home');
    const cloudHome = join(tempRoot, 'cloud-home');
    const localEnv = { ...process.env, HOME: localHome };
    const cloudEnv = { ...process.env, HOME: cloudHome };
    recordPluginSelection(localEnv, ['architecture'], ['architecture'], 'local');
    recordPluginSelection(cloudEnv, ['architecture', 'product'], ['architecture', 'product'], 'cloud');
    const source = passingGh();

    // Local profile: reads GraphQL reviewThreads, never touches ccr/review_threads, fails closed on GraphQL outage.
    const localCalls: string[][] = [];
    const localVerdict = collectPullRequestMergeReadiness({
      ...input,
      env: localEnv,
      gh_runner: args => {
        localCalls.push([...args]);
        if (args[0] === 'api' && args[1] === 'graphql') {
          const graph = reviewGraph();
          graph.data.node.pullRequest.reviewThreads.nodes = [{ isResolved: false, comments: { nodes: [{ author: { __typename: 'User' } }] } }];
          return json(graph);
        }
        return source(args);
      },
    });
    expect(localVerdict.blockers.map(blocker => blocker.code)).toEqual(['unresolved_threads']);
    expect(localCalls.some(args => args[0] === 'api' && args[1] === 'graphql')).toBe(true);
    expect(localCalls.some(args => args[1]?.includes('/ccr/review_threads') || args[1]?.endsWith('/comments?per_page=100'))).toBe(false);

    const localFailedCalls: string[][] = [];
    const localFailed = collectPullRequestMergeReadiness({
      ...input,
      env: localEnv,
      gh_runner: args => {
        localFailedCalls.push([...args]);
        if (args[0] === 'api' && args[1] === 'graphql') return { status: 1, stdout: '', stderr: 'gh: HTTP 403' };
        return source(args);
      },
    });
    expect(localFailed.blockers).toEqual([{ code: 'provider_unavailable', attention_owner: 'external' }]);
    expect(localFailedCalls.some(args => args[1]?.includes('/ccr/review_threads'))).toBe(false);

    // A cloud session that does not record the cloud profile gets the fix, and no provider text.
    const unrecorded = collectPullRequestMergeReadiness({
      ...input,
      env: localEnv,
      gh_runner: args => args[1] === 'graphql'
        ? { status: 1, stdout: '', stderr: 'gh: GitHub GraphQL is not available from Claude Code sessions; use the REST API (HTTP 403)' }
        : source(args),
    });
    expect(unrecorded.blockers.map(blocker => blocker.code)).toEqual(['provider_unavailable']);
    expect(unrecorded.blockers[0]?.detail).toContain('rh install --target claude --profile cloud');
    expect(unrecorded.blockers[0]?.detail).not.toContain('use the REST API');

    // Cloud profile: reads REST comments + ccr/review_threads, never calls GraphQL, fails closed on CCR failure.
    for (const [scenario, expected] of [
      ['threads', ['unresolved_threads']],
      ['bot-unanswered', ['unanswered_bot_threads']],
      ['bot-answered', []],
      ['truncated', ['provider_data_incomplete']],
      ['ccr-404', ['provider_unavailable']],
    ] as const) {
      const cloudCalls: string[][] = [];
      const verdict = collectPullRequestMergeReadiness({
        ...input,
        env: cloudEnv,
        gh_runner: args => {
          cloudCalls.push([...args]);
          const path = args[1] ?? '';
          if (path.endsWith('/comments?per_page=100')) {
            const bot = scenario.startsWith('bot-');
            const root = { id: 1, user: { type: bot ? 'Bot' : 'User' } };
            const reply = { id: 2, in_reply_to_id: 1, user: { type: scenario === 'bot-answered' ? 'User' : 'Bot' } };
            return json([bot ? [root, reply] : [root]]);
          }
          if (path.endsWith('/ccr/review_threads')) {
            if (scenario === 'ccr-404') return { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
            if (scenario === 'truncated') return json([]);
            return json([{ comment_ids: scenario.startsWith('bot-') ? [1, 2] : [1], resolved: false }]);
          }
          return source(args);
        },
      });
      expect(verdict.blockers.map(blocker => blocker.code), scenario).toEqual([...expected]);
      expect(cloudCalls.some(args => args[1]?.endsWith('/ccr/review_threads')), scenario).toBe(true);
      expect(cloudCalls.some(args => args[0] === 'api' && args[1] === 'graphql'), scenario).toBe(false);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ordinary provider collector blocks changing REST review decisions', () => {
  const source = passingGh();
  let reviewReads = 0;
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => args[1]?.includes('/reviews?')
    ? json([++reviewReads % 2 ? [] : [{ id: 1, state: 'CHANGES_REQUESTED', user: { id: 2 } }]])
    : source(args) });
  expect(verdict.blockers.map(blocker => blocker.code)).toEqual(['changed_during_read']);
  expect(reviewReads).toBe(4);
});

// Provider commit responses come from real Git objects, including root and merge commits.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('rollback boundary binds the current base to one merged main PR and one real parent', () => {
  const root = mkdtempSync(join(tmpdir(), 'readiness-boundary-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-qb', 'main'); git('config', 'user.name', 'Boundary fixture'); git('config', 'user.email', 'ci@example.invalid'); git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(root, 'feature'), 'before'); git('add', '.'); git('commit', '-qm', 'pre-reporter history'); const before = git('rev-parse', 'HEAD');
    writeFileSync(join(root, 'feature'), 'after'); git('add', '.'); git('commit', '-qm', 'reporter cutover'); const base = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const merge = git('commit-tree', tree, '-p', before, '-p', base, '-m', 'merge fixture');
    git('checkout', '-qb', 'rebase-pr', before);
    for (const file of ['first', 'second']) { writeFileSync(join(root, file), file); git('add', '.'); git('commit', '-qm', file); }
    git('rebase', 'main'); const rebased = git('rev-parse', 'HEAD');
    const rebaseCount = Number(git('rev-list', '--count', `${base}..${rebased}`));
    expect(rebaseCount).toBe(2);
    git('checkout', '-q', 'main'); git('merge', '--squash', 'rebase-pr'); git('commit', '-qm', 'multi-commit squash');
    const squashed = git('rev-parse', 'HEAD');
    expect(git('rev-list', '--count', `${base}..${squashed}`)).toBe('1');
    const commitData = (sha: string) => ({ sha, parents: git('rev-list', '--parents', '-n', '1', sha).split(' ').slice(1).map(sha => ({ sha })) });
    const mergedPR = { number: 17, merged_at: '2026-10-03T00:00:00Z', merge_commit_sha: base, base: { ref: 'main' } };
    const scenarios = ['ready', '404', 'forbidden', 'activation-malformed', 'activation-error', 'false-404', 'failed-file', 'missing-pr', 'wrong-main', 'wrong-merge-sha', 'unmerged-pr', 'ambiguous-pr', 'bad-number', 'unsafe-number', 'incomplete-pagination', 'malformed-associations', 'malformed-association', 'bad-merged-at', 'association-error', 'root', 'multiple-parents', 'zero-parent', 'same-parent', 'mismatched-commit', 'zero-base', 'commit-error', 'multi-commit-rebase', 'multi-commit-squash', 'parent-other-pr', 'parent-empty', 'parent-malformed', 'parent-malformed-entry', 'parent-missing-number', 'parent-unsafe-number', 'parent-full-page', 'parent-error', 'detail-error', 'wrong-detail-pr', 'wrong-detail-sha', 'unmerged-detail', 'wrong-detail-base', 'malformed-detail'];
    for (const scenario of scenarios) {
      const observedBase = scenario === 'zero-base' ? '0'.repeat(40) : scenario === 'root' ? before : scenario === 'multiple-parents' ? merge : scenario === 'multi-commit-rebase' ? rebased : scenario === 'multi-commit-squash' ? squashed : base;
      const observedParent = scenario === 'multi-commit-rebase' ? git('rev-parse', `${rebased}^`) : scenario === 'multi-commit-squash' ? base : before;
      const identity = { ...providerIdentity, base_sha: observedBase, changed_files: 0 };
      const requests: string[] = [];
      const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = args => {
        const path = args[1] ?? ''; requests.push(args.join(' '));
        const json = (value: unknown, status = 0) => ({ status, stdout: JSON.stringify(value) });
        const error = () => ({ status: 2, stdout: '', stderr: 'provider unavailable' });
        if (path === 'repos/example/repo-harness/branches/main/protection') return json({ required_status_checks: { contexts: [REQUIRED_CI] } });
        if (path.includes('/reviews?')) return json([[]]);
        if (args[0] === 'api' && path === 'graphql') return json(reviewGraph(observedBase));
        if (path.includes('/status?')) return json([{ total_count: 0, statuses: [] }]);
        if (path.includes('/rules/branches/')) return json([[]]);
        if (isCheckRead(args)) return checkReply([{ name: REQUIRED_CI, bucket: 'pass', link: REQUIRED_CI_LINK }]);
        if (path.includes('/actions/runs/123')) return json({ path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD, status: 'completed', conclusion: 'success', pull_requests: [{ number: 42, head: { sha: HEAD }, base: { sha: observedBase } }] });
        if (path === `repos/example/repo-harness/contents/.ai/harness/policy.json?ref=${observedBase}`) {
          // No coverage block in this scenario: the pre-#1205 behavior must hold.
          return json({ status: '404', message: 'Not Found' }, 1);
        }
        if (path.includes('/contents/')) {
          expect(path).toBe(`repos/example/repo-harness/contents/.github/workflows/ci-report.yml?ref=${observedBase}`);
          if (scenario === '404') return json({ status: '404', message: 'Not Found' }, 1);
          if (scenario === 'forbidden') return json({ status: '403', message: 'Forbidden' }, 1);
          if (scenario === 'activation-malformed') return json({ type: 'dir', path: '.github/workflows/ci-report.yml' });
          if (scenario === 'activation-error') return error();
          if (scenario === 'false-404') return json({ status: '404' });
          if (scenario === 'failed-file') return json({ type: 'file', path: '.github/workflows/ci-report.yml', sha: tree }, 1);
          return json({ type: 'file', path: '.github/workflows/ci-report.yml', sha: tree });
        }
        if (path.includes(`/commits/${observedBase}/pulls`)) {
          expect(path).toBe(`repos/example/repo-harness/commits/${observedBase}/pulls?per_page=100`);
          if (scenario === 'association-error') return error();
          if (scenario === 'malformed-associations') return json({ nodes: [mergedPR] });
          if (scenario === 'missing-pr') return json([]);
          if (scenario === 'malformed-association') return json([mergedPR, null]);
          if (scenario === 'bad-merged-at') return json([{ ...mergedPR, merged_at: true }]);
          if (scenario === 'ambiguous-pr') return json([mergedPR, { ...mergedPR, number: 18 }]);
          if (scenario === 'incomplete-pagination') return json(Array.from({ length: 100 }, () => mergedPR));
          return json([{ ...mergedPR, merge_commit_sha: observedBase,
            ...(scenario === 'wrong-main' ? { base: { ref: 'feature' } } : {}),
            ...(scenario === 'wrong-merge-sha' ? { merge_commit_sha: before } : {}),
            ...(scenario === 'unmerged-pr' ? { merged_at: null } : {}),
            ...(scenario === 'bad-number' ? { number: 0 } : {}),
            ...(scenario === 'unsafe-number' ? { number: Number.MAX_SAFE_INTEGER + 1 } : {}),
          }]);
        }
        if (path === 'repos/example/repo-harness/pulls/17') {
          if (scenario === 'detail-error') return error();
          if (scenario === 'malformed-detail') return json(null);
          return json({ ...mergedPR, merged: true, merge_commit_sha: observedBase,
            commits: ['multi-commit-rebase', 'multi-commit-squash'].includes(scenario) ? rebaseCount : Number(git('rev-list', '--count', `${before}..${base}`)),
            ...(scenario === 'wrong-detail-pr' ? { number: 18 } : {}),
            ...(scenario === 'wrong-detail-sha' ? { merge_commit_sha: before } : {}),
            ...(scenario === 'unmerged-detail' ? { merged: false } : {}),
            ...(scenario === 'wrong-detail-base' ? { base: { ref: 'feature' } } : {}),
          });
        }
        if (path === `repos/example/repo-harness/commits/${observedParent}/pulls?per_page=100`) {
          if (scenario === 'parent-error') return error();
          if (scenario === 'parent-malformed') return json({ nodes: [] });
          if (scenario === 'parent-malformed-entry') return json([null]);
          if (scenario === 'parent-missing-number') return json([{}]);
          if (scenario === 'parent-unsafe-number') return json([{ number: Number.MAX_SAFE_INTEGER + 1 }]);
          if (scenario === 'parent-full-page') return json(Array.from({ length: 100 }, () => ({ number: 16 })));
          if (scenario === 'multi-commit-rebase') return json([{ ...mergedPR, merge_commit_sha: rebased }]);
          return json(scenario === 'parent-empty' ? [] : [{ ...mergedPR, number: 16, merge_commit_sha: observedParent }]);
        }
        if (path.includes(`/git/commits/${observedBase}`)) {
          if (scenario === 'commit-error') return error();
          const commit = commitData(observedBase);
          if (scenario === 'zero-parent') commit.parents = [{ sha: '0'.repeat(40) }];
          if (scenario === 'same-parent') commit.parents = [{ sha: base }];
          if (scenario === 'mismatched-commit') commit.sha = before;
          return json(commit);
        }
        throw Error(`Unexpected provider call: ${args.join(' ')}`);
      };
      const syncRead = () => observeProviderReadinessFacts(identity, receipt, { ...input, repo_root: root, gh_runner });
      const notActiveScenarios = ['404', 'missing-pr', 'wrong-main', 'wrong-merge-sha', 'unmerged-pr', 'ambiguous-pr', 'wrong-detail-pr', 'wrong-detail-sha', 'unmerged-detail', 'wrong-detail-base', 'root', 'multiple-parents', 'zero-parent', 'same-parent', 'multi-commit-rebase'];
      if (['ready', 'multi-commit-squash', 'parent-other-pr', 'parent-empty', ...notActiveScenarios].includes(scenario)) {
        const expected = notActiveScenarios.includes(scenario) ? { status: 'not_active' as const } : { status: 'ready' as const, pr_number: 17, before_sha: observedParent, after_sha: observedBase };
        const syncFacts = syncRead();
        expect(syncFacts.rollback_boundary).toEqual(expected);
        const verdict = projectPullRequestMergeReadiness({ expected_head_sha: HEAD, expected_base_sha: observedBase,
          integration_mode: 'unmerged', observation: 'stable', provider: syncFacts, stack: notStackMemberDetail() });
        expect(verdict.ready).toBe(true); expect(verdict.blockers).toEqual([]);
        if (scenario === '404') expect(requests.some(path => /\/commits\/[^ ]+\/pulls|\/git\/commits\/|\/pulls\/17 /u.test(path))).toBe(false);
      } else {
        const code = scenario.endsWith('-error') || ['forbidden', 'failed-file'].includes(scenario) ? 'provider_unavailable' : 'provider_data_incomplete';
        try { syncRead(); throw Error(`unexpected readiness: ${scenario}`); } catch (error) { expect(error).toMatchObject({ code }); }
      }
      expect(requests.some(path => path.includes('/git/ref/tags/') || path.includes('/git/tags/'))).toBe(false);
    }
    git('checkout', '-qb', 'squash-rollback', squashed); git('revert', '--no-edit', squashed);
    expect(git('rev-parse', 'HEAD^{tree}')).toBe(git('rev-parse', `${base}^{tree}`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('merged provider PR remains blocked without local squash classification authority', () => {
  const source = passingGh();
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
    const result = source(args);
    return isPrRead(args) ? { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), state: 'closed', merged: true }) } : result;
  } });
  expect(verdict.ready).toBe(false);
  expect(verdict.blockers.map(blocker => blocker.code)).toContain('already_integrated');
});


const SUMMARY_JOB = 'Required / CI';
const SHARD_ONE = 'Affected tests (shard 1/3)';
const SHARD_TWO = 'Affected tests (shard 2/3)';
const SUMMARY_STEP = 'Consume the single candidate verification';
const SHARD_STEP = 'Run the shard tests';
const PROJECTION_JOB = 'Projection provider (windows-latest)';

/** The real ci.yml shape: a summary required job and the matrix shards it needs. */
function workflowDefinition(selectionNeeds = '', requiredNeeds = '[selection, verify]', extraJob: readonly string[] = []): string {
  return [
    'name: CI',
    'on:',
    '  pull_request:',
    'jobs:',
    '  selection:',
    '    name: Select test coverage',
    ...selectionNeeds === '' ? [] : [`    needs: ${selectionNeeds}`],
    '  verify:',
    '    name: Affected tests (shard ${{ matrix.shard }}/3)',
    '    needs: selection',
    '    strategy:',
    '      matrix:',
    '        shard: [1, 2, 3]',
    '  projection:',
    `    name: ${PROJECTION_JOB}`,
    ...extraJob,
    '  required:',
    '    name: Required / CI',
    `    needs: ${requiredNeeds}`,
  ].join('\n');
}

const SETUP_JOB = ['  setup:', '    name: Setup'];
const MATRIX_K = ['    strategy:', '      matrix:', '        k: [a]'];
const LINT_MATRIX = ['    strategy:', '      matrix:', '        os: [ubuntu-latest]'];

/** A matrix job in the needs and an unrelated static job named with the value as GitHub displays it. */
function r4Probes(values: readonly (readonly [string, string])[]): Record<`r4-${string}`, OtherFailure> {
  return Object.fromEntries(values.flatMap(([value, shown]) => [
    [`r4-template ${value}`, `Build \${{ matrix.val }}`, `Build ${shown}`],
    [`r4-suffix ${value}`, 'Build', `Build (${shown})`],
  ].map(([scenario, name, job]) => [scenario, { summary: 'success', job, workflow: workflowDefinition('build', undefined, [
    '  build:', `    name: ${name}`, '    strategy:', '      matrix:', `        val: [${value}]`, '  other:', `    name: ${job}`]) }])));
}

const MAIN_CI = readFileSync(join(import.meta.dir, '../../.github/workflows/ci.yml'), 'utf8');

/** Attempt 1 fails one job beside the summary, or none when `job` is null; attempt 2 passes. */
interface OtherFailure {
  readonly summary: 'success' | 'failure' | 'skipped' | 'neutral';
  readonly job: string | null;
  readonly workflow: string;
  /** The workflow text at the base; the head text when absent. */
  readonly base?: string;
  /** Attempt 2 of the summary is still running or was skipped; attempt 2 passes when absent. */
  readonly rerun?: 'pending' | 'skipped';
}

const OTHER_FAILURES = {
  // Run 43571531818 on the main ci.yml: only a job outside the summary's needs failed.
  'unneeded-failure': { summary: 'success', job: PROJECTION_JOB, workflow: MAIN_CI },
  'unneeded-failure-summary-failed': { summary: 'failure', job: PROJECTION_JOB, workflow: workflowDefinition() },
  'workflow-changed-on-base': { summary: 'success', job: PROJECTION_JOB, workflow: workflowDefinition(),
    base: workflowDefinition('', '[selection, verify, projection]') },
  'quoted-block-need': { summary: 'success', job: PROJECTION_JOB,
    workflow: workflowDefinition("\n      - 'projection'") },
  'scalar-need-next-line': { summary: 'success', job: PROJECTION_JOB,
    workflow: workflowDefinition('\n      projection') },
  'format-name-collision': { summary: 'success', job: 'Build ubuntu-latest', workflow: workflowDefinition('lint', undefined, [
    '  lint:', "    name: ${{ format('Build {0}', matrix.os) }}", ...LINT_MATRIX,
    '  build:', '    name: Build ${{ matrix.os }}', '    strategy:', '      matrix:', '        os: [windows-latest]']) },
  'reusable-name-collision': { summary: 'success', job: 'verify / Build', workflow: workflowDefinition('lib', undefined, [
    '  lib:', '    name: verify', '    uses: ./.github/workflows/lib.yml',
    '  other:', '    name: verify / ${{ matrix.label }}', '    strategy:', '      matrix:', '        label: [Unrelated]']) },
  'reusable-callee-template': { summary: 'success', job: 'Lint / eslint', workflow: workflowDefinition('lint', undefined, [
    '  lint:', '    name: Lint', '    uses: ./.github/workflows/lint.yml',
    '  lintx:', '    name: Lint ${{ inputs.target }}']) },
  'deep-indent-body': { summary: 'success', job: 'Setup', workflow: workflowDefinition('gate', undefined, [
    '  gate:', '      needs: setup', ...SETUP_JOB]) },
  'deep-indent-matrix': { summary: 'success', job: 'Build (a)', workflow: workflowDefinition('build', undefined, [
    '  build:', '    name: Build', '    strategy:', '        matrix:', '          k: [a]',
    '  buildx:', '    name: Build ${{ inputs.k }}']) },
  // GitHub keeps signed hex and octal as strings and wraps 32-bit values; Bun.YAML reads other integers.
  ...r4Probes([['+0x10', '+0x10'], ['-0x10', '-0x10'], ['+0o10', '+0o10'], ['-0o7', '-0o7'],
    ['0xFFFFFFFF', '-1'], ['0o37777777777', '-1'], ['0x80000000', '-2147483648']]),
  'static-starts-with-prefix': { summary: 'success', job: 'Build x', workflow: workflowDefinition('build', undefined, [
    '  build:', '    name: Build ${{ matrix.k }}', ...MATRIX_K, '  other:', '    name: Build x']) },
  'prefix-starts-with-static': { summary: 'success', job: 'Lint', workflow: workflowDefinition('lintx', undefined, [
    '  lintx:', '    name: Lint check ${{ matrix.k }}', ...MATRIX_K, '  other:', '    name: Lint']) },
  'name-outside-domain': { summary: 'success', job: PROJECTION_JOB, workflow: workflowDefinition('', undefined, [
    '  deploy:', '    name: Deploy!']) },
  'transitive-need': { summary: 'success', job: 'Setup', workflow: workflowDefinition('setup', undefined, SETUP_JOB) },
  'missing-nested-need': { summary: 'success', job: PROJECTION_JOB, workflow: workflowDefinition('ghost') },
  'default-matrix-name': { summary: 'success', job: 'lint (ubuntu-latest)',
    workflow: workflowDefinition('', '[selection, verify, lint]', ['  lint:', ...LINT_MATRIX]) },
  'skipped-static-matrix-need': { summary: 'skipped', job: 'Lint (ubuntu-latest)',
    workflow: workflowDefinition('', '[selection, verify, lint]', ['  lint:', '    name: Lint', ...LINT_MATRIX]) },
  'skipped-transitive-need': { summary: 'skipped', job: 'Setup', workflow: workflowDefinition('setup', undefined, SETUP_JOB) },
  'no-needs-unmapped-failure': { summary: 'success', job: 'Unmapped job', workflow: workflowDefinition('', '[]') },
  'no-needs-skipped-unmapped-failure': { summary: 'skipped', job: 'Unmapped job', workflow: workflowDefinition('', '[]') },
  'skipped-attempt': { summary: 'skipped', job: null, workflow: workflowDefinition() },
  'neutral-attempt': { summary: 'neutral', job: null, workflow: workflowDefinition() },
  'no-needs-skipped-attempt': { summary: 'skipped', job: null, workflow: workflowDefinition('', '[]') },
  'no-needs-neutral-attempt': { summary: 'neutral', job: null, workflow: workflowDefinition('', '[]') },
  'no-needs-sibling-failure-rerun-pending': { summary: 'success', job: PROJECTION_JOB,
    workflow: workflowDefinition('', '[]'), rerun: 'pending' },
  'no-needs-sibling-failure-rerun-skipped': { summary: 'success', job: PROJECTION_JOB,
    workflow: workflowDefinition('', '[]'), rerun: 'skipped' },
} satisfies Record<string, OtherFailure>;

type EvidenceScenario = 'passed-rerun' | 'failed-check' | 'missing-previous-job' | 'association-unknown'
  | 'evidence-unavailable' | 'original-test-skipped' | 'original-test-not-executed' | 'no-annotations'
  | 'single-attempt-skipping' | 'rerun-in-progress' | keyof typeof OTHER_FAILURES | `r4-${string}`;

function evidenceGh(scenario: EvidenceScenario): NonNullable<PublicationReadinessInput['gh_runner']> {
  const source = fakeGh();
  const failing = scenario === 'failed-check';
  const other: OtherFailure | null = scenario in OTHER_FAILURES ? OTHER_FAILURES[scenario as keyof typeof OTHER_FAILURES] : null;
  const skipping = scenario === 'single-attempt-skipping';
  const skippedRerun = other?.rerun === 'skipped';
  const rerunning = scenario === 'rerun-in-progress' || other?.rerun === 'pending';
  const firstAttempt = failing || skipping;
  const run = {
    path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD,
    status: rerunning ? 'in_progress' : 'completed', conclusion: failing ? 'failure' : rerunning ? null : 'success',
    run_attempt: firstAttempt ? 1 : 2, workflow_id: 99,
    pull_requests: [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: BASE } }],
  };
  const job = (id: number, name: string, conclusion: string | null, step: string, checkRun: string | null = null) => ({
    id, name, status: conclusion === null ? 'in_progress' : 'completed', conclusion,
    steps: [{ name: step, number: 1, status: 'completed', conclusion }],
    check_run_url: checkRun,
  });
  const annotationRun = scenario === 'no-annotations' ? null
    : 'https://api.github.com/repos/example/repo-harness/check-runs/77';
  return (args) => {
    const path = args[1] ?? '';
    if (isCheckRead(args)) {
      return checkReply([{
        name: SUMMARY_JOB, bucket: failing ? 'fail' : skipping || skippedRerun ? 'skipping' : rerunning ? 'pending' : 'pass',
        link: `https://github.com/example/repo-harness/actions/runs/123/job/${firstAttempt ? 456 : 789}`,
      }]);
    }
    if (path === 'repos/example/repo-harness/actions/runs/123') return { status: 0, stdout: JSON.stringify(run) };
    if (path === 'repos/example/repo-harness/actions/runs/123/attempts/1/jobs?per_page=30&page=1') {
      return { status: 0, stdout: JSON.stringify({ total_count: other?.job ? 4 : 3, jobs: [
        job(456, scenario === 'missing-previous-job' ? 'renamed summary job' : SUMMARY_JOB,
          other?.summary ?? (skipping ? 'skipped' : rerunning ? 'success' : 'failure'), SUMMARY_STEP),
        job(460, SHARD_ONE, other || skipping || rerunning ? 'success' : 'failure', SHARD_STEP, annotationRun),
        job(461, SHARD_TWO, 'success', SHARD_STEP),
        ...other?.job ? [job(462, other.job, 'failure', 'Run job tests')] : [],
      ] }) };
    }
    if (path === 'repos/example/repo-harness/actions/runs/123/attempts/2/jobs?per_page=30&page=1') {
      return { status: 0, stdout: JSON.stringify({ total_count: 3, jobs: [
        job(789, SUMMARY_JOB, rerunning ? null : skippedRerun ? 'skipped' : 'success', SUMMARY_STEP),
        job(760, SHARD_ONE, 'success', SHARD_STEP),
        job(761, SHARD_TWO, 'success', SHARD_STEP),
      ] }) };
    }
    if (path === 'repos/example/repo-harness/check-runs/77/annotations?per_page=100') {
      return { status: 0, stdout: JSON.stringify([{ title: 'session-runtime > chunk boundary',
        message: 'AssertionError: expected 200 but received 500' }]) };
    }
    for (const [ref, text] of [[HEAD, other?.workflow], [BASE, other?.base ?? other?.workflow]] as const) {
      if (path !== `repos/example/repo-harness/contents/.github/workflows/ci.yml?ref=${ref}`) continue;
      if (scenario === 'association-unknown') return { status: 1, stdout: JSON.stringify({ status: '404', message: 'Not Found' }) };
      return { status: 0, stdout: JSON.stringify({ type: 'file', path: '.github/workflows/ci.yml',
        encoding: 'base64', content: Buffer.from(text ?? workflowDefinition()).toString('base64') }) };
    }
    return source(args);
  };
}

function testExecution(scenario: EvidenceScenario): RequiredCheckTestExecutionV1 {
  if (scenario === 'evidence-unavailable' || scenario === 'no-annotations') return { status: 'unavailable' };
  if (scenario === 'original-test-skipped') {
    return { status: 'available', executed: ['session-runtime > unrelated'], skipped: ['session-runtime > chunk boundary'] };
  }
  if (scenario === 'original-test-not-executed') {
    return { status: 'available', executed: ['session-runtime > unrelated'], skipped: [] };
  }
  return { status: 'available', executed: ['session-runtime > chunk boundary'], skipped: [] };
}

function evidenceVerdict(scenario: EvidenceScenario) {
  const gh_runner = evidenceGh(scenario);
  const reader = () => testExecution(scenario);
  return collectPullRequestMergeReadiness({ ...input, gh_runner, test_execution_reader: reader });
}

test('a passing same-SHA rerun preserves the failed shard and revalidates at test level', () => {
  const sync = evidenceVerdict('passed-rerun');
  expect(sync.ready).toBe(true);
  expect(sync.blockers).toEqual([]);
  expect(sync.check_failures).toHaveLength(1);
  const [evidence] = sync.check_failures;
  expect(evidence!.association).toBe('declared_needs');
  expect(evidence!.workflow).toEqual({ path: '.github/workflows/ci.yml', id: 99, revision: HEAD });
  // The reported failure is the failed child, not the summary job's shell step.
  expect(evidence!.failed).toMatchObject({
    run_id: 123, attempt: 1, job_id: 460, job_name: SHARD_ONE,
    steps: [SHARD_STEP], tests: ['session-runtime > chunk boundary'], shape: 'assertion_mismatch',
  });
  expect(evidence!.failed.failure_excerpt).toContain('AssertionError');
  // The summary job link and the child's attempt history survive the rerun.
  expect(evidence!.summary).toMatchObject({ run_id: 123, attempt: 1, job_id: 456, job_name: SUMMARY_JOB });
  expect(evidence!.failed_children).toHaveLength(1);
  expect(evidence!.failed_children[0]).toMatchObject({
    association: 'declared_needs',
    failure: { job_id: 460, job_name: SHARD_ONE, tests: ['session-runtime > chunk boundary'] },
  });
  expect(evidence!.failed_children[0]!.attempts).toEqual([
    { attempt: 1, job_id: 460, job_name: SHARD_ONE, conclusion: 'failure' },
    { attempt: 2, job_id: 760, job_name: SHARD_ONE, conclusion: 'success' },
  ]);
  // The retry's job/step scope carries real workflow step names, never a test name.
  expect(evidence!.retry).toMatchObject({
    attempted: true, attempts: 2, outcome: 'failed_then_passed', revalidated: true, reason: null,
    latest: { run_id: 123, attempt: 2, job_id: 789, job_name: SUMMARY_JOB },
  });
  expect(evidence!.retry.latest.scope.executed).toEqual([SUMMARY_JOB, SUMMARY_STEP]);
  expect(evidence!.retry.latest.scope.executed).not.toContain('session-runtime > chunk boundary');
  expect(evidence!.observed_result).toBe('failed_then_passed');
  expect(evidence!.cause).toBe('unknown');
});

test('a failed required check keeps its blocker and records the failed shard', () => {
  const verdict = evidenceVerdict('failed-check');
  expect(verdict.ready).toBe(false);
  expect(verdict.blockers.map(blocker => blocker.code)).toContain('checks_failed');
  const [evidence] = verdict.check_failures;
  expect(evidence!.association).toBe('declared_needs');
  expect(evidence!.observed_result).toBe('failed');
  expect(evidence!.failed).toMatchObject({ run_id: 123, attempt: 1, job_id: 460, job_name: SHARD_ONE,
    steps: [SHARD_STEP], tests: ['session-runtime > chunk boundary'], shape: 'assertion_mismatch' });
  expect(evidence!.failed_children[0]!.attempts).toHaveLength(1);
  expect(evidence!.retry).toMatchObject({ attempted: false, attempts: 1, outcome: 'not_attempted', revalidated: false, reason: null });
  expect(evidence!.cause).toBe('unknown');
});

test('an unproven dependency keeps the summary failure and attributes no child', () => {
  const verdict = evidenceVerdict('association-unknown');
  expect(verdict.ready).toBe(true);
  const [evidence] = verdict.check_failures;
  expect(evidence!.association).toBe('unknown');
  // The reported failure stays on the required check's own job.
  expect(evidence!.failed).toMatchObject({ job_id: 456, job_name: SUMMARY_JOB, steps: [SUMMARY_STEP], tests: [] });
  expect(evidence!.summary).toMatchObject({ job_id: 456, job_name: SUMMARY_JOB });
  // The observed shard is preserved but marked unknown, never promoted to root cause.
  expect(evidence!.failed_children).toHaveLength(1);
  expect(evidence!.failed_children[0]).toMatchObject({
    association: 'unknown',
    failure: { job_id: 460, job_name: SHARD_ONE, steps: [SHARD_STEP], tests: ['session-runtime > chunk boundary'] },
  });
  expect(evidence!.retry).toMatchObject({ outcome: 'failed_then_not_revalidated', revalidated: false,
    reason: 'failed_test_identifier_unavailable' });
  expect(evidence!.cause).toBe('unknown');
});

test('a failed job outside the needs is failure evidence only beside a failed attempt of the check', () => {
  const passed = evidenceVerdict('unneeded-failure');
  expect(passed.ready).toBe(true);
  expect(passed.blockers).toEqual([]);
  expect(passed.check_failures).toEqual([]);
  const [evidence] = evidenceVerdict('unneeded-failure-summary-failed').check_failures;
  expect(evidence!.association).toBe('unknown');
  expect(evidence!.failed).toMatchObject({ attempt: 1, job_id: 456, job_name: SUMMARY_JOB, steps: [SUMMARY_STEP] });
  expect(evidence!.failed_children).toEqual([expect.objectContaining({
    association: 'unknown', failure: expect.objectContaining({ job_id: 462, job_name: PROJECTION_JOB }) })]);
});

test.each(['transitive-need', 'missing-nested-need', 'skipped-transitive-need', 'workflow-changed-on-base',
  'quoted-block-need', 'scalar-need-next-line', 'format-name-collision', 'reusable-name-collision',
  'reusable-callee-template', 'deep-indent-body', 'deep-indent-matrix', 'static-starts-with-prefix',
  'prefix-starts-with-static', 'name-outside-domain', 'no-needs-unmapped-failure', 'no-needs-skipped-unmapped-failure',
  'skipped-attempt', 'neutral-attempt', 'no-needs-skipped-attempt', 'no-needs-neutral-attempt',
  ...Object.keys(OTHER_FAILURES).filter(key => key.startsWith('r4-')) as `r4-${string}`[]])(
  'a green check without success in every attempt and no proven evidence stays fail-closed: %s', (scenario) => {
    expect(() => evidenceVerdict(scenario)).toThrow('RequiredCheckObservation has no failed attempt');
  });

test.each([['single-attempt-skipping', 'checks_failed'], ['rerun-in-progress', 'checks_pending'],
  ['no-needs-sibling-failure-rerun-pending', 'checks_pending'],
  ['no-needs-sibling-failure-rerun-skipped', 'checks_failed']] as const)(
  'a required check that is not green and has no failure evidence stays blocked by its bucket: %s', (scenario, blocker) => {
    const verdict = evidenceVerdict(scenario);
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.map(entry => entry.code)).toContain(blocker);
    expect(verdict.check_failures).toEqual([]);
  });

test.each(['default-matrix-name', 'skipped-static-matrix-need'] as const)(
  'a matrix instance name maps to its declared need: %s', (scenario) => {
    const [evidence] = evidenceVerdict(scenario).check_failures;
    expect(evidence!.association).toBe('declared_needs');
    expect(evidence!.failed_children).toEqual([expect.objectContaining({ association: 'declared_needs',
      failure: expect.objectContaining({ job_id: 462, job_name: OTHER_FAILURES[scenario].job }) })]);
  });

test('a passing rerun without test execution evidence is not revalidated', () => {
  const verdict = evidenceVerdict('evidence-unavailable');
  expect(verdict.ready).toBe(true);
  const [evidence] = verdict.check_failures;
  expect(evidence!.association).toBe('declared_needs');
  expect(evidence!.failed.tests).toEqual(['session-runtime > chunk boundary']);
  expect(evidence!.retry).toMatchObject({ outcome: 'failed_then_not_revalidated', revalidated: false,
    reason: 'test_execution_evidence_unavailable' });
  expect(evidence!.observed_result).toBe('not_revalidated');
});

test('a rerun that skips the originally failed test is not revalidation', () => {
  const verdict = evidenceVerdict('original-test-skipped');
  expect(verdict.ready).toBe(true);
  const [evidence] = verdict.check_failures;
  expect(evidence!.failed.tests).toEqual(['session-runtime > chunk boundary']);
  expect(evidence!.retry).toMatchObject({ outcome: 'failed_then_not_revalidated', revalidated: false,
    reason: 'original_test_skipped' });
  expect(evidence!.observed_result).toBe('not_revalidated');
});

test('a rerun that does not execute the originally failed test is not revalidation', () => {
  const verdict = evidenceVerdict('original-test-not-executed');
  expect(verdict.ready).toBe(true);
  const [evidence] = verdict.check_failures;
  expect(evidence!.retry).toMatchObject({ outcome: 'failed_then_not_revalidated', revalidated: false,
    reason: 'original_test_not_executed' });
  expect(evidence!.observed_result).toBe('not_revalidated');
});

test('a rerun without failed child annotations keeps the child but cannot name a test', () => {
  const verdict = evidenceVerdict('no-annotations');
  expect(verdict.ready).toBe(true);
  const [evidence] = verdict.check_failures;
  expect(evidence!.failed).toMatchObject({ job_id: 460, job_name: SHARD_ONE, shape: 'logs_unavailable', tests: [] });
  expect(evidence!.failed_children[0]!.failure.job_id).toBe(460);
  expect(evidence!.retry).toMatchObject({ outcome: 'failed_then_not_revalidated', revalidated: false,
    reason: 'failed_test_identifier_unavailable' });
});

test('the default test execution source reads the attempt JUnit artifacts and fails closed', async () => {
  const junit = (cases: string) => '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<testsuites name="bun test">\n  <testsuite name="tests/unit/session-runtime.test.ts" file="tests/unit/session-runtime.test.ts">\n'
    + cases + '\n  </testsuite>\n</testsuites>\n';
  const executed = junit('    <testcase name="chunk boundary" classname="session-runtime" file="tests/unit/session-runtime.test.ts" />');
  const skipped = junit('    <testcase name="chunk boundary" classname="session-runtime" file="tests/unit/session-runtime.test.ts"><skipped /></testcase>');
  const list = (names: readonly string[]) => ({ status: 0, stdout: JSON.stringify({
    total_count: names.length,
    artifacts: names.map((name, index) => ({ id: index + 1, name, expired: false })),
  }) });
  const writeReport = (name: string, directory: string) => {
    writeFileSync(join(directory, 'junit.xml'), name === 'junit-affected-shard-1-2' ? skipped : executed);
    return true;
  };
  const base = { repository: 'example/repo-harness', run_id: 123, attempt: 2, repo_root: '/tmp/merge-readiness-effect-fixture' };
  expect(selectAttemptTestArtifacts([{ name: 'junit-affected-shard-0-1' }, { name: 'junit-affected-shard-0-2' }], 2))
    .toEqual([{ name: 'junit-affected-shard-0-2' }]);
  expect(testArtifactAttempt('junit-daily-12')).toBe(12);
  // A non-JUnit artifact with an attempt suffix is not a test execution source.
  expect(testArtifactAttempt('test-projection-2')).toBeNull();

  const available = readTestExecutionEvidence({ ...base, download: writeReport,
    gh_runner: () => list(['junit-affected-shard-0-1', 'junit-affected-shard-0-2']) });
  expect(available).toEqual({ status: 'available',
    executed: ['session-runtime > chunk boundary', 'tests/unit/session-runtime.test.ts > chunk boundary',
      'tests/unit/session-runtime.test.ts > session-runtime > chunk boundary'],
    skipped: [] });

  expect(readTestExecutionEvidence({ ...base, download: writeReport, gh_runner: () => list(['junit-affected-shard-0-1']) }))
    .toEqual({ status: 'unavailable' });
  expect(readTestExecutionEvidence({ ...base, download: writeReport, gh_runner: () => list(['junit-affected-shard-1-2']) }))
    .toEqual({ status: 'available', executed: [], skipped: ['session-runtime > chunk boundary',
      'tests/unit/session-runtime.test.ts > chunk boundary',
      'tests/unit/session-runtime.test.ts > session-runtime > chunk boundary'] });
  expect(readTestExecutionEvidence({ ...base, gh_runner: () => ({ status: 1, stdout: '', stderr: 'provider unavailable' }) }))
    .toEqual({ status: 'unavailable' });
  expect(readTestExecutionEvidence({ ...base, download: writeReport,
    gh_runner: () => ({ status: 0, stdout: '<not json>' }) })).toEqual({ status: 'unavailable' });
});

test('a rerun whose preserved summary job is missing fails closed instead of inventing history', () => {
  const gh_runner = evidenceGh('missing-previous-job');
  const identity = observeProviderReadinessIdentity({ ...input, gh_runner });
  expect(() => observeProviderReadinessFacts(identity, receipt, { ...input, gh_runner }))
    .toThrow('did not preserve the failed job');
});

test.each([
  ['70 jobs across 3 pages', 70, 3],
  ['105 jobs across 4 pages (>= 100)', 105, 4],
] as const)('attempt jobs paginate at per_page=30 and collect full evidence (%s)', (_label, totalJobs, expectedPages) => {
  const source = fakeGh();
  const makeJob = (id: number, name: string, conclusion: string, step: string, checkRun: string | null = null) => ({
    id, name, status: 'completed', conclusion,
    steps: [{ name: step, number: 1, status: 'completed', conclusion }],
    check_run_url: checkRun,
  });
  const buildAttempt = (offset: number, failed: boolean) => Array.from({ length: totalJobs }, (_, index) => {
    const id = offset + index + 1;
    if (index === 40) {
      return makeJob(id, SHARD_ONE, failed ? 'failure' : 'success', SHARD_STEP,
        failed ? 'https://api.github.com/repos/example/repo-harness/check-runs/77' : null);
    }
    if (index === totalJobs - 1) {
      return makeJob(id, SUMMARY_JOB, failed ? 'failure' : 'success', SUMMARY_STEP);
    }
    return makeJob(id, `extra-job-${index}`, 'success', 'Run');
  });
  const attempt1 = buildAttempt(1_000, true);
  const attempt2 = buildAttempt(2_000, false);
  const summaryJobAttempt2Id = attempt2[totalJobs - 1]!.id;
  const attemptJobCalls: string[] = [];
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = (args) => {
    const path = args[1] ?? '';
    if (isCheckRead(args)) {
      return checkReply([{
        name: SUMMARY_JOB, bucket: 'pass',
        link: `https://github.com/example/repo-harness/actions/runs/123/job/${summaryJobAttempt2Id}`,
      }]);
    }
    if (path === 'repos/example/repo-harness/actions/runs/123') {
      return { status: 0, stdout: JSON.stringify({
        path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD,
        status: 'completed', conclusion: 'success', run_attempt: 2, workflow_id: 99,
        pull_requests: [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: BASE } }],
      }) };
    }
    const pageMatch = /^repos\/example\/repo-harness\/actions\/runs\/123\/attempts\/([12])\/jobs\?per_page=30&page=(\d+)$/u.exec(path);
    if (pageMatch) {
      attemptJobCalls.push(path);
      const list = pageMatch[1] === '1' ? attempt1 : attempt2;
      const pageNum = Number(pageMatch[2]);
      const start = (pageNum - 1) * 30;
      return { status: 0, stdout: JSON.stringify({ total_count: list.length, jobs: list.slice(start, start + 30) }) };
    }
    if (path === 'repos/example/repo-harness/check-runs/77/annotations?per_page=100') {
      return { status: 0, stdout: JSON.stringify([{ title: 'session-runtime > chunk boundary',
        message: 'AssertionError: expected 200 but received 500' }]) };
    }
    if (path.startsWith('repos/example/repo-harness/contents/.github/workflows/ci.yml?ref=')) {
      return { status: 0, stdout: JSON.stringify({ type: 'file', path: '.github/workflows/ci.yml',
        encoding: 'base64', content: Buffer.from(workflowDefinition()).toString('base64') }) };
    }
    return source(args);
  };
  const verdict = collectPullRequestMergeReadiness({
    ...input, gh_runner,
    test_execution_reader: () => ({ status: 'available', executed: ['session-runtime > chunk boundary'], skipped: [] }),
  });
  expect(verdict.ready).toBe(true);
  expect(verdict.blockers).toEqual([]);
  expect(verdict.check_failures).toHaveLength(1);
  expect(verdict.check_failures[0]).toMatchObject({
    association: 'declared_needs',
    failed: { run_id: 123, attempt: 1, job_id: attempt1[40]!.id, job_name: SHARD_ONE },
    summary: { run_id: 123, attempt: 1, job_id: attempt1[totalJobs - 1]!.id, job_name: SUMMARY_JOB },
    retry: { attempts: 2, outcome: 'failed_then_passed', revalidated: true, latest: { job_id: summaryJobAttempt2Id } },
  });
  const expectedCalls = [1, 2].flatMap(attempt =>
    Array.from({ length: expectedPages }, (_, idx) =>
      `repos/example/repo-harness/actions/runs/123/attempts/${attempt}/jobs?per_page=30&page=${idx + 1}`));
  expect(attemptJobCalls).toEqual(expectedCalls);
});

test.each([
  ['empty second page', 2, (page: number, job: (id: number) => Record<string, unknown>) => page === 1
    ? { total_count: 70, jobs: Array.from({ length: 30 }, (_, idx) => job(100 + idx)) }
    : { total_count: 70, jobs: [] }],
  ['inconsistent total_count across pages', 2, (page: number, job: (id: number) => Record<string, unknown>) => page === 1
    ? { total_count: 70, jobs: Array.from({ length: 30 }, (_, idx) => job(100 + idx)) }
    : { total_count: 69, jobs: Array.from({ length: 30 }, (_, idx) => job(200 + idx)) }],
  ['duplicate job ID across pages', 2, (page: number, job: (id: number) => Record<string, unknown>) => page === 1
    ? { total_count: 35, jobs: Array.from({ length: 30 }, (_, idx) => job(100 + idx)) }
    : { total_count: 35, jobs: [job(129), job(130), job(131), job(132), job(133)] }],
  ['jobs exceeding total_count', 2, (page: number, job: (id: number) => Record<string, unknown>) => page === 1
    ? { total_count: 35, jobs: Array.from({ length: 30 }, (_, idx) => job(100 + idx)) }
    : { total_count: 35, jobs: Array.from({ length: 6 }, (_, idx) => job(200 + idx)) }],
  ['total_count exceeding page cap', 1, (_page: number, job: (id: number) => Record<string, unknown>) => ({
    total_count: 3001, jobs: Array.from({ length: 30 }, (_, idx) => job(100 + idx)),
  })],
] as const)('attempt jobs pagination fails closed with provider_data_incomplete on %s', (_label, expectedCalls, pageReply) => {
  const source = fakeGh();
  const makeJob = (id: number) => ({
    id, name: id === 100 ? SUMMARY_JOB : `job-${id}`, status: 'completed', conclusion: 'failure',
    steps: [{ name: SUMMARY_STEP, number: 1, status: 'completed', conclusion: 'failure' }],
    check_run_url: null,
  });
  let attemptJobCalls = 0;
  const gh_runner: NonNullable<PublicationReadinessInput['gh_runner']> = (args) => {
    const path = args[1] ?? '';
    if (isCheckRead(args)) {
      return checkReply([{ name: SUMMARY_JOB, bucket: 'fail', link: 'https://github.com/example/repo-harness/actions/runs/123/job/100' }]);
    }
    if (path === 'repos/example/repo-harness/actions/runs/123') {
      return { status: 0, stdout: JSON.stringify({
        path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD,
        status: 'completed', conclusion: 'failure', run_attempt: 1, workflow_id: 99,
        pull_requests: [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: BASE } }],
      }) };
    }
    const pageMatch = /^repos\/example\/repo-harness\/actions\/runs\/123\/attempts\/1\/jobs\?per_page=30&page=(\d+)$/u.exec(path);
    if (pageMatch) {
      attemptJobCalls += 1;
      return { status: 0, stdout: JSON.stringify(pageReply(Number(pageMatch[1]), makeJob)) };
    }
    return source(args);
  };
  const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner });
  expect(verdict.ready).toBe(false);
  expect(verdict.blockers.map(blocker => blocker.code)).toContain('provider_data_incomplete');
  expect(attemptJobCalls).toBe(expectedCalls);
});

const MATRIX = 'build, typecheck, test (matrix)';

function coveragePolicyText(block: unknown): string {
  return JSON.stringify({ publication: { acceptance_merge: 'on', required_check_coverage: block } });
}

const ACTIVE_POLICY = coveragePolicyText({
  protected_paths: ['api-surface/**'],
  required_checks: ['Required / CI', MATRIX],
});

describe('required-check coverage reads', () => {
  function observed(
    verdict: ReturnType<typeof collectPullRequestMergeReadiness>,
  ): readonly { readonly check: string; readonly bucket: string; readonly requirement: string }[] {
    return verdict.required_check_coverage?.checks ?? [];
  }

  test('an absent coverage block reads no changed files and keeps the current behavior', () => {
    const calls: string[][] = [];
    const source = fakeGh({ requiredBucket: 'pass' });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => { calls.push([...args]); return source(args); } });
    expect(verdict.ready).toBe(true);
    expect(verdict.required_check_coverage).toBeNull();
    expect(calls.some(args => args[1]?.startsWith('repos/example/repo-harness/pulls/42/files?'))).toBe(false);
    expect(calls.filter(isCheckRead)).toHaveLength(1);
    // One policy read is the whole extra cost when the block is inactive.
    expect(calls.filter(args => args[1]?.includes('/contents/.ai/harness/policy.json'))).toHaveLength(1);
  });

  test('a protected changed path blocks a skipped declared check and reads each check view once', () => {
    const calls: string[][] = [];
    const source = fakeGh({
      policy: ACTIVE_POLICY,
      changedPaths: ['src/app.ts', 'api-surface/entries.json'],
      requiredBucket: 'pass',
      allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'skipping' }],
    });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => { calls.push([...args]); return source(args); } });
    expect(verdict.ready).toBe(false);
    const blocker = verdict.blockers.find((entry) => entry.code === 'required_check_coverage_missing')!;
    expect(blocker.detail).toContain('"api-surface/entries.json"');
    expect(blocker.detail).toContain(`"${MATRIX}" is skipping`);
    expect(observed(verdict)).toEqual([
      { check: 'Required / CI', bucket: 'pass', requirement: 'required' },
      { check: MATRIX, bucket: 'skipping', requirement: 'required' },
    ]);
    expect(verdict.required_check_coverage?.protected_paths).toEqual(['api-surface/entries.json']);
    expect(calls.filter(isCheckRead)).toHaveLength(1);
    expect(calls.filter(args => args[1]?.startsWith('repos/example/repo-harness/pulls/42/files?'))).toHaveLength(1);
    // Inactive-to-active: policy + one file page + one all-checks read.
    expect(calls.filter(args => args[1]?.includes('/contents/.ai/harness/policy.json'))).toHaveLength(1);
  });

  test('a rename protects both the source and the destination path', () => {
    const renamed = (source: string, destination: string) => fakeGh({
      policy: ACTIVE_POLICY,
      changedFilePages: [[{ filename: destination, previous_filename: source }]],
      requiredBucket: 'pass',
      allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'pass' }],
    });
    const sourceProtected = collectPullRequestMergeReadiness({ ...input, gh_runner: renamed('api-surface/entries.json', 'src/entries.json') });
    expect(sourceProtected.ready).toBe(true);
    expect(sourceProtected.required_check_coverage?.protected_paths).toEqual(['api-surface/entries.json']);

    const destinationProtected = collectPullRequestMergeReadiness({ ...input, gh_runner: renamed('src/entries.json', 'api-surface/entries.json') });
    expect(destinationProtected.ready).toBe(true);
    expect(destinationProtected.required_check_coverage?.protected_paths).toEqual(['api-surface/entries.json']);

    // A rename whose source is protected still needs every declared check.
    const skipped = collectPullRequestMergeReadiness({ ...input, gh_runner: fakeGh({
      policy: ACTIVE_POLICY,
      changedFilePages: [[{ filename: 'src/entries.json', previous_filename: 'api-surface/entries.json' }]],
      requiredBucket: 'pass',
      allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'skipping' }],
    }) });
    expect(skipped.ready).toBe(false);
    expect(skipped.blockers.map((entry) => entry.code)).toContain('required_check_coverage_missing');
  });

  test('the file read paginates exactly and the read budget follows the page count', () => {
    const files = (count: number, prefix = 'src/file') => Array.from({ length: count }, (_, index) => ({ filename: `${prefix}-${index}.ts` }));
    const pagesOf = (count: number) => {
      const all = files(count);
      const pages: { filename: string }[][] = [];
      for (let index = 0; index < all.length; index += 100) pages.push(all.slice(index, index + 100));
      return pages;
    };
    const run = (count: number) => {
      const source = fakeGh({ policy: ACTIVE_POLICY, changedFilePages: pagesOf(count),
        requiredBucket: 'pass', allChecks: [{ name: 'Required / CI', bucket: 'pass' }] });
      const calls: string[][] = [];
      const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => { calls.push([...args]); return source(args); } });
      return { calls, verdict };
    };
    // Exact boundaries: ceil(count / 100) pages, and 0 files cost no page at all.
    for (const [count, pages] of [[0, 0], [1, 1], [100, 1], [101, 2], [200, 2], [3000, 30]] as const) {
      const { calls, verdict } = run(count);
      const fileCalls = calls.filter(args => args[1]?.includes('/files?'));
      expect([count, fileCalls.length]).toEqual([count, pages]);
      expect([count, fileCalls.map(args => /[?&]page=(\d+)/u.exec(args[1]!)?.[1])])
        .toEqual([count, Array.from({ length: pages }, (_, index) => String(index + 1))]);
      expect(verdict.ready).toBe(true);
      // The policy read and the all-checks read happen once, whatever the page count.
      expect(calls.filter(args => args[1]?.includes('/contents/.ai/harness/policy.json'))).toHaveLength(1);
      expect(calls.filter(isCheckRead)).toHaveLength(1);
    }
  });

  test('the executor reuses its base policy read instead of a second contents read', () => {
    const calls: string[][] = [];
    const source = fakeGh({ changedFilePages: [[{ filename: 'api-surface/entries.json' }]],      requiredBucket: 'pass', allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'pass' }] });
    const verdict = collectPullRequestMergeReadiness({ ...input,
      policy_file_at_base: { status: 'present', text: ACTIVE_POLICY },
      gh_runner: args => { calls.push([...args]); return source(args); } });
    expect(calls.filter(args => args[1]?.includes('/contents/.ai/harness/policy.json'))).toHaveLength(0);
    expect(verdict.required_check_coverage?.protected_paths).toEqual(['api-surface/entries.json']);
    expect(verdict.ready).toBe(true);
  });

  test('an unprotected changed path under an active block stays ready', () => {
    const source = fakeGh({
      policy: ACTIVE_POLICY,
      changedPaths: ['src/core/app.ts'],
      requiredBucket: 'pass',
      allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'skipping' }],
    });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: source });
    expect(verdict.ready).toBe(true);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.required_check_coverage?.protected_paths).toEqual([]);
    expect(observed(verdict).map((check) => check.requirement)).toEqual(['not_required', 'not_required']);
  });

  test('a passing coverage-waiver check waives the block and is recorded', () => {
    const source = fakeGh({
      policy: ACTIVE_POLICY,
      changedPaths: ['api-surface/entries.json'],
      requiredBucket: 'pass',
      allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX, bucket: 'skipping' },
        { name: 'coverage-waiver', bucket: 'pass' }],
    });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: source });
    expect(verdict.ready).toBe(true);
    expect(verdict.required_check_coverage?.waiver).toEqual({ check: 'coverage-waiver', bucket: 'pass' });
    expect(observed(verdict).map((check) => check.requirement)).toEqual(['waived', 'waived']);
  });

  test('a malformed coverage block fails closed with the typed policy blocker', () => {
    const source = fakeGh({
      policy: coveragePolicyText({ protected_path: ['api-surface/**'] }),
      changedPaths: ['api-surface/entries.json'],
      requiredBucket: 'pass',
    });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: source });
    expect(verdict.ready).toBe(false);
    expect(verdict.required_check_coverage).toBeNull();
    const blocker = verdict.blockers.find((entry) => entry.code === 'required_check_coverage_policy_invalid')!;
    expect(blocker.detail).toContain('unknown fields: protected_path');
  });
});

describe('Retired advisory policy', () => {
  test('the old TestBudget policy key is inert and reads no retired result', () => {
    const calls: string[][] = [];
    const source = fakeGh({ requiredBucket: 'pass', policy: JSON.stringify({ rules: { TestBudget: {
      enabled: true, ratio_cap: 2, file_cap: 1, test_paths: ['tests'], product_paths: ['src'] } } }) });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: (args) => { calls.push([...args]); return source(args); } });
    expect(verdict.blockers).toEqual([]);
    expect(calls.filter(isCheckRead)).toHaveLength(1);
    expect(calls.some(args => args[1]?.includes('/annotations') || args[1]?.includes('/compare/'))).toBe(false);
  });
});

describe('App-pinned commit status checks', () => {
  const CLA = 'EasyCLA';
  const CLA_APP_ID = 17893;
  const claBot = { login: 'linux-foundation-easycla[bot]', type: 'Bot', html_url: 'https://github.com/apps/linux-foundation-easycla' };
  const otherBot = { login: 'other-ci[bot]', type: 'Bot', html_url: 'https://github.com/apps/other-ci' };
  const humanUser = { login: 'alice', type: 'User', html_url: 'https://github.com/alice' };

  function pinnedStatusGh(options: {
    readonly classicChecks?: readonly { readonly context: string; readonly app_id: number | null }[];
    readonly rulesetChecks?: readonly { readonly context: string; readonly integration_id?: number | null }[];
    readonly combinedStatuses: readonly { readonly context: string; readonly state: string; readonly target_url?: string | null }[];
    readonly statusPages: readonly (readonly Record<string, unknown>[])[];
    readonly apps?: Readonly<Record<string, { readonly id: number; readonly slug: string } | null>>;
  }): NonNullable<PublicationReadinessInput['gh_runner']> {
    const base = passingGh();
    return (args) => {
      const path = args[1] ?? '';
      if (path === 'repos/example/repo-harness/branches/main/protection') {
        const contexts = options.classicChecks?.map(check => check.context) ?? [REQUIRED_CI];
        return json({
          required_status_checks: {
            contexts,
            ...(options.classicChecks === undefined ? {} : { checks: options.classicChecks }),
          },
        });
      }
      if (path.includes('/rules/branches/')) {
        return json([options.rulesetChecks === undefined ? [] : [{
          type: 'required_status_checks',
          parameters: { required_status_checks: options.rulesetChecks },
        }]]);
      }
      if (path.includes('/status?')) {
        return json([{ total_count: options.combinedStatuses.length, statuses: options.combinedStatuses }]);
      }
      if (path.includes('/statuses?')) {
        const page = Number(new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('page') ?? '1');
        return json(options.statusPages[page - 1] ?? []);
      }
      if (path.startsWith('apps/')) {
        const slug = decodeURIComponent(path.slice('apps/'.length));
        const app = options.apps?.[slug];
        if (app === undefined || app === null) return { status: 1, stdout: JSON.stringify({ status: '404', message: 'Not Found' }) };
        return json(app);
      }
      return base(args);
    };
  }

  test('classic branch protection app_id pin matches a GitHub App commit status via /statuses creator', () => {
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: pinnedStatusGh({
        classicChecks: [{ context: REQUIRED_CI, app_id: null }, { context: CLA, app_id: CLA_APP_ID }],
        combinedStatuses: [{ context: CLA, state: 'success', target_url: 'https://easycla.example/check' }],
        statusPages: [[{ id: 101, context: CLA, state: 'success', target_url: 'https://easycla.example/check', creator: claBot }]],
        apps: { 'linux-foundation-easycla': { id: CLA_APP_ID, slug: 'linux-foundation-easycla' } },
      }),
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.blockers).toEqual([]);
  });

  test.each([
    [15368, true],
    [99, false],
  ] as const)('a ruleset pins the check run to app %i even when classic protection lists no contexts', (integration_id, ready) => {
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: pinnedStatusGh({
        classicChecks: [],
        rulesetChecks: [{ context: REQUIRED_CI, integration_id }],
        combinedStatuses: [],
        statusPages: [],
      }),
    });
    expect(verdict.ready).toBe(ready);
    expect(verdict.blockers.map(blocker => blocker.code)).toEqual(ready ? [] : ['provider_data_incomplete']);
  });

  const reviews = { required_pull_request_reviews: { required_approving_review_count: 1 } };
  const nullChecks = { ...reviews, required_status_checks: null };
  test.each([
    [reviews, 15368, 'ready'],
    [reviews, 99, 'blocked'],
    [nullChecks, 15368, 'ready'],
    [nullChecks, 99, 'blocked'],
    [reviews, undefined, 'blocked'],
    [{ ...reviews, required_status_checks: [] }, 15368, 'malformed'],
    [{ ...reviews, required_status_checks: {} }, 15368, 'malformed'],
  ] as const)('review protection with %j and ruleset app %j', (protection, integration_id, outcome) => {
    const source = pinnedStatusGh({
      rulesetChecks: integration_id === undefined ? undefined : [{ context: REQUIRED_CI, integration_id }],
      combinedStatuses: [],
      statusPages: [],
    });
    let readRules = false;
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
      if (args[1] === 'repos/example/repo-harness/branches/main/protection') return json(protection);
      if (args[1]?.includes('/rules/branches/')) readRules = true;
      return source(args);
    } });
    expect(verdict.ready).toBe(outcome === 'ready');
    expect(verdict.blockers.map(blocker => blocker.code)).toEqual(outcome === 'ready' ? [] : ['provider_data_incomplete']);
    expect(readRules).toBe(outcome !== 'malformed');
  });

  test.each([
    [15368, true, []],
    [99, false, ['a base protection required_status_checks context is missing from the required checks']],
    [undefined, false, ['base protection has no required check contexts']],
  ] as const)('a base that only a ruleset protects, with ruleset app %j', (integration_id, ready, details) => {
    const source = pinnedStatusGh({
      rulesetChecks: integration_id === undefined ? undefined : [{ context: REQUIRED_CI, integration_id }],
      combinedStatuses: [],
      statusPages: [],
    });
    const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: args => {
      if (args[1] === 'repos/example/repo-harness/branches/main/protection') {
        return { status: 1, stdout: JSON.stringify({ message: 'Branch not protected', status: '404' }) };
      }
      if (args[1] === 'repos/example/repo-harness/branches/main') return json({ name: 'main', protected: true, commit: { sha: BASE } });
      return source(args);
    } });
    expect(verdict.blockers.map(blocker => blocker.detail)).toEqual([...details]);
    expect(verdict.ready).toBe(ready);
  });

  test('ruleset integration_id pin matches a GitHub App commit status and rejects wrong app or user creators', () => {
    const passing = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: pinnedStatusGh({
        rulesetChecks: [{ context: CLA, integration_id: CLA_APP_ID }],
        combinedStatuses: [{ context: CLA, state: 'success' }],
        statusPages: [[{ id: 102, context: CLA, state: 'success', creator: claBot }]],
        apps: { 'linux-foundation-easycla': { id: CLA_APP_ID, slug: 'linux-foundation-easycla' } },
      }),
    });
    expect(passing.ready).toBe(true);

    const wrongApp = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: pinnedStatusGh({
        rulesetChecks: [{ context: CLA, integration_id: CLA_APP_ID }],
        combinedStatuses: [{ context: CLA, state: 'success' }],
        statusPages: [[{ id: 103, context: CLA, state: 'success', creator: otherBot }]],
        apps: { 'other-ci': { id: 99999, slug: 'other-ci' } },
      }),
    });
    expect(wrongApp.ready).toBe(false);
    expect(wrongApp.blockers.map(blocker => blocker.code)).toContain('provider_data_incomplete');

    const userSpoofedOverFailure = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: pinnedStatusGh({
        classicChecks: [{ context: REQUIRED_CI, app_id: null }, { context: CLA, app_id: CLA_APP_ID }],
        combinedStatuses: [{ context: CLA, state: 'success' }],
        statusPages: [[
          { id: 202, context: CLA, state: 'success', creator: humanUser },
          { id: 201, context: CLA, state: 'failure', creator: claBot },
        ]],
        apps: { 'linux-foundation-easycla': { id: CLA_APP_ID, slug: 'linux-foundation-easycla' } },
      }),
    });
    expect(userSpoofedOverFailure.ready).toBe(false);
    expect(userSpoofedOverFailure.blockers.map(blocker => blocker.code)).toContain('checks_failed');
  });
});

describe('Superseding same-workflow Actions check runs', () => {
  interface ActionsCheckFixture {
    readonly id: number;
    readonly name?: string;
    readonly run_id: number;
    readonly job_id: number;
    readonly check_suite_id: number;
    readonly status: 'completed' | 'in_progress' | 'queued';
    readonly conclusion: string | null;
    readonly started_at?: string | null;
    readonly completed_at?: string | null;
    readonly app?: { readonly id: number; readonly slug: string } | null;
    readonly link?: string;
    readonly workflow_id: number | null;
    readonly path: string;
    readonly event: string;
    readonly created_at?: string | null;
    readonly pull_requests?: readonly { readonly number: number; readonly head: { readonly sha: string }; readonly base: { readonly sha: string } }[];
  }

  function multiRunGh(
    fixtures: readonly ActionsCheckFixture[],
    options: { readonly calls?: string[][] } = {},
  ): NonNullable<PublicationReadinessInput['gh_runner']> {
    const base = passingGh();
    const runsById = new Map<number, ActionsCheckFixture[]>();
    for (const fixture of fixtures) {
      const existing = runsById.get(fixture.run_id);
      if (existing === undefined) runsById.set(fixture.run_id, [fixture]);
      else existing.push(fixture);
    }
    return (args) => {
      options.calls?.push([...args]);
      const path = args[1] ?? '';
      if (isCheckRead(args)) {
        return json([{
          total_count: fixtures.length,
          check_runs: fixtures.map(fixture => ({
            id: fixture.id,
            name: fixture.name ?? REQUIRED_CI,
            head_sha: HEAD,
            status: fixture.status,
            conclusion: fixture.conclusion,
            started_at: fixture.started_at === undefined ? (fixture.created_at ?? null) : fixture.started_at,
            completed_at: fixture.completed_at === undefined
              ? (fixture.status === 'completed' ? fixture.created_at ?? null : null)
              : fixture.completed_at,
            check_suite: { id: fixture.check_suite_id },
            details_url: fixture.link ?? `https://github.com/example/repo-harness/actions/runs/${fixture.run_id}/job/${fixture.job_id}`,
            app: fixture.app === undefined ? { id: 15368, slug: 'github-actions' } : fixture.app,
          })),
        }]);
      }
      const runMatch = /^repos\/example\/repo-harness\/actions\/runs\/(\d+)$/u.exec(path);
      if (runMatch) {
        const group = runsById.get(Number(runMatch[1]));
        const fixture = group?.[0];
        if (fixture !== undefined) {
          return json({
            id: fixture.run_id,
            workflow_id: fixture.workflow_id,
            path: fixture.path,
            event: fixture.event,
            head_sha: HEAD,
            status: fixture.status,
            conclusion: fixture.conclusion,
            run_attempt: 1,
            ...(fixture.created_at === undefined ? {} : { created_at: fixture.created_at }),
            pull_requests: fixture.pull_requests ?? [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: BASE } }],
          });
        }
      }
      const jobsMatch = /^repos\/example\/repo-harness\/actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=30&page=1$/u.exec(path);
      if (jobsMatch) {
        const group = runsById.get(Number(jobsMatch[1]));
        if (group !== undefined) {
          // Place higher-ID jobs first when multiple jobs share a run to verify job-ID lookup.
          const ordered = [...group].sort((a, b) => b.job_id - a.job_id);
          return json({
            total_count: ordered.length,
            jobs: ordered.map(fixture => ({
              id: fixture.job_id,
              name: fixture.name ?? REQUIRED_CI,
              status: fixture.status,
              conclusion: fixture.conclusion,
              steps: [{ name: 'Verify', number: 1, status: fixture.status, conclusion: fixture.conclusion }],
              check_run_url: null,
            })),
          });
        }
      }
      return base(args);
    };
  }

  const draftFail: ActionsCheckFixture = {
    id: 9001,
    run_id: 101,
    job_id: 1001,
    check_suite_id: 5001,
    status: 'completed',
    conclusion: 'failure',
    workflow_id: 10,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    created_at: '2026-12-08T12:31:00Z',
  };

  const readyPass: ActionsCheckFixture = {
    id: 9002,
    run_id: 102,
    job_id: 1002,
    check_suite_id: 5002,
    status: 'completed',
    conclusion: 'success',
    workflow_id: 10,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    created_at: '2026-12-08T12:57:00Z',
  };

  test('1. draft-then-ready supersede (reproduction of #4173): newer same-workflow pass supersedes older draft failure without redundant run reads', () => {
    const calls: string[][] = [];
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([draftFail, readyPass], { calls }),
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.check_failures).toEqual([]);
    // Each run payload is fetched once and reused by collectRequiredCheckFailures.
    expect(calls.filter(args => args[1] === 'repos/example/repo-harness/actions/runs/101')).toHaveLength(1);
    expect(calls.filter(args => args[1] === 'repos/example/repo-harness/actions/runs/102')).toHaveLength(1);
    expect(calls.some(args => args[1]?.includes('/attempts/'))).toBe(false);

    // Fast path: single check run makes zero /actions/runs calls inside protectedChecks.
    const singleCalls: string[][] = [];
    const singleGh = passingGh();
    const reader = createProviderReader(
      { ...input, gh_runner: args => { singleCalls.push([...args]); return singleGh(args); } },
      (code, message, cause, detail) => { throw new MergeReadinessError(code, message, cause, detail); },
    );
    const rollup = observeCommitChecks(providerIdentity, reader);
    const survived = protectedChecks(providerIdentity, rollup, readBaseRequiredStatusChecks(providerIdentity, reader), reader);
    expect(survived).toHaveLength(1);
    expect(singleCalls.some(args => args[1]?.includes('/actions/runs/'))).toBe(false);
  });

  test('2. newer failure overrides older pass on the same workflow and event (never "any pass wins")', () => {
    const olderPass: ActionsCheckFixture = { ...draftFail, conclusion: 'success' };
    const newerFail: ActionsCheckFixture = { ...readyPass, conclusion: 'failure' };
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([olderPass, newerFail]),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.map(blocker => blocker.code)).toEqual(['checks_failed']);
    expect(verdict.check_failures).toHaveLength(1);
    expect(verdict.check_failures[0]?.failed.run_id).toBe(newerFail.run_id);
  });

  test('3. newer pending overrides older failure on the same workflow and event', () => {
    const newerPending: ActionsCheckFixture = {
      ...readyPass,
      status: 'in_progress',
      conclusion: null,
      completed_at: null,
    };
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([draftFail, newerPending]),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers).toEqual([{ code: 'checks_pending', attention_owner: 'external' }]);
    expect(verdict.check_failures).toEqual([]);
  });

  test('4. different workflow_id, different path, or null workflow_id never supersedes a failing required check', () => {
    for (const [label, override] of [
      ['different workflow_id and path', { workflow_id: 20, path: '.github/workflows/other.yml' }],
      ['same workflow_id different path', { workflow_id: 10, path: '.github/workflows/other.yml' }],
      ['null workflow_id', { workflow_id: null, path: '.github/workflows/ci.yml' }],
    ] as const) {
      const verdict = collectPullRequestMergeReadiness({
        ...input,
        gh_runner: multiRunGh([draftFail, { ...readyPass, ...override }]),
      });
      expect(verdict.ready, label).toBe(false);
      expect(verdict.blockers.map(blocker => blocker.code), label).toContain('checks_failed');
    }
  });

  test('5. different event or different app_id never supersedes a failing required check', () => {
    const differentEvent = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([draftFail, { ...readyPass, event: 'workflow_dispatch' }]),
    });
    expect(differentEvent.ready).toBe(false);
    expect(differentEvent.blockers.map(blocker => blocker.code)).toContain('checks_failed');

    const differentAppIdSameSlug = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([draftFail, { ...readyPass, app: { id: 99999, slug: 'github-actions' } }]),
    });
    expect(differentAppIdSameSlug.ready).toBe(false);
    expect(differentAppIdSameSlug.blockers.map(blocker => blocker.code)).toContain('checks_failed');

    const nonActionsApp = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([draftFail, { ...readyPass, app: { id: 99999, slug: 'other-ci' }, link: 'https://ci.example.com/build/2' }]),
    });
    expect(nonActionsApp.ready).toBe(false);
    expect(nonActionsApp.blockers.map(blocker => blocker.code)).toContain('checks_failed');
  });

  test('6. unbound newer passing run (or unbound older failing run) fails closed and never supersedes', () => {
    const unboundCases = [
      ['empty pull_requests', []],
      ['wrong pr_number', [{ number: 999, head: { sha: HEAD }, base: { sha: BASE } }]],
      ['wrong head_sha', [{ number: receipt.pr_number, head: { sha: 'f'.repeat(40) }, base: { sha: BASE } }]],
      ['wrong base_sha', [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: '9'.repeat(40) } }]],
    ] as const;

    for (const [label, pullRequests] of unboundCases) {
      const gh = multiRunGh([draftFail, { ...readyPass, pull_requests: pullRequests }]);
      // protectedChecks keeps both runs: the unbound pass never collapses the older failure.
      const reader = createProviderReader(
        { ...input, gh_runner: gh },
        (code, message, cause, detail) => { throw new MergeReadinessError(code, message, cause, detail); },
      );
      const survived = protectedChecks(providerIdentity, observeCommitChecks(providerIdentity, reader), readBaseRequiredStatusChecks(providerIdentity, reader), reader);
      expect(survived.map(check => check.bucket), label).toEqual(['fail', 'pass']);

      const verdict = collectPullRequestMergeReadiness({ ...input, gh_runner: gh });
      expect(verdict.ready, label).toBe(false);
      expect(verdict.blockers, label).toEqual([{
        code: 'provider_data_incomplete',
        attention_owner: 'external',
        detail: 'required check run does not bind this PR/head/base',
      }]);
    }

    // Reverse: an older unbound failing run is never dropped by a newer bound pass.
    const reverseGh = multiRunGh([{ ...draftFail, pull_requests: [] }, readyPass]);
    const reverseVerdict = collectPullRequestMergeReadiness({ ...input, gh_runner: reverseGh });
    expect(reverseVerdict.ready).toBe(false);
    expect(reverseVerdict.blockers).toEqual([{
      code: 'provider_data_incomplete',
      attention_owner: 'external',
      detail: 'required check run does not bind this PR/head/base',
    }]);
  });

  test.each([
    ['failure', 'completed', 'failure', 'checks_failed', true],
    ['queued', 'queued', null, 'checks_pending', false],
    ['cancelled', 'completed', 'cancelled', 'checks_failed', true],
    ['skipped', 'completed', 'skipped', 'checks_failed', false],
  ] as const)(
    '7. same-run distinct jobs sharing a check name keep every distinct job (%s sibling beside higher-ID pass)',
    (_label, siblingStatus, siblingConclusion, expectedBlocker, expectsFailureEvidence) => {
      const siblingJob: ActionsCheckFixture = {
        ...draftFail,
        id: 7001,
        run_id: 101,
        job_id: 4001,
        check_suite_id: 301,
        status: siblingStatus,
        conclusion: siblingConclusion,
      };
      const passingJob: ActionsCheckFixture = {
        ...draftFail,
        id: 7002,
        run_id: 101,
        job_id: 4002,
        check_suite_id: 301,
        status: 'completed',
        conclusion: 'success',
      };
      const verdict = collectPullRequestMergeReadiness({
        ...input,
        gh_runner: multiRunGh([siblingJob, passingJob]),
      });
      expect(verdict.ready).toBe(false);
      expect(verdict.blockers.map(blocker => blocker.code)).toEqual([expectedBlocker]);
      if (expectsFailureEvidence) {
        expect(verdict.check_failures).toHaveLength(1);
        expect(verdict.check_failures[0]?.failed).toMatchObject({ run_id: 101, job_id: 4001 });
      }
    },
  );

  test('8. untimestamped older mock run does not reverse timestamped ordering between newer runs', () => {
    const newerTimestampFail: ActionsCheckFixture = {
      ...draftFail,
      id: 7001,
      run_id: 101,
      job_id: 4001,
      check_suite_id: 301,
      conclusion: 'failure',
      created_at: '2026-12-08T12:57:00Z',
    };
    const olderTimestampPass: ActionsCheckFixture = {
      ...readyPass,
      id: 7002,
      run_id: 102,
      job_id: 4002,
      check_suite_id: 302,
      conclusion: 'success',
      created_at: '2026-12-08T12:31:00Z',
    };
    const untimestampedMock: ActionsCheckFixture = {
      ...draftFail,
      id: 7000,
      run_id: 100,
      job_id: 4000,
      check_suite_id: 300,
      conclusion: 'success',
      created_at: null,
      started_at: null,
      completed_at: null,
    };
    const verdict = collectPullRequestMergeReadiness({
      ...input,
      gh_runner: multiRunGh([newerTimestampFail, olderTimestampPass, untimestampedMock]),
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.blockers.map(blocker => blocker.code)).toEqual(['checks_failed']);
    expect(verdict.check_failures).toHaveLength(1);
    expect(verdict.check_failures[0]?.failed.run_id).toBe(101);
  });

  test.each([
    ['attempt-1 fail-first, partial attempt-2', true, false],
    ['attempt-1 fail-first, full attempt-2', true, true],
    ['attempt-1 pass-first, partial attempt-2', false, false],
  ] as const)(
    '9. partial rerun of one failing same-name sibling stays ready and keeps only the rerun sibling failure evidence (%s)',
    (_label, failFirstInAttempt1, includeOriginalPassInAttempt2) => {
      const base = passingGh();
      const job = (id: number, conclusion: 'failure' | 'success') => ({
        id,
        name: REQUIRED_CI,
        status: 'completed',
        conclusion,
        steps: [{ name: 'Verify', number: 1, status: 'completed', conclusion }],
        check_run_url: null,
      });
      const attempt1Jobs = failFirstInAttempt1
        ? [job(4001, 'failure'), job(4002, 'success')]
        : [job(4002, 'success'), job(4001, 'failure')];
      const attempt2Jobs = includeOriginalPassInAttempt2
        ? [job(5001, 'success'), job(4002, 'success')]
        : [job(5001, 'success')];
      const verdict = collectPullRequestMergeReadiness({
        ...input,
        test_execution_reader: () => ({ status: 'unavailable' }),
        gh_runner: (args) => {
          const path = args[1] ?? '';
          if (isCheckRead(args)) {
            return json([{
              total_count: 2,
              check_runs: [
                {
                  id: 7002, name: REQUIRED_CI, head_sha: HEAD, status: 'completed', conclusion: 'success',
                  started_at: '2026-12-08T12:31:00Z', completed_at: '2026-12-08T12:32:00Z',
                  check_suite: { id: 301 },
                  details_url: 'https://github.com/example/repo-harness/actions/runs/101/job/4002',
                  app: { id: 15368, slug: 'github-actions' },
                },
                {
                  id: 7003, name: REQUIRED_CI, head_sha: HEAD, status: 'completed', conclusion: 'success',
                  started_at: '2026-12-08T12:40:00Z', completed_at: '2026-12-08T12:41:00Z',
                  check_suite: { id: 301 },
                  details_url: 'https://github.com/example/repo-harness/actions/runs/101/job/5001',
                  app: { id: 15368, slug: 'github-actions' },
                },
              ],
            }]);
          }
          if (path === 'repos/example/repo-harness/actions/runs/101') {
            return json({
              id: 101, workflow_id: 10, path: '.github/workflows/ci.yml', event: 'pull_request',
              head_sha: HEAD, status: 'completed', conclusion: 'success', run_attempt: 2,
              created_at: '2026-12-08T12:31:00Z',
              pull_requests: [{ number: receipt.pr_number, head: { sha: HEAD }, base: { sha: BASE } }],
            });
          }
          if (path === 'repos/example/repo-harness/actions/runs/101/attempts/1/jobs?per_page=30&page=1') {
            return json({ total_count: attempt1Jobs.length, jobs: attempt1Jobs });
          }
          if (path === 'repos/example/repo-harness/actions/runs/101/attempts/2/jobs?per_page=30&page=1') {
            return json({ total_count: attempt2Jobs.length, jobs: attempt2Jobs });
          }
          if (path.startsWith('repos/example/repo-harness/contents/.github/workflows/ci.yml?ref=')) {
            const workflow = [
              'name: CI', 'on:', '  pull_request:', 'jobs:',
              '  one:', '    name: Required / CI',
              '  two:', '    name: Required / CI',
            ].join('\n');
            return json({ type: 'file', path: '.github/workflows/ci.yml', encoding: 'base64', content: Buffer.from(workflow).toString('base64') });
          }
          return base(args);
        },
      });
      expect(verdict.ready).toBe(true);
      expect(verdict.blockers).toEqual([]);
      expect(verdict.check_failures).toHaveLength(1);
      expect(verdict.check_failures[0]?.failed).toMatchObject({ run_id: 101, attempt: 1, job_id: 4001 });
      expect(verdict.check_failures[0]?.retry.latest).toMatchObject({ run_id: 101, attempt: 2, job_id: 5001 });
    },
  );
});
