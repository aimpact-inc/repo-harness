import { expect, test } from 'bun:test';
import {
  describeRuleProposals, groupHarnessFrictionHotspots, groupRuleProposals,
  observeRuleProposals, parseHarnessFriction, parseRuleOpportunity, type RuleProposalReport,
} from '../src/core/ci/rule-proposals';
import { renderInlineComment, reviewPayloadFromReceipt, type ReviewPublishBlockingFinding, type ReviewPublishReceipt } from '../src/core/review/review-publish';

const blocker: ReviewPublishBlockingFinding = {
  id: 'missing-guard', severity: 'P1', path: 'src/guard.ts', line: 17, trigger: 'Run the command with the input file absent.',
  evidence: 'Missing file check.', fix: 'Check the file.',
};
const low = {
  id: 'unclear-error', severity: 'P2', path: 'src/guard.ts', line: 28, evidence: 'The error omits the path.', fix: 'Name the file.',
} as const;
const nit = { id: 'long-description', severity: 'P3', message: 'Shorten the description.' } as const;
const receipt: ReviewPublishReceipt = {
  protocol: 3, kind: 'repo-harness-review-publish-receipt', round: 1, subject_sha: 'a'.repeat(40), risk_tier: 'medium',
  reviewer: { harness: 'pi', actual_model: null }, model_relation: 'same-family', verdict: 'FAIL',
  summary: 'Review summary.', findings: [low, nit], confirmed_fixed: [],
};

const reviewMarker = 'Rule-opportunity: guard-file-path | finding: unclear-error | check: type — Check the path type.';
const exampleMarker = 'Rule-opportunity: guard-file-path | example: src/main.ts:23 | check: test — Exercise the guard.';

test('reads exactly the review finding and PR example marker fields', () => {
  expect(parseRuleOpportunity(reviewMarker, 'review_body')).toEqual({ theme_key: 'guard-file-path', finding_id: 'unclear-error', check: 'type' });
  expect(parseRuleOpportunity(exampleMarker, 'pr_body')).toEqual({ theme_key: 'guard-file-path', path: 'src/main.ts', line: 23, check: 'test' });
  expect(parseRuleOpportunity('A comment about Rule-opportunity: guard-file-path', 'pr_body')).toBeUndefined();
  for (const line of [
    exampleMarker.replace('guard-file-path', 'Guard_file_path'),
    exampleMarker.replace('check: test', 'check: lint'),
    exampleMarker.replace('example:', 'location:'),
    exampleMarker.replace('src/main.ts:23', 'src/main.ts:0'),
    exampleMarker.replace('src/main.ts:23', '../src/main.ts:23'),
    reviewMarker,
  ]) expect(parseRuleOpportunity(line, 'pr_body')).toBeNull();
});

test('joins a marked outside-diff finding, deduplicates its id and filters unmarked NITs', () => {
  const firstReview = reviewPayloadFromReceipt({ ...receipt, summary: `${receipt.summary}\n\n${reviewMarker}` }, new Map());
  const nextReview = reviewPayloadFromReceipt({ ...receipt, round: 2, findings: [blocker, low, nit] }, new Map());
  const pull = {
    number: 3240, body: `${exampleMarker}\n${exampleMarker}\n${exampleMarker.replace('check: test', 'check: lint')}`,
    reviews: [firstReview.body, nextReview.body, 'repo-harness acceptance record\n\n## NITs\n\n- omitted: No acceptance comment read.'],
    threads: [{ ...renderInlineComment(blocker), bot: false, replies: [`Disposition: confirmed fixed in round 2 on ${'b'.repeat(40)}`] }],
  };
  const result = observeRuleProposals(pull);
  expect(result.malformed).toBe(1);
  const example = { pull_request: 3240, theme_key: 'guard-file-path', finding_id: null, source: 'pr_body', severity: null,
    path: 'src/main.ts', line: 23, check: 'test', fix: { state: 'none' } } as const;
  expect(result.observations).toEqual([
    { pull_request: 3240, theme_key: null, finding_id: blocker.id, source: 'review_thread', severity: 'P1',
      path: blocker.path, line: blocker.line, check: null, fix: { state: 'claimed' } },
    { pull_request: 3240, theme_key: 'guard-file-path', finding_id: low.id, source: 'review_body', severity: 'P2',
      path: low.path, line: low.line, check: 'type', fix: { state: 'none' } },
    example, example,
  ]);
  expect(observeRuleProposals(pull, { includeLow: true }).observations.filter(row => row.severity === 'P3').map(row => row.finding_id)).toEqual([nit.id]);
  expect(groupRuleProposals(result.observations, new Set())).toEqual([]);
  const later = observeRuleProposals({ ...pull, number: 3243, body: exampleMarker, reviews: [] });
  const combined = [...later.observations, ...result.observations];
  expect(groupRuleProposals(combined, new Set(['guard-file-path']))).toEqual([
    { theme_key: 'guard-file-path', pull_requests: [3240, 3243], in_ledger: true },
  ]);
  expect(groupRuleProposals(combined, new Set())[0]?.in_ledger).toBe(false);
});

test('parses valid, prose, and malformed Harness-friction lines strictly', () => {
  expect(parseHarnessFriction(`  Harness-friction: env | surface: scripts/check-ci.sh \u2014 Worktree hook missed cache.  `)).toEqual({
    category: 'env', surface: 'scripts/check-ci.sh', summary: 'Worktree hook missed cache.',
  });
  expect(parseHarnessFriction(`Harness-friction: tool | surface:  rh board  \u2014 Slow polling \u2014 retried twice.`)).toEqual({
    category: 'tool', surface: 'rh board', summary: 'Slow polling \u2014 retried twice.',
  });
  for (const category of ['rule', 'sop', 'budget'] as const) {
    expect(parseHarnessFriction(`Harness-friction: ${category} | surface: worker.md \u2014 Observed friction.`)?.category).toBe(category);
  }
  for (const prose of [
    '',
    'Notes mentioning Harness-friction: env | surface: foo \u2014 bar',
    '- Harness-friction: env | surface: foo \u2014 bar',
  ]) {
    expect(parseHarnessFriction(prose)).toBeUndefined();
  }
  for (const malformed of [
    'Harness-friction:',
    'Harness-friction:other | surface: foo \u2014 bar',
    'Harness-friction: perf | surface: foo \u2014 Unknown category.',
    'Harness-friction: ENV | surface: foo \u2014 Uppercase category.',
    'Harness-friction: tool | path: foo \u2014 Wrong field name.',
    'Harness-friction: tool | surface:    \u2014 Blank surface.',
    'Harness-friction: tool | surface: a|b \u2014 Pipe in surface.',
    'Harness-friction: tool | surface: a\x07b \u2014 Control char in surface.',
    'Harness-friction: tool | surface: a\tb \u2014 Tab in surface.',
    'Harness-friction: tool | surface: foo - Hyphen instead of em-dash.',
    'Harness-friction: tool | surface: foo -- Double hyphen.',
    'Harness-friction: tool | surface: foo \u2013 En-dash instead of em-dash.',
    'Harness-friction: tool | surface: foo\u2014No spaces around em-dash.',
    'Harness-friction: tool | surface: foo \u2014   ',
  ]) {
    expect(parseHarnessFriction(malformed)).toBeNull();
  }
});

test('aggregates Harness-friction hotspots across PRs and renders them only when present', () => {
  const reviewFriction = 'Harness-friction: tool | surface: scripts/check-ci.sh \u2014 Timed out under concurrency.';
  const prFrictionTool = 'Harness-friction: tool | surface: scripts/check-ci.sh \u2014 Duplicate check run.';
  const prFrictionSop = 'Harness-friction: sop | surface: worker.md \u2014 Unclear handoff step.';
  const prFrictionBudgetSameSurface = 'Harness-friction: budget | surface: scripts/check-ci.sh \u2014 Exceeded ceiling.';
  const prFrictionSingle = 'Harness-friction: env | surface: bun \u2014 Cold install lag.';
  const malformedFriction = 'Harness-friction: tool | surface: scripts/check-ci.sh - bad dash';

  const acceptedReview = reviewPayloadFromReceipt({ ...receipt, summary: `${receipt.summary}\n\n${reviewFriction}` }, new Map());
  const ignoredReview = `Non-acceptance review\n${prFrictionSingle}`;

  const pr100 = observeRuleProposals({
    number: 100,
    body: [prFrictionTool, prFrictionSop, prFrictionSingle, prFrictionSingle, malformedFriction].join('\n'),
    reviews: [acceptedReview.body, ignoredReview],
    threads: [],
  });
  expect(pr100.malformed).toBe(1);
  expect(pr100.friction_observations).toEqual([
    { category: 'tool', surface: 'scripts/check-ci.sh', summary: 'Timed out under concurrency.', pull_request: 100, source: 'review_body' },
    { category: 'tool', surface: 'scripts/check-ci.sh', summary: 'Duplicate check run.', pull_request: 100, source: 'pr_body' },
    { category: 'sop', surface: 'worker.md', summary: 'Unclear handoff step.', pull_request: 100, source: 'pr_body' },
    { category: 'env', surface: 'bun', summary: 'Cold install lag.', pull_request: 100, source: 'pr_body' },
    { category: 'env', surface: 'bun', summary: 'Cold install lag.', pull_request: 100, source: 'pr_body' },
  ]);
  // Two observations inside a single PR do not form a hotspot.
  expect(groupHarnessFrictionHotspots(pr100.friction_observations)).toEqual([]);

  const pr9 = observeRuleProposals({
    number: 9,
    body: [prFrictionTool, prFrictionSop, prFrictionBudgetSameSurface].join('\n'),
    reviews: [],
    threads: [],
  });
  const pr42 = observeRuleProposals({
    number: 42,
    body: [prFrictionSop, prFrictionBudgetSameSurface].join('\n'),
    reviews: [],
    threads: [],
  });
  const hotspots = groupHarnessFrictionHotspots([
    ...pr100.friction_observations,
    ...pr9.friction_observations,
    ...pr42.friction_observations,
  ]);
  expect(hotspots).toEqual([
    { category: 'sop', surface: 'worker.md', pull_requests: [9, 42, 100] },
    { category: 'budget', surface: 'scripts/check-ci.sh', pull_requests: [9, 42] },
    { category: 'tool', surface: 'scripts/check-ci.sh', pull_requests: [9, 100] },
  ]);

  const baseReport: RuleProposalReport = {
    experimental: true,
    range: { from: 'aaaaaaa', to: 'bbbbbbb', pull_requests: 3 },
    truncated: null,
    malformed: 1,
    observations: [],
    proposals: [],
    friction_observations: [],
    friction_hotspots: [],
  };
  expect(describeRuleProposals(baseReport)).toEqual([
    'Experimental rule proposals aaaaaaa..bbbbbbb',
    'PRs 3 · observations 0 · proposals 0 · malformed markers 1',
  ]);
  expect(describeRuleProposals({ ...baseReport, friction_hotspots: hotspots })).toEqual([
    'Experimental rule proposals aaaaaaa..bbbbbbb',
    'PRs 3 · observations 0 · proposals 0 · malformed markers 1',
    'Harness friction hotspots:',
    '- sop · worker.md (3 PRs: #9, #42, #100)',
    '- budget · scripts/check-ci.sh (2 PRs: #9, #42)',
    '- tool · scripts/check-ci.sh (2 PRs: #9, #100)',
  ]);
});
