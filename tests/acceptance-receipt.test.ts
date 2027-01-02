import { canonicalize } from '../src/core/evidence/canonical-json';
import { observeActiveReviewAdmission } from '../src/effects/admission/issue-goal';
import { seedReviewAdmissionFixture } from './helpers/review-admission-fixture';
import { acceptancePolicySource, parseAcceptancePolicy, modelRelation } from '../src/core/review/acceptance-receipt';
import { modelFamily } from '../src/core/review/model-family';
import { fixtureTemplate, recordFixtureAcceptance, fixtureReviewResult, run } from './helpers/repo-fixture';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { restCheckPages } from './helpers/publication-merge-fake-gh';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { buildReviewSubject } from '../src/effects/review/diff-fingerprint';
import { publishReview } from '../src/effects/review/review-publish';
import { collectPullRequestMergeReadiness } from '../src/effects/publication/merge-readiness';
import { receiptSkeleton, validateReviewPublishReceipt } from '../src/core/review/review-publish';
import { prepareChangeAssessment } from '../src/effects/review/change-assessment';
import { applyReviewerDisagreement, assessChange, buildReviewSelectionPacket } from '../src/core/review/change-assessment';
import { executeAdmittedVerification, evaluateAdmittedVerification, materializeVerificationExecutionReport } from '../src/effects/evidence/verification-execution';
import { acceptanceContext, authorityFingerprint, acceptanceReceiptPath, acceptanceReceiptRecordPath, acceptanceVerificationObservationPath, inspectAcceptanceEvidence, inspectAcceptanceCurrentBinding, projectAcceptance, readAcceptanceReceiptRecord, recordAcceptance, recordUserWaiverAcceptance, recordUserWaiverGrant, revokeUserWaiverGrant, verifyAcceptance, verifyUserWaiverGrant } from '../src/effects/review/acceptance-receipt';
import { reviewResultPath } from '../src/effects/review/acceptance-receipt-store';
import { assertionThenPassedEvidence, productFailureEvidence } from './helpers/required-check-evidence-fixture';
import { installFakeGh, passingScenario, POLICY_COVERAGE, PR, REPOSITORY, REPOSITORY_ID } from './helpers/publication-merge-fake-gh';

const tempDirs: string[] = [];
const admissions = new Map<string, ReturnType<typeof seedReviewAdmissionFixture>>();
function authorityFor(root: string) {
  const fixture = admissions.get(root);
  if (!fixture) throw new Error('missing explicit test admission');
  return fixture.source;
}
function cloneAdmissionFixture(
  saved: ReturnType<typeof seedReviewAdmissionFixture>,
): ReturnType<typeof seedReviewAdmissionFixture> {
  const issue = structuredClone(saved.issue);
  const admission = structuredClone(saved.admission);
  const policy = structuredClone(saved.policy);
  const issuePath = `repos${new URL(issue.html_url).pathname}`;
  const savedRunner = saved.source.runner!;
  const runner: typeof saved.source.runner = (args, options) =>
    args.includes(issuePath) ? { stdout: JSON.stringify(issue) } : savedRunner(args, options);
  const source = { ...saved.source, issuePolicy: policy, runner };
  return { source, admission, directory: saved.directory, grant: saved.grant, issue, policy };
}
// Explicit separate upstream decision fixture. This is not authentication proof.
function recordFixtureUserWaiverGrant(args: Parameters<typeof recordUserWaiverGrant>[0]) {
  const active = observeActiveReviewAdmission(args.authority), admission = active.admission;
  return recordUserWaiverGrant({ ...args, authorization: {
    protocol: 1, kind: 'repo-harness-upstream-waiver-authorization', action: 'human-approved-user-waiver',
    authorization_ref: 'fixture-separate-human-decision', bot_id: 'fixture-control-bot',
    repository_root: realpathSync(args.root), repository_id: admission.repository_id,
    issue_id: admission.issue_id, campaign_id: admission.campaign_id,
    campaign_sha256: admission.campaign_sha256, admission_sha256: admission.admission_sha256,
    grant_sha256: active.grant_sha256, goal_sha256: admission.goal.revision,
    actor: admission.actor_id, summary: args.summary, expires_at: Date.now() + 3_600_000,
  } });
}
const fixturePlan = { protocol: 1 as const, checks: [{ id: 'feature-content', kind: 'command' as const,
  command: "test \"$(wc -l < feature.txt | tr -d ' ')\" = 1 && LC_ALL=C grep -qx '[a-z][a-z 0-9]*' feature.txt",
  cwd: '.', phase: 'verification' as const, cost: 'normal' as const, evidence_policy: 'current_exact' as const,
  necessity: 'Validate the tracked candidate file.', inputs: { env: [] } }] };
function approveFixture(root: string, home: string, options: Parameters<typeof seedReviewAdmissionFixture>[2] = {}) {
  const fixture = seedReviewAdmissionFixture(root, home, { reviewer: 'Claude', userWaiver: 'allowed', actor: 'kito',
    plan: fixturePlan, oracles: [], allowedPaths: ['feature.txt', 'plans/', 'tasks/', '.ai/harness/policy.json'], ...options });
  admissions.set(root, fixture);
  return fixture;
}

type ExpectedContextField = 'admission_sha256' | 'goal_sha256' | 'subject_sha256' | 'verification_evidence_sha256' | 'target_revision';
async function assertStaleExpectedContextRejected(fields: readonly ExpectedContextField[]) {
  const { root, home, receipt } = await acceptedFixture();
  const before = readFileSync(acceptanceReceiptPath(root, home), 'utf8');
  const expected = {
    admission_sha256: receipt.admission_sha256, goal_sha256: receipt.goal_sha256,
    subject_sha256: receipt.subject_sha256, verification_evidence_sha256: receipt.verification_evidence_sha256,
    target_revision: receipt.target_revision,
  };
  const baseInput = { root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json', disposition: 'external_pass' as const,
    reviewer: 'Claude', source: 'generic-review', actor: null,
    summary: 'Real provider opinion for a different context', findings: [] };
  // Repository, admission and verification evidence stay unchanged across these rejected calls.
  const reviewResult = await fixtureReviewResult(baseInput);
  for (const field of fields) {
    await expect(recordFixtureAcceptance({ ...baseInput, reviewResult, expectedContext: { ...expected, [field]: 'stale' } }))
      .rejects.toThrow(`reviewed acceptance context is stale: ${field}`);
    expect(readFileSync(acceptanceReceiptPath(root, home), 'utf8')).toBe(before);
  }
}

test('provider expected-context fence rejects stale admission and goal identities without overwriting acceptance', async () => {
  await assertStaleExpectedContextRejected(['admission_sha256', 'goal_sha256']);
});

test('provider expected-context fence rejects stale subject, verification and target identities without overwriting acceptance', async () => {
  await assertStaleExpectedContextRejected(['subject_sha256', 'verification_evidence_sha256', 'target_revision']);
});

test('model family ignores routing providers and the relation fails closed', () => {
  expect(['magpie/anthropic/claude-opus-5-5', 'cursor/deepseek-v41-flash-1017', 'deepseek-v41-flash-1017', 'GPT-6.1-Sol', 'o3-mini', 'fable', 'magpie/zcode/GLM-5.3', 'fixture/unlisted']
    .map(modelFamily)).toEqual(['anthropic', 'deepseek', 'deepseek', 'openai', 'openai', 'anthropic', 'zhipu', null]);
  expect(modelRelation(['gpt-6.1-sol'], 'gpt-6-astra')).toBe('same-family');
  expect(modelRelation(['magpie/anthropic/claude-opus-5-5'], 'claude-sonnet-5')).toBe('same-family');
  expect(modelRelation(['gpt-6.1-sol', 'deepseek-v41'], 'anthropic/claude-opus-5-5')).toBe('different-family');
  // One known shared family is enough to deny; one unknown family cannot prove a difference.
  expect(modelRelation(['fixture/unlisted', 'claude-opus-5-5'], 'claude-sonnet-5')).toBe('same-family');
  expect(modelRelation(['fixture/unlisted', 'gpt-6.1-sol'], 'claude-sonnet-5')).toBe('unknown');
  expect(modelRelation(['gpt-6.1-sol'], 'fixture/unlisted')).toBe('unknown');
  expect(modelRelation(['gpt-6.1-sol'], null)).toBe('unknown');
  expect(modelRelation(null, 'claude-sonnet-5')).toBe('unknown');
  expect(modelRelation([], 'claude-sonnet-5')).toBe('unknown');
});

test('generic review Receipt is launcher-independent and omits launcher fields', async () => {
  const { root, home } = makeFixture();
  const input = { root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json', disposition: 'external_pass' as const,
    reviewer: 'Claude', source: 'generic-review', actor: null, author: null,
    summary: '[fixture opinion] candidate accepted; no real model verdict', findings: [],
    now: () => new Date('2026-10-02T00:00:00.000Z') };
  const reviewResult = await fixtureReviewResult(input);
  const bytes: string[] = [];
  for (const launcher of ['herdr', 'headless']) {
    // launcher is a test diagnostic only, never passed to the production authority.
    const receipt = await recordAcceptance({ ...input, reviewResult });
    const verified = await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home });
    expect(verified, `fixture caller: ${launcher}`).toEqual(receipt);
    bytes.push(readFileSync(acceptanceReceiptPath(root, home), 'utf8'));
  }
  expect(bytes[0]).toBe(bytes[1]);
  const valid = JSON.parse(bytes[0]!);
  for (const field of ['pane_id','herdr_session','pid','process_proof','host_launch_mode','provider_log_path']) expect(Object.hasOwn(valid,field)).toBe(false);
});

test('generic review Receipt rejects tampered request, context, harness, role and model bindings', async () => {
  const { root, home } = await acceptedFixture();
  const valid = JSON.parse(readFileSync(acceptanceReceiptPath(root, home), 'utf8'));
  const mutations = { request_id: 'other-request', context_sha256: `sha256:${'a'.repeat(64)}`,
    actual_harness: 'codex', actual_role: 'fast-worker', actual_model: 'other-model' };
  for (const [field, value] of Object.entries(mutations)) {
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, [field]: value }));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
      .rejects.toThrow(`AcceptanceReceipt generic-review ${field} mismatch`);
  }
});

test('generic review Receipt rejects missing or tampered Result records and invalid actual_model values', async () => {
  const { root, home } = await acceptedFixture();
  const receiptBytes = readFileSync(acceptanceReceiptPath(root, home), 'utf8');
  const valid = JSON.parse(receiptBytes);
  writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, result_sha256: `sha256:${'b'.repeat(64)}` }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
    .rejects.toThrow('generic-review result record is missing');
  writeFileSync(acceptanceReceiptPath(root, home), receiptBytes);
  const resultPath = reviewResultPath(root, home, valid.result_sha256);
  const resultBytes = readFileSync(resultPath);
  const storedResult = JSON.parse(resultBytes.toString('utf8'));
  writeFileSync(resultPath, JSON.stringify({ ...storedResult, request_id: 'wrong-result' }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
    .rejects.toThrow('AcceptanceReceipt generic-review result_sha256 mismatch');
  writeFileSync(resultPath, resultBytes);
  // Null is a valid unobserved model, so a null tamper fails the Result join.
  writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, actual_model: null }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
    .rejects.toThrow('AcceptanceReceipt generic-review actual_model mismatch');
  writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, actual_model: '' }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
    .rejects.toThrow('actual_model is invalid');
});

test('generic review Receipt rejects invalid author-model bindings, protocol versions and retired sources', async () => {
  const { root, home } = await acceptedFixture();
  const receiptBytes = readFileSync(acceptanceReceiptPath(root, home), 'utf8');
  const valid = JSON.parse(receiptBytes);
  expect([valid.author_session_binding_sha256, valid.author_actual_models, valid.model_relation]).toEqual([null, null, 'unknown']);
  for (const [patch, error] of [
    [{ model_relation: 'different-family' }, 'model_relation must be unknown without both models'],
    [{ model_relation: null }, 'model_relation is invalid'],
    [{ author_actual_models: ['gpt-6.1-sol'] }, 'author_actual_models requires an author session binding'],
    [{ author_session_binding_sha256: 'not-a-digest' }, 'author_session_binding_sha256 is invalid'],
    [{ author_session_binding_sha256: `sha256:${'c'.repeat(64)}`, author_actual_models: ['b', 'a'] }, 'author_actual_models must be sorted unique model strings'],
  ] as const) {
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, ...patch }));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow(error);
  }
  writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, protocol: 3 }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('AcceptanceReceipt kind/protocol is invalid');
  writeFileSync(acceptanceReceiptPath(root, home), receiptBytes);
  const input = { root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json', disposition: 'external_pass' as const,
    reviewer: 'Claude', source: 'generic-review', actor: null, author: null,
    summary: '[fixture opinion] candidate accepted; no real model verdict', findings: [],
    now: () => new Date('2026-10-02T00:00:00.000Z') };
  const reviewResult = await fixtureReviewResult(input);
  for (const source of ['claude-review', 'codex-review']) {
    await expect(recordAcceptance({ ...input, reviewResult, source })).rejects.toThrow('approved reviewer policy');
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...valid, source }));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('AcceptanceReceipt source is invalid');
  }
  writeFileSync(acceptanceReceiptPath(root, home), receiptBytes);
});

test('a reject acceptance needs a P0 or P1 finding; a P2 is a follow-up, not a reject reason', async () => {
  const { root, home } = makeFixture();
  const input = { root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json', disposition: 'reject' as const,
    reviewer: 'Claude', source: 'generic-review', actor: null, author: null,
    summary: '[fixture opinion] candidate refused', now: () => new Date('2026-10-02T00:00:00.000Z') };
  // Repository, admission and verification evidence stay unchanged across all three calls.
  const baseReviewResult = await fixtureReviewResult({ ...input, findings: [] });
  // No finding at all, and a P2-only finding, both refuse: neither blocks a merge (#2936).
  for (const findings of [[], [{ severity: 'P2' as const, message: '[fixture opinion] small defect' }]]) {
    await expect(recordAcceptance({ ...input, findings, reviewResult: { ...baseReviewResult, findings } }))
      .rejects.toThrow('reject requires at least one P0 or P1 finding');
  }
  // One P1 finding records the reject.
  const findings = [{ severity: 'P1' as const, message: '[fixture opinion] wrong boundary' }];
  const receipt = await recordAcceptance({ ...input, findings, reviewResult: { ...baseReviewResult, findings } });
  expect(receipt.disposition).toBe('reject');
  expect(receipt.findings).toEqual(findings);
}, 60_000);

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  admissions.clear();
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function commit(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-m', message);
}

function contract(waiver: 'allowed' | 'forbidden' = 'allowed'): string {
  return [
    '# Task Contract: demo',
    '',
    '> **Status**: Active',
    '> **Plan**: plans/plan-demo.md',
    '> **Owner**: kito',
    '',
    '## Allowed Paths', '', '```yaml', 'allowed_paths:', '  - feature.txt', '  - plans/', '  - tasks/', '  - .ai/harness/policy.json', '```', '',
    '## Acceptance Policy',
    '',
    '```json',
    `{"protocol":1,"reviewer":"Claude","user_waiver":"${waiver}"}`,
    '```',
    '',
    '## Change Assessment',
    '',
    '```json',
    '{"protocol":1,"oracles":[]}',
    '```',
    '',
    '## Verification Plan',
    '',
    '```json',
    JSON.stringify({protocol:1,checks:[{id:'feature-content',kind:'command',command:"test \"$(wc -l < feature.txt | tr -d ' ')\" = 1 && LC_ALL=C grep -qx '[a-z][a-z 0-9]*' feature.txt",cwd:'.',phase:'verification',cost:'normal',evidence_policy:'current_exact',necessity:'Validate the tracked candidate file.',inputs:{env:[]}}]}),
    '```',
    '',
  ].join('\n');
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function changeAssessmentEnvelope(assessment: unknown, selection_packet: unknown): Record<string, unknown> {
  const basis = {
    schema: 'repo-harness-change-assessment-evidence.v1',
    status: 'pass',
    assessment,
    selection_packet,
  };
  return {
    ...basis,
    evidence_sha256: `sha256:${createHash('sha256').update(stableJson(basis)).digest('hex')}`,
  };
}

function replaceChangeAssessment(root: string, next: Record<string, unknown>): void {
  writeFileSync(join(root, '.ai/harness/checks/change-assessment.latest.json'), JSON.stringify(next, null, 2) + '\n');
}

function writePassingChecks(root: string): void {
  const subject = buildReviewSubject(root, { targetRef: 'main' });
  expect(subject.status).toBe('ok');
  const report = executeAdmittedVerification({ repoRoot: root, authority: authorityFor(root), reportFile: '.ai/harness/runs/acceptance.report.json' });
  expect(report.passed).toBe(true);
  const prepared = prepareChangeAssessment({ repoRoot: root, authority: authorityFor(root) });
  replaceChangeAssessment(root, changeAssessmentEnvelope(prepared.assessment, prepared.packet));
}

function buildBaseFixture(
  waiver: 'allowed' | 'forbidden' = 'allowed',
  options: { readonly coverage?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-acceptance-repo-'));
  const home = mkdtempSync(join(tmpdir(), 'repo-harness-acceptance-home-'));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Acceptance Test');
  git(root, 'config', 'user.email', 'acceptance@test.local');
  mkdirSync(join(root, '.ai', 'harness', 'checks'), { recursive: true });
  mkdirSync(join(root, '.ai', 'harness', 'runs'), { recursive: true });
  mkdirSync(join(root, 'plans'), { recursive: true });
  mkdirSync(join(root, 'tasks', 'contracts'), { recursive: true });
  mkdirSync(join(root, 'tasks', 'reviews'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.ai/harness/checks/\n.ai/harness/runs/\n.ai/harness/evidence/\n');
  writeFileSync(join(root, '.ai', 'harness', 'policy.json'), `${JSON.stringify({
    worktree_strategy: { review_base: 'main' },
    merge_gate: { enabled: true, rule: 'fixture' },
    ...(options.coverage ? { publication: { required_check_coverage: {
      protected_paths: ['api-surface/**'], required_checks: ['Required / CI', 'build, typecheck, test (matrix)'],
    } } } : {}),
  }, null, 2)}\n`);
  writeFileSync(join(root, 'base.txt'), 'base\n');
  commit(root, 'base');
  git(root, 'checkout', '-b', 'codex/demo');
  writeFileSync(join(root, 'feature.txt'), 'candidate\n');
  writeFileSync(join(root, 'plans', 'plan-demo.md'), '# Plan: demo\n\n> **Status**: Executing\n');
  writeFileSync(join(root, 'tasks', 'contracts', 'demo.contract.md'), contract(waiver));
  writeFileSync(join(root, 'tasks', 'reviews', 'demo.review.md'), '# Review\n\n> **Recommendation**: pass\n');
  commit(root, 'candidate');
  const admissionFixture = approveFixture(root, home, { userWaiver: waiver });
  writePassingChecks(root);
  return { root, home, admissionFixture };
}

const baseFixtureTemplate = fixtureTemplate(
  (waiver: 'allowed' | 'forbidden', coverage: boolean) => buildBaseFixture(waiver, { coverage }),
  fixture => [fixture.root, fixture.home],
);
const codexProtocol2FixtureTemplate = fixtureTemplate(() => {
  const base = buildBaseFixture('allowed', {});
  const contractPath = join(base.root, 'tasks', 'contracts', 'demo.contract.md');
  writeFileSync(contractPath, contract().replace(
    '{"protocol":1,"reviewer":"Claude","user_waiver":"allowed"}',
    '{"protocol":2,"reviewer":"Codex","source":"generic-review","user_waiver":"allowed"}',
  ));
  commit(base.root, 'freeze Codex acceptance policy');
  const admissionFixture = approveFixture(base.root, base.home, { reviewer: 'Codex' });
  writePassingChecks(base.root);
  return { root: base.root, home: base.home, admissionFixture };
}, fixture => [fixture.root, fixture.home]);
const acceptedFixtureTemplate = fixtureTemplate(async () => {
  const base = buildBaseFixture('allowed', {});
  const receipt = await externalPass(base.root, base.home);
  return { ...base, receipt };
});
const waivedFixtureTemplate = fixtureTemplate(async () => {
  const base = buildBaseFixture('allowed', {});
  const grant = recordFixtureUserWaiverGrant({
    root: base.root, authority: authorityFor(base.root), authorityHome: base.home,
    actor: 'kito', summary: 'one bounded owner decision',
  });
  const receipt = await recordUserWaiverAcceptance({
    root: base.root, authority: authorityFor(base.root), authorityHome: base.home,
    verification: '.ai/harness/runs/acceptance.report.json',
  });
  return { ...base, grant, receipt };
});
afterAll(() => {
  baseFixtureTemplate.dispose();
  codexProtocol2FixtureTemplate.dispose();
  acceptedFixtureTemplate.dispose();
  waivedFixtureTemplate.dispose();
});

function makeFixture(
  waiver: 'allowed' | 'forbidden' = 'allowed',
  options: { readonly coverage?: boolean } = {},
) {
  const { admissionFixture, ...fixture } = baseFixtureTemplate.materialize(waiver, Boolean(options.coverage));
  tempDirs.push(fixture.root, fixture.home);
  admissions.set(fixture.root, cloneAdmissionFixture(admissionFixture));
  return fixture;
}

function codexProtocol2Fixture() {
  const { admissionFixture, ...fixture } = codexProtocol2FixtureTemplate.materialize();
  tempDirs.push(fixture.root, fixture.home);
  admissions.set(fixture.root, cloneAdmissionFixture(admissionFixture));
  return fixture;
}

async function acceptedFixture() {
  const { admissionFixture, receipt, ...fixture } = await acceptedFixtureTemplate.materialize();
  tempDirs.push(fixture.root, fixture.home);
  admissions.set(fixture.root, cloneAdmissionFixture(admissionFixture));
  return { ...fixture, receipt: structuredClone(receipt) };
}

async function waivedFixture() {
  const { admissionFixture, grant, receipt, ...fixture } = await waivedFixtureTemplate.materialize();
  tempDirs.push(fixture.root, fixture.home);
  admissions.set(fixture.root, cloneAdmissionFixture(admissionFixture));
  return { ...fixture, grant: structuredClone(grant), receipt: structuredClone(receipt) };
}

async function externalPass(root: string, home: string) {
  return recordFixtureAcceptance({
    root, authority: authorityFor(root),
    authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json',
    disposition: 'external_pass',
    reviewer: 'Claude',
    source: 'generic-review',
    actor: null,
    summary: 'candidate accepted',
    findings: [],
  });
}

async function verifyReceiptAfterWriteFault(fault: 'observation' | 'writer exit') {
  const { root, home, receipt: prior } = await acceptedFixture();
  const fixture = admissions.get(root)!;
  const receiptPath = acceptanceReceiptPath(root, home);
  const observationDirectory = join(dirname(receiptPath), 'acceptance-observations');
  const [priorObservation] = readdirSync(observationDirectory);
  const observationPath = join(observationDirectory, priorObservation!);
  const receiptBytes = readFileSync(receiptPath);
  const observationBytes = readFileSync(observationPath);
  const repositoryPath = `repos${new URL(fixture.issue.html_url).pathname.split('/issues/')[0]}`;
  const issuePath = `${repositoryPath}/issues/${fixture.issue.number}`;
  const providerReplies = Object.fromEntries([repositoryPath, issuePath].map(path => [path,
    fixture.source.runner!([path], { timeout_ms: 1000, max_buffer: 65536 }),
  ]));
  const input = { root, authorityHome: home, authority: authorityFor(root) };
  const child = (body: string) => run(process.execPath, ['--no-env-file', '-e', `
    import * as fs from 'fs';
    import { basename, dirname } from 'path';
    import { spyOn } from 'bun:test';
    import { recordAcceptance, verifyAcceptance } from ${JSON.stringify(resolve(import.meta.dir, '../src/effects/review/acceptance-receipt.ts'))};
    const input = ${JSON.stringify(input)};
    const replies = ${JSON.stringify(providerReplies)};
    input.authority.runner = args => replies[args[3]];
    ${body}
  `], root, { HOME: home, USERPROFILE: home, REPO_HARNESS_HOME: home });
  const verify = () => {
    const result = child('console.log(JSON.stringify(await verifyAcceptance(input)));');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(prior);
  };
  verify();

  const second = { ...input, author: null, verification: prior.verification_file,
    disposition: 'external_pass' as const, reviewer: 'Claude', source: 'generic-review', actor: null,
    summary: 'a second review of the same subject', findings: [] };
  const reviewResult = { ...await fixtureReviewResult(second), request_id: 'second-request' };
  const writer = child(`
    const { request_id, verdict } = ${JSON.stringify(reviewResult)};
    const gate = ${JSON.stringify(dirname(receiptPath))};
    const fault = ${JSON.stringify(fault)};
    let injected = false;
    for (const method of ['renameSync', 'linkSync']) {
      const publish = fs[method];
      spyOn(fs, method).mockImplementation((source, target) => {
        if (fault === 'observation' && !injected && dirname(target) === ${JSON.stringify(observationDirectory)}) {
          injected = true;
          throw Object.assign(new Error('injected observation I/O failure'), { code: 'EIO' });
        }
        publish(source, target);
        if (fault === 'writer exit' && target.startsWith(gate) && basename(target).endsWith('.json')) {
          const written = JSON.parse(fs.readFileSync(target, 'utf8'));
          if (written.request_id === request_id && written.verdict === verdict) process.exit(73);
        }
      });
    }
    try {
      await recordAcceptance({ ...${JSON.stringify(second)}, authority: input.authority, reviewResult: ${JSON.stringify(reviewResult)} });
    } catch (error) {
      if (injected && error.code === 'EIO') process.exit(74);
      throw error;
    }
    throw new Error('writer completed without reaching the fault');
  `);
  expect(writer.status, writer.stderr).toBe(fault === 'observation' ? 74 : 73);
  expect(readFileSync(receiptPath)).toEqual(receiptBytes);
  expect(readFileSync(observationPath)).toEqual(observationBytes);
  verify();
}

test('acceptance write fault at observation publication leaves the prior receipt verifiable', async () => {
  await verifyReceiptAfterWriteFault('observation');
}, 60_000);

test('acceptance write fault that exits after Result publication leaves the prior receipt verifiable', async () => {
  await verifyReceiptAfterWriteFault('writer exit');
}, 60_000);

describe('AcceptanceReceipt', () => {
  test('strictly parses the contract-frozen reviewer and waiver policy', () => {
    expect(parseAcceptancePolicy(contract())).toEqual({ protocol: 1, reviewer: 'Claude', user_waiver: 'allowed' });
    expect(parseAcceptancePolicy(contract().replace(
      '{"protocol":1,"reviewer":"Claude","user_waiver":"allowed"}',
      '{"protocol":2,"reviewer":"Codex","source":"generic-review","user_waiver":"allowed"}',
    ))).toEqual({ protocol: 2, reviewer: 'Codex', source: 'generic-review', user_waiver: 'allowed' });
    expect(() => parseAcceptancePolicy(contract().replace('"allowed"', '"maybe"'))).toThrow('user_waiver');
    expect(() => parseAcceptancePolicy(contract().replace(
      '{"protocol":1,"reviewer":"Claude","user_waiver":"allowed"}',
      '{"protocol":2,"reviewer":"Codex","source":"codex-plugin","user_waiver":"allowed"}',
    ))).toThrow('source must be generic-review');
  });

  test('canonical JSON sorts keys by Unicode code point', () => {
    // UTF-16 puts the surrogate pair (0xD800) first; code point order puts U+E000 before U+10000.
    expect(canonicalize({ '\u{10000}': 2, '\uE000': 1 })).toBe('{"\uE000":1,"\u{10000}":2}');
    // Lone surrogates sort by value; a UTF-8 encoder would make both U+FFFD and tie them.
    expect(canonicalize({ '\uE000': 3, '\uDFFF': 2, '\uD800': 1 })).toBe(canonicalize({ '\uD800': 1, '\uDFFF': 2, '\uE000': 3 }));
    expect(Object.keys(JSON.parse(canonicalize({ '\uE000': 3, '\uDFFF': 2, '\uD800': 1 })))).toEqual(['\uD800', '\uDFFF', '\uE000']);
  });

  test('protocol 2 rejects retired claude-review label for Codex', async () => {
    const { root, home } = codexProtocol2Fixture();
    await expect(recordFixtureAcceptance({
      root, authority: authorityFor(root),
      authorityHome: home,
      verification: '.ai/harness/runs/acceptance.report.json',
      disposition: 'external_pass',
      reviewer: 'Codex',
      source: 'claude-review',
      actor: null,
      summary: 'wrong transport',
      findings: [],
    })).rejects.toThrow('approved reviewer policy');
    expect(existsSync(acceptanceReceiptPath(root, home))).toBe(false);
  }, 30_000);

  test('protocol 2 binds Codex review to generic domain source and rejects retired codex-plugin label', async () => {
    const { root, home } = codexProtocol2Fixture();
    const receipt = await recordFixtureAcceptance({
      root, authority: authorityFor(root),
      authorityHome: home,
      verification: '.ai/harness/runs/acceptance.report.json',
      disposition: 'external_pass',
      reviewer: 'Codex',
      source: 'generic-review',
      actor: null,
      summary: 'Codex review passed',
      findings: [],
    });
    expect(receipt).toMatchObject({ reviewer: 'Codex', source: 'generic-review', expected_reviewer: 'Codex' });
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).source).toBe('generic-review');
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...receipt, source: 'codex-plugin' }));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('source is invalid');
  }, 30_000);

  test('review projections preserve semantic subject but require fresh full-tree execution', async () => {
    const { root, home, receipt } = await acceptedFixture();
    const reviewPath = join(root, 'tasks', 'reviews', 'demo.review.md');
    writeFileSync(reviewPath, [
      '# Review',
      '',
      '## Acceptance Receipt Projection',
      '',
      '> **Disposition**: unavailable',
      '',
      '## Summary',
      '',
      '- pending',
      '',
    ].join('\n'));
    projectAcceptance(reviewPath, receipt);
    projectAcceptance(reviewPath, receipt);
    const projection = readFileSync(reviewPath, 'utf-8');
    expect(projection.match(/^## Acceptance Receipt Projection$/gm)).toHaveLength(1);
    expect(projection).not.toContain('> **Disposition**: unavailable');
    expect(projection).toContain('> **Model Relation**: unknown');
    expect(projection).toContain('## Summary\n\n- pending');
    // Operational review paths (tasks/reviews/*) are excluded from the verification snapshot.
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).resolves.toBeDefined();

    writeFileSync(join(root, 'feature.txt'), 'semantic change\n');
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('semantic subject is stale');
  }, 30_000);

  test('projection overwrites review-binding headers from the receipt for every disposition', async () => {
    const { root, home, receipt } = await acceptedFixture();
    const reviewPath = join(root, 'tasks', 'reviews', 'demo.review.md');
    const header = (status: string, recommendation: string, subject: string, target: string): string => [
      '# Task Review: demo',
      '',
      `> **Status**: ${status}`,
      '> **Contract**: tasks/contracts/demo.contract.md',
      `> **Recommendation**: ${recommendation}`,
      '> **Review Rubric Version**: 2',
      `> **Reviewed Subject SHA256**: ${subject}`,
      '> **Reviewed Subject Scope**: normalized-final-content',
      `> **Reviewed Target Revision**: ${target}`,
      '',
      '## Human Review Card',
      '',
      '- Verdict: pending',
      '',
    ].join('\n');

    writeFileSync(reviewPath, header('Pending', 'fail', 'pending', 'pending'));
    projectAcceptance(reviewPath, receipt);
    const synced = readFileSync(reviewPath, 'utf-8');
    expect(synced).toContain('> **Status**: Accepted');
    expect(synced).toContain('> **Recommendation**: pass');
    expect(synced).toContain(`> **Reviewed Subject SHA256**: ${receipt.subject_sha256}`);
    expect(synced).toContain(`> **Reviewed Target Revision**: ${receipt.target_revision}`);
    expect(synced).not.toMatch(/^> \*\*Reviewed (?:Subject SHA256|Target Revision)\*\*: pending$/m);

    // The projected receipt section and the synced header now agree field by field.
    const headerBlock = synced.slice(0, synced.indexOf('## Human Review Card'));
    const projectionBlock = synced.slice(synced.indexOf('## Acceptance Receipt Projection'));
    for (const field of ['Reviewed Subject SHA256', 'Reviewed Subject Scope', 'Reviewed Target Revision']) {
      const read = (text: string): string | undefined =>
        text.match(new RegExp(`^> \\*\\*${field}\\*\\*: (.+)$`, 'm'))?.[1];
      expect(read(headerBlock)).toBe(read(projectionBlock));
    }

    projectAcceptance(reviewPath, receipt);
    const reprojected = readFileSync(reviewPath, 'utf-8');
    expect(reprojected.slice(0, reprojected.indexOf('## Human Review Card'))).toBe(headerBlock);

    // An authored value that disagrees with the receipt is stale, not a second
    // opinion: the receipt owns all four fields and overwrites them.
    writeFileSync(reviewPath, header('Reviewed', 'pass', 'sha256:authored', 'authored-rev'));
    projectAcceptance(reviewPath, receipt);
    const overwritten = readFileSync(reviewPath, 'utf-8');
    expect(overwritten).toContain('> **Status**: Accepted');
    expect(overwritten).toContain(`> **Reviewed Subject SHA256**: ${receipt.subject_sha256}`);
    expect(overwritten).toContain(`> **Reviewed Target Revision**: ${receipt.target_revision}`);
    expect(overwritten).not.toContain('sha256:authored');
    expect(overwritten).not.toContain('authored-rev');

    // `projectAcceptance` is a pure projection of the receipt it is handed, so
    // varying the disposition alone is enough to pin the Status/Recommendation
    // mapping for all three.
    for (const [disposition, status, recommendation] of [
      ['external_pass', 'Accepted', 'pass'],
      ['user_waiver', 'Accepted', 'pass'],
      ['reject', 'Pending', 'fail'],
    ] as const) {
      writeFileSync(reviewPath, header('Reviewed', 'pass', 'sha256:authored', 'authored-rev'));
      projectAcceptance(reviewPath, { ...receipt, disposition });
      const projected = readFileSync(reviewPath, 'utf-8');
      expect(projected).toContain(`> **Status**: ${status}`);
      expect(projected).toContain(`> **Recommendation**: ${recommendation}`);
      expect(projected).toContain(`> **Reviewed Subject SHA256**: ${receipt.subject_sha256}`);
      expect(projected).toContain(`> **Reviewed Target Revision**: ${receipt.target_revision}`);
    }
  }, 30_000);

  test('rejects a self-consistent forged Change Assessment and accepts once real checks are restored', async () => {
    const { root, home } = makeFixture();
    const subject = buildReviewSubject(root, { targetRef: 'main' });
    expect(subject.status).toBe('ok');
    const forgedAssessment = assessChange({
      subject,
      workflowProfile: 'high',
      strictCategories: [],
      patternNoveltyPaths: [],
      declaredOracles: [],
    });
    if (forgedAssessment.status !== 'ready') throw new Error('fixture forged assessment must be ready');
    const actual = JSON.parse(readFileSync(join(root, '.ai/harness/checks/change-assessment.latest.json'), 'utf8')).assessment;
    expect(forgedAssessment.assessment_sha256).not.toBe(actual.assessment_sha256);
    replaceChangeAssessment(root, changeAssessmentEnvelope(forgedAssessment, buildReviewSelectionPacket(forgedAssessment)));
    await expect(externalPass(root, home)).rejects.toThrow('does not match current base assessment');

    writePassingChecks(root);
    const restoredReceipt = await externalPass(root, home);
    expect(restoredReceipt.disposition).toBe('external_pass');
  }, 30_000);

  test('invalidates a receipt when a disagreement overlay changes canonical evidence', async () => {
    const { root, home, receipt: baseReceipt } = await acceptedFixture();
    const checks = JSON.parse(readFileSync(join(root, '.ai/harness/checks/change-assessment.latest.json'), 'utf-8')) as {
      assessment: unknown; selection_packet: Parameters<typeof applyReviewerDisagreement>[0];
    };
    const overlay = applyReviewerDisagreement(checks.selection_packet, {
      review_subject_sha256: baseReceipt.subject_sha256,
      target_revision: baseReceipt.target_revision,
      paths: ['feature.txt'],
      summary: 'independent reviewer requires targeted human review',
    });
    replaceChangeAssessment(root, changeAssessmentEnvelope(checks.assessment, overlay));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('verification evidence is stale');
    const overlayReceipt = await externalPass(root, home);
    expect(overlayReceipt.verification_evidence_sha256).not.toBe(baseReceipt.verification_evidence_sha256);
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).verification_evidence_sha256)
      .toBe(overlayReceipt.verification_evidence_sha256);
  }, 30_000);

  test('typed user waiver stays distinct from external pass and obeys the approved policy', async () => {
    const allowed = makeFixture('allowed');
    expect(() => recordFixtureUserWaiverGrant({ root: allowed.root, authorityHome: allowed.home, authority: authorityFor(allowed.root),
      actor: 'unapproved-actor', summary: 'attempted waiver' })).toThrow('approved actor');
    const grant = recordFixtureUserWaiverGrant({
      root: allowed.root, authority: authorityFor(allowed.root),
      authorityHome: allowed.home,
      actor: 'kito',
      summary: 'owner accepted the bounded contract risk',
    });
    const receipt = await recordUserWaiverAcceptance({
      root: allowed.root, authority: authorityFor(allowed.root),
      authorityHome: allowed.home,
      verification: '.ai/harness/runs/acceptance.report.json',
    });
    expect(grant.scope).toBe('admission-authority');
    expect(receipt.disposition).toBe('user_waiver');
    expect(receipt.protocol).toBe(4);
    expect([receipt.author_session_binding_sha256, receipt.author_actual_models, receipt.model_relation]).toEqual([null, null, null]);
    expect(receipt.waiver_grant_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await verifyAcceptance({ root: allowed.root, authority: authorityFor(allowed.root), authorityHome: allowed.home })).disposition).not.toBe('external_pass');
    await expect(recordFixtureAcceptance({
      root: allowed.root, authority: authorityFor(allowed.root),
      authorityHome: allowed.home,
      verification: '.ai/harness/runs/acceptance.report.json',
      disposition: 'user_waiver',
      reviewer: 'User',
      source: 'user-waiver',
      actor: 'kito',
      summary: 'direct fallback attempt',
      findings: [],
    })).rejects.toThrow('must be materialized from a valid UserWaiverGrant');

    const forbidden = makeFixture('forbidden');
    expect(() => recordFixtureUserWaiverGrant({
      root: forbidden.root, authority: authorityFor(forbidden.root),
      authorityHome: forbidden.home,
      actor: 'kito',
      summary: 'attempted waiver',
    })).toThrow('forbids user waiver');
  }, 30_000);

  test('reuses one owner grant after semantic correction while every receipt stays exact', async () => {
    const { root, home, grant, receipt: first } = await waivedFixture();

    writeFileSync(join(root, 'feature.txt'), 'corrective semantic change\n');
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('semantic subject is stale');
    await expect(recordUserWaiverAcceptance({
      root, authority: authorityFor(root),
      authorityHome: home,
      verification: '.ai/harness/runs/acceptance.report.json',
    })).rejects.toThrow('verification evidence is stale');

    writePassingChecks(root);
    const second = await recordUserWaiverAcceptance({
      root, authority: authorityFor(root),
      authorityHome: home,
      verification: '.ai/harness/runs/acceptance.report.json',
    });
    expect(second.subject_sha256).not.toBe(first.subject_sha256);
    expect(second.waiver_grant_sha256).toBe(first.waiver_grant_sha256);
    expect((verifyUserWaiverGrant({ root, authority: authorityFor(root), authorityHome: home }))).toEqual(grant);
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).subject_sha256).toBe(second.subject_sha256);
  }, 30_000);

  test('replaced admission or changed issue goal invalidates the separate waiver grant', () => {
    const changed = makeFixture();
    recordFixtureUserWaiverGrant({ root: changed.root, authorityHome: changed.home, authority: authorityFor(changed.root), actor: 'kito', summary: 'bounded decision' });
    approveFixture(changed.root, changed.home, { allowedPaths: ['feature.txt'] });
    expect(() => verifyUserWaiverGrant({ root: changed.root, authorityHome: changed.home, authority: authorityFor(changed.root) })).toThrow('authority is stale');
    const goalChanged = makeFixture();
    recordFixtureUserWaiverGrant({ root: goalChanged.root, authorityHome: goalChanged.home, authority: authorityFor(goalChanged.root), actor: 'kito', summary: 'bounded decision' });
    admissions.get(goalChanged.root)!.issue.body = 'Changed approved goal';
    expect(() => verifyUserWaiverGrant({ root: goalChanged.root, authorityHome: goalChanged.home, authority: authorityFor(goalChanged.root) })).toThrow('goal_or_actor_changed');
  }, 30_000);

  test('revocation invalidates a user-waiver receipt', async () => {
    const { root, home } = await waivedFixture();
    revokeUserWaiverGrant({ root, authorityHome: home });
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).rejects.toThrow('UserWaiverGrant is missing');
  }, 30_000);

  test('external pass never binds a user-waiver grant', async () => {
    const external = makeFixture();
    const externalReceipt = await externalPass(external.root, external.home);
    expect(externalReceipt.waiver_grant_sha256).toBeNull();
  }, 30_000);

  test('archived authoring text cannot replace a revoked protected approval', async () => {
    const { root, home } = await acceptedFixture();
    const fixture = admissions.get(root)!;
    mkdirSync(join(root, 'tasks/archive'), { recursive: true });
    writeFileSync(join(root, 'tasks/archive/demo.md'), readFileSync(join(root, 'tasks/contracts/demo.contract.md')));
    writeFileSync(join(fixture.directory, 'active.json'), JSON.stringify({ protocol: 1, revision: 2, grant_sha256: null }), { mode: 0o600 });
    await expect(verifyAcceptance({ root, authorityHome: home, authority: authorityFor(root) })).rejects.toThrow('revoked_or_replaced');
  }, 30_000);

  test('historical acceptance stays bound to its recorded target through unrelated and overlapping target movement', async () => {
    const { root, home } = await acceptedFixture();
    git(root, 'checkout', 'main');
    writeFileSync(join(root, 'other.txt'), 'unrelated target change\n');
    commit(root, 'advance target without overlap');
    git(root, 'checkout', 'codex/demo');
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).disposition).toBe('external_pass');

    git(root, 'checkout', 'main');
    writeFileSync(join(root, 'feature.txt'), 'target overlap\n');
    commit(root, 'advance target with overlap');
    git(root, 'checkout', 'codex/demo');
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).disposition).toBe('external_pass');
  }, 30_000);



});


test('tampered empty and missing approved plans refuse external and waiver acceptance without publishing proof', async () => {
  for (const kind of ['empty_plan', 'missing_plan']) {
    const { root, home } = makeFixture();
    recordFixtureUserWaiverGrant({ root, authorityHome: home, authority: authorityFor(root), actor: 'kito', summary: 'Waiver still requires execution proof.' });
    const fixture = admissions.get(root)!;
    const path = join(fixture.directory, fixture.grant.slice(7) + '.json');
    const protectedRecord = JSON.parse(readFileSync(path, 'utf8'));
    if (kind === 'empty_plan') protectedRecord.admission.verification_plan.checks = [];
    else delete protectedRecord.admission.verification_plan;
    writeFileSync(path, JSON.stringify(protectedRecord), { mode: 0o600 });
    await expect(externalPass(root, home)).rejects.toThrow('grant_digest');
    await expect(recordUserWaiverAcceptance({ root, authorityHome: home, authority: authorityFor(root), verification: '.ai/harness/runs/acceptance.report.json' })).rejects.toThrow('grant_digest');
    expect(existsSync(acceptanceReceiptPath(root, home))).toBe(false);
    expect(existsSync(dirname(acceptanceVerificationObservationPath(root, home, fixture.grant)))).toBe(false);
  }
}, 30000);

test('semantic admission retains scope refusal', async () => {
  const { root, home } = makeFixture();
  approveFixture(root, home, { allowedPaths: ['outside.txt', 'plans/', 'tasks/'] });
  writePassingChecks(root);
  await expect(externalPass(root, home)).rejects.toThrow('Allowed Paths refuse reviewed path: feature.txt');
  expect(existsSync(acceptanceReceiptPath(root, home))).toBe(false);
}, 30000);

test('synchronous binding inspection rejects missing observations and revoked waivers', async () => {
  const { root, home, receipt } = await waivedFixture();
  const subject = buildReviewSubject(root, { targetRef: 'main' });
  const report = evaluateAdmittedVerification({ repoRoot: root, authority: authorityFor(root) });
  const evidence = inspectAcceptanceEvidence({ root, authority: authorityFor(root), report: materializeVerificationExecutionReport(report), subject, current: true });
  const args = { root, authority: authorityFor(root), authorityHome: home, subject, evidence };
  expect(inspectAcceptanceCurrentBinding(args)).toEqual(receipt);
  const receiptBytes = readFileSync(acceptanceReceiptPath(root, home));
  const receiptDigest = `sha256:${createHash('sha256').update(receiptBytes).digest('hex')}`;
  const observation = acceptanceVerificationObservationPath(root, home, receiptDigest);
  const bytes = readFileSync(observation);
  rmSync(observation);
  expect(() => inspectAcceptanceCurrentBinding(args)).toThrow('Observation is missing or stale');
  writeFileSync(observation, bytes);
  revokeUserWaiverGrant({ root, authorityHome: home });
  expect(() => inspectAcceptanceCurrentBinding(args)).toThrow('UserWaiverGrant');
}, 30000);

test('native report selection refuses retired, absolute, traversing and symlink inputs', async () => {
  const { root, home } = makeFixture();
  for (const verification of [
    '.ai/harness/checks/latest.json', join(root, '.ai/harness/runs/acceptance.report.json'),
    '.ai/harness/runs/../runs/acceptance.report.json', '.ai/harness/runs/sub\\report.json',
  ]) {
    await expect(acceptanceContext({ root, authority: authorityFor(root), verification })).rejects.toThrow('verification_file is unsafe');
  }
  const { symlinkSync } = await import('fs');
  symlinkSync(join(root, '.ai/harness/runs/acceptance.report.json'), join(root, '.ai/harness/runs/link.report.json'));
  await expect(acceptanceContext({ root, authority: authorityFor(root), verification: '.ai/harness/runs/link.report.json' })).rejects.toThrow('non-symlink');
  expect(existsSync(acceptanceReceiptPath(root, home))).toBe(false);
});




test('external acceptance and current inspection survive HEAD-only provenance changes', async () => {
  const { root, home, receipt } = await acceptedFixture();
  const oldHead = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '--allow-empty', '-m', 'provenance only');
  expect(git(root, 'rev-parse', 'HEAD')).not.toBe(oldHead);
  expect(await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).toEqual(receipt);
  const context = await acceptanceContext({ root, authority: authorityFor(root), verification: receipt.verification_file });
  const report = evaluateAdmittedVerification({ repoRoot: root, authority: authorityFor(root) });
  const evidence = inspectAcceptanceEvidence({ root, authority: authorityFor(root), report: materializeVerificationExecutionReport(report), subject: context.subject, current: true });
  expect(evidence.fingerprint).toBe(receipt.verification_evidence_sha256);
  expect(inspectAcceptanceCurrentBinding({ root, authority: authorityFor(root), authorityHome: home, subject: context.subject, evidence })).toEqual(receipt);
});

test('the filled protocol 3 receipt skeleton passes the publish validator', () => {
  const values = { round: 2, subject_sha: 'd'.repeat(40), risk_tier: 'high', harness: 'claude' } as const;
  const skeleton = receiptSkeleton(values);
  expect(skeleton.split('\n')).toHaveLength(1);
  const filled: Record<string, unknown> = {
    '<observed model or null>': null,
    '<PASS or FAIL>': 'FAIL',
    '<different-family, same-family or unknown>': 'unknown',
    '<one paragraph>': 'One blocker, one small defect and one note.',
    '<P1 finding id>': 'F1', '<P2 finding id>': 'F2', '<P3 finding id>': 'N1',
    '<path>': 'src/example.ts', '<integer line number>': 12,
    '<command or input in a default environment>': 'Pass a list with one item to the guard.',
    '<evidence>': 'The guard drops the last item.', '<smallest fix>': 'Use the inclusive bound.',
    '<one-line note>': 'Rename the helper.',
  };
  const receipt = JSON.parse(skeleton, (key, value) => {
    if (key === 'confirmed_fixed') return ['PRRT_fixed'];
    return typeof value === 'string' && Object.hasOwn(filled, value) ? filled[value] : value;
  });
  expect(JSON.stringify(receipt)).not.toContain('<');
  expect(validateReviewPublishReceipt(receipt)).toEqual(receipt);
  expect(() => validateReviewPublishReceipt({ ...receipt, confirmed_fixed: ['51001'] })).toThrow('node ids');
  const cloudSkeleton = receiptSkeleton(values, 'cloud');
  const cloudReceipt = JSON.parse(cloudSkeleton, (key, value) => {
    if (key === 'confirmed_fixed') return ['51001'];
    return typeof value === 'string' && Object.hasOwn(filled, value) ? filled[value] : value;
  });
  expect(JSON.stringify(cloudReceipt)).not.toContain('<');
  expect(validateReviewPublishReceipt(cloudReceipt, 'cloud')).toEqual(cloudReceipt);
  expect(() => validateReviewPublishReceipt({ ...cloudReceipt, confirmed_fixed: ['PRRT_fixed'] }, 'cloud')).toThrow('root comment IDs');
  expect(receipt).toMatchObject({
    protocol: 3, round: values.round, subject_sha: values.subject_sha, risk_tier: values.risk_tier,
    reviewer: { harness: values.harness }, findings: [{ severity: 'P1' }, { severity: 'P2' }, { severity: 'P3' }],
  });
});

test('review publish turns a P1 receipt into one unresolved thread that merge readiness reports', () => {
  const PUBLISH_HEAD = 'd'.repeat(40), PUBLISH_BASE = 'e'.repeat(40), PR_NUMBER = 7, SLUG = 'example/repo';
  const root = mkdtempSync(join(tmpdir(), 'repo-harness-review-publish-')); tempDirs.push(root);
  const receiptPath = join(root, 'receipt.json');
  const receipt = {
    protocol: 3 as const, kind: 'repo-harness-review-publish-receipt' as const, round: 2, confirmed_fixed: [],
    subject_sha: PUBLISH_HEAD, risk_tier: 'high' as const,
    reviewer: { harness: 'claude' as const, actual_model: null },
    verdict: 'FAIL' as const, model_relation: 'unknown' as const, summary: 'One blocking finding and one NIT.',
    findings: [
      { id: 'F1', severity: 'P1' as const, path: 'src/example.ts', line: 12, trigger: 'Pass a list with one item to the guard.', evidence: 'The guard drops the last item.', fix: 'Use the inclusive bound.' },
      { id: 'N1', severity: 'P3' as const, message: 'Rename the helper for clarity.' },
    ],
  };
  writeFileSync(receiptPath, JSON.stringify(receipt));
  const { confirmed_fixed: _confirmed, ...withoutConfirmed } = receipt;
  for (const protocol of [1, 2]) {
    expect(() => validateReviewPublishReceipt({ ...receipt, protocol })).toThrow('protocol must be 3');
  }
  const { trigger: _trigger, ...withoutTrigger } = receipt.findings[0]!;
  expect(() => validateReviewPublishReceipt({ ...receipt, findings: [withoutTrigger] })).toThrow('missing trigger');
  expect(() => validateReviewPublishReceipt({ ...receipt, findings: [{ ...withoutTrigger, trigger: ' ' }] })).toThrow('finding.trigger must be a non-empty string');
  expect(() => validateReviewPublishReceipt({ ...receipt, findings: [{ ...withoutTrigger, severity: 'P2', trigger: 'input' }] })).toThrow('extra trigger');
  expect(() => validateReviewPublishReceipt(withoutConfirmed)).toThrow('missing confirmed_fixed');
  expect(() => validateReviewPublishReceipt({ ...receipt, unexpected: true })).toThrow('extra unexpected');
  expect(() => validateReviewPublishReceipt({ ...receipt, findings: receipt.findings.slice(1) })).toThrow('FAIL requires');
  expect(() => validateReviewPublishReceipt({ ...receipt, subject_sha: 'not-a-sha' })).toThrow('subject_sha');
  expect(() => validateReviewPublishReceipt({ ...receipt, findings: [{ ...receipt.findings[0], path: '../outside.ts' }] })).toThrow('repository-relative');
  // The round-5 hard stop (acceptor.md section 2.2) lives in publishReview, which sees --owner-record; tests/cli/review.test.ts covers it.
  expect(validateReviewPublishReceipt({ ...receipt, round: 6 }).round).toBe(6);
  expect(() => validateReviewPublishReceipt({ ...receipt, round: 0 })).toThrow('round must be a positive integer');

  const writes: Array<{ readonly args: string[]; readonly input: string }> = [];
  const result = publishReview({
    repoRoot: root, prNumber: PR_NUMBER, receiptPath, seat: 'gatekeeper',
    ghRunner: (args, input = '') => {
      writes.push({ args: [...args], input });
      if (args[1] === `repos/{owner}/{repo}/pulls/${PR_NUMBER}`) {
        return { status: 0, stdout: JSON.stringify({ number: PR_NUMBER, head: { sha: PUBLISH_HEAD },
          html_url: `https://github.com/${SLUG}/pull/${PR_NUMBER}`, body: null }), stderr: '' };
      }
      // Read side of the publisher: no earlier record or review, and a diff that shows lines 10-14 of src/example.ts.
      if (args[0] === 'api' && args[1]?.startsWith(`repos/${SLUG}/issues/${PR_NUMBER}/comments?`)) return { status: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'api' && args[1]?.startsWith(`repos/${SLUG}/pulls/${PR_NUMBER}/reviews?`)) return { status: 0, stdout: '[]', stderr: '' };
      if (args[0] === 'api' && args[1]?.startsWith(`repos/${SLUG}/pulls/${PR_NUMBER}/files?`)) {
        return { status: 0, stdout: JSON.stringify([{ filename: 'src/example.ts', patch: '@@ -10,3 +10,5 @@\n context\n-old\n+new\n+added\n context\n context' }]), stderr: '' };
      }
      if (args[0] === 'api' && args[1] === `repos/${SLUG}/issues/${PR_NUMBER}/comments`) {
        return { status: 0, stdout: JSON.stringify({ html_url: `https://github.com/${SLUG}/pull/${PR_NUMBER}#issuecomment-${writes.length}` }), stderr: '' };
      }
      if (args[0] === 'api' && args[1] === `repos/${SLUG}/pulls/${PR_NUMBER}/reviews`) {
        return { status: 0, stdout: JSON.stringify({ commit_id: PUBLISH_HEAD, state: 'COMMENTED',
          html_url: `https://github.com/${SLUG}/pull/${PR_NUMBER}#pullrequestreview-${writes.length}` }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected gh call: ' + args.join(' ') };
    },
  });
  expect(result.threads).toBe(1);
  const reviewPayload = JSON.parse(writes.find((entry) => entry.args[1]?.endsWith('/reviews'))!.input);
  expect(reviewPayload.comments).toHaveLength(1);
  expect(reviewPayload.comments[0]).toMatchObject({ path: 'src/example.ts', line: 12 });
  expect(reviewPayload.body).toContain('Rename the helper for clarity.');
  expect(reviewPayload.comments[0].body).not.toContain('Rename the helper for clarity.');

  const readiness = collectPullRequestMergeReadiness({
    repo_root: root, repository: SLUG, provider_repository_id: '1', pr_number: PR_NUMBER,
    expected_head_sha: PUBLISH_HEAD, expected_base_sha: PUBLISH_BASE,
    gh_runner: (args) => {
      if (args[0] !== 'api') return { status: 1, stdout: '', stderr: 'unexpected readiness call: ' + args.join(' ') };
      const path = args[1] ?? '';
      const repo = { id: 1, node_id: 'R_publish', full_name: SLUG, default_branch: 'main' };
      const json = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
      if (path === `repos/${SLUG}`) return json(repo);
      if (path === `repos/${SLUG}/pulls/${PR_NUMBER}`) return json({ number: PR_NUMBER,
        html_url: `https://github.com/${SLUG}/pull/${PR_NUMBER}`, state: 'open', draft: false, merged: false,
        head: { sha: PUBLISH_HEAD, ref: 'feat/review-publish' }, base: { sha: PUBLISH_BASE, ref: 'main', repo },
        body: '', changed_files: 0, mergeable: true,
      });
      if (path.includes('/check-runs?')) return json(restCheckPages([{ name: 'Required / CI', bucket: 'pass',
        link: `https://github.com/${SLUG}/actions/runs/123/job/456` }], PUBLISH_HEAD));
      if (path.includes('/status?')) return json([{ total_count: 0, statuses: [] }]);
      if (path.includes('/rules/branches/') || path.includes('/reviews?')) return json([[]]);
      if (path === `repos/${SLUG}/branches/main/protection`) return { status: 0, stdout: JSON.stringify({ required_status_checks: { contexts: ['Required / CI'] } }) };
      if (path === `repos/${SLUG}/actions/runs/123`) {
        return { status: 0, stdout: JSON.stringify({ path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: PUBLISH_HEAD,
          status: 'completed', conclusion: 'success', pull_requests: [{ number: PR_NUMBER, head: { sha: PUBLISH_HEAD }, base: { sha: PUBLISH_BASE } }] }) };
      }
      if (path === `repos/${SLUG}/contents/.ai/harness/policy.json?ref=${PUBLISH_BASE}`) {
        return { status: 1, stdout: JSON.stringify({ status: '404' }), stderr: 'gh: Not Found' };
      }
      if (path.startsWith(`repos/${SLUG}/contents/.github/workflows/ci-report.yml`)) {
        return { status: 1, stdout: JSON.stringify({ status: '404' }), stderr: 'gh: Not Found' };
      }
      if (path === 'graphql') {
        return json({
          data: {
            node: {
              id: 'R_publish',
              pullRequest: {
                number: PR_NUMBER,
                headRefOid: PUBLISH_HEAD,
                baseRefOid: PUBLISH_BASE,
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: Array.from({ length: result.threads }, () => ({ isResolved: false, comments: { nodes: [{ author: { __typename: 'User' } }] } })),
                },
              },
            },
          },
        });
      }
      return { status: 1, stdout: '', stderr: 'unexpected readiness api call: ' + args.join(' ') };
    },
  });
  expect(readiness.blockers.map((blocker) => blocker.code)).toContain('unresolved_threads');
  expect(readiness.ready).toBe(false);
});


test('protocol 4 acceptance record durably stores check failures and projects them readably', async () => {
  const { root, home } = makeFixture();
  const failures = [assertionThenPassedEvidence(), productFailureEvidence()];
  const input = {
    root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json',
    disposition: 'external_pass' as const, reviewer: 'Claude', source: 'generic-review', actor: null,
    summary: 'candidate accepted with recorded check failures', findings: [], failures,
  };
  // Repository, admission and verification evidence stay unchanged across both record calls.
  const reviewResult = await fixtureReviewResult(input);
  const receipt = await recordFixtureAcceptance({ ...input, reviewResult });
  expect(receipt.failures).toEqual(failures);
  expect(receipt.failures.map((failure) => failure.observed_result)).toEqual(['failed_then_passed', 'failed']);

  const bytes = readFileSync(acceptanceReceiptPath(root, home));
  expect(JSON.parse(bytes.toString('utf8')).failures).toEqual(failures);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  expect(readAcceptanceReceiptRecord(root, home, digest).receipt.failures).toEqual(failures);
  expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).failures).toEqual(failures);

  // The failure array extends the record body; protocol 4 identity fields do not move.
  const plainSummary = 'same candidate without check failures';
  const plain = await recordFixtureAcceptance({
    ...input, summary: plainSummary, failures: [], reviewResult: { ...reviewResult, summary: plainSummary },
  });
  for (const field of ['protocol', 'kind', 'repository_root', 'campaign_sha256', 'admission_sha256', 'grant_sha256',
    'goal_sha256', 'verification_file', 'verification_evidence_sha256',
    'subject_sha256', 'subject_scope', 'target_ref', 'target_revision', 'reviewed_paths'] as const) {
    expect([field, plain[field]]).toEqual([field, receipt[field]]);
  }
  expect(plain.failures).toEqual([]);

  // The failure array is human-readable in the review projection.
  const reviewPath = join(root, 'tasks', 'reviews', 'demo.review.md');
  projectAcceptance(reviewPath, receipt);
  const projection = readFileSync(reviewPath, 'utf8');
  expect(projection).toContain('Check Failures: Required / CI: assertion_mismatch/failed_then_passed/unknown (run 123 attempt 1 job 456)');
  expect(projection).toContain('Required / CI: assertion_mismatch/not_attempted/product_defect (run 123 attempt 1 job 456)');

  // A tampered failure array cannot pass the protocol 4 reader.
  writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...receipt, failures: [{ check_name: 'incomplete' }] }));
  await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
    .rejects.toThrow('RequiredCheckFailureEvidence');
});

const MATRIX_CHECK = 'build, typecheck, test (matrix)';

/** The fixture policy with an active coverage block; the record path reads it at the reviewed revision. */
function coverageFixture() {
  const { root, home } = makeFixture('allowed', { coverage: true });
  // The reviewed target is the review base; the reviewed head is HEAD.
  return { root, home, head: git(root, 'rev-parse', 'HEAD'), target: git(root, 'rev-parse', 'main') };
}

/** A fake provider for the record path's own readiness read, bound to the fixture head. */
function installCoverageProvider(head: string, base: string, overrides: Parameters<typeof passingScenario>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-harness-acceptance-gh-'));
  tempDirs.push(dir);
  const fake = installFakeGh(dir, passingScenario({
    head, base, policyBase: POLICY_COVERAGE, policyHead: POLICY_COVERAGE,
    requiredChecks: [{ name: 'Required / CI', bucket: 'pass', link: 'https://github.com/example/repo-harness/actions/runs/123/job/456' }],
    allChecks: [{ name: 'Required / CI', bucket: 'pass' }, { name: MATRIX_CHECK, bucket: 'skipping' },
      { name: 'coverage-waiver', bucket: 'pass' }],
    changedFiles: [{ filename: 'api-surface/entries.json' }],
    ...overrides,
  }));
  const previous = process.env.REPO_HARNESS_GH_BIN;
  process.env.REPO_HARNESS_GH_BIN = fake.bin;
  return () => {
    if (previous === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = previous;
  };
}

test('the record path reads required-check coverage from the bound PR readiness', async () => {
  const { root, home, head, target } = coverageFixture();
  const base = target;
  const restore = installCoverageProvider(head, base);
  try {
    const input = {
      root, authority: authorityFor(root), authorityHome: home,
      verification: '.ai/harness/runs/acceptance.report.json',
      disposition: 'external_pass' as const, reviewer: 'Claude', source: 'generic-review', actor: null,
      summary: 'candidate accepted with recorded coverage evidence', findings: [], failures: [],
      pull_request: { repository: REPOSITORY, provider_repository_id: REPOSITORY_ID, pr_number: PR, expected_base_sha: base },
    };
    // Repository, admission and verification evidence stay unchanged across these record checks.
    const reviewResult = await fixtureReviewResult(input);
    const receipt = await recordFixtureAcceptance({ ...input, reviewResult });
    expect(receipt.required_check_coverage?.head_sha).toBe(head);
    expect(receipt.required_check_coverage?.base_sha).toBe(target);
    expect(receipt.required_check_coverage?.protected_paths).toEqual(['api-surface/entries.json']);
    expect(receipt.required_check_coverage?.waiver).toEqual({ check: 'coverage-waiver', bucket: 'pass' });

    const bytes = readFileSync(acceptanceReceiptPath(root, home));
    expect(JSON.parse(bytes.toString('utf8')).required_check_coverage).toEqual(receipt.required_check_coverage);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    expect(readAcceptanceReceiptRecord(root, home, digest).receipt.required_check_coverage).toEqual(receipt.required_check_coverage);
    expect((await verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home })).required_check_coverage)
      .toEqual(receipt.required_check_coverage);

    // An active block without a PR selection fails closed instead of recording null.
    await expect(recordFixtureAcceptance({ ...input, pull_request: undefined, summary: 'no selection', reviewResult: { ...reviewResult, summary: 'no selection' } }))
      .rejects.toThrow('an active required-check coverage policy requires an explicit pull request selection');

    // A base that is not the reviewed target is refused, not recorded.
    await expect(recordFixtureAcceptance({ ...input, summary: 'wrong base', reviewResult: { ...reviewResult, summary: 'wrong base' },
      pull_request: { ...input.pull_request, expected_base_sha: 'c'.repeat(40) } }))
      .rejects.toThrow('the pull request base is not the reviewed target revision');

    // A head that moved after the reviewed head is refused.
    const restoreMoved = installCoverageProvider('d'.repeat(40), base);
    try {
      await expect(recordFixtureAcceptance({ ...input, summary: 'moved head', reviewResult: { ...reviewResult, summary: 'moved head' } }))
        .rejects.toThrow('required-check coverage does not bind the reviewed head');
    } finally { restoreMoved(); }

    // A tampered coverage observation cannot pass the protocol 4 reader.
    const coverage = receipt.required_check_coverage!;
    const tampered = [
      { ...coverage, checks: [{ check: 'Required / CI', bucket: 'pass', requirement: 'required' }] },
      { ...coverage, waiver: null },
      { ...coverage, protected_paths: ['../escape'] },
      { ...coverage, checks: [{ check: 'Required / CI', bucket: 'green', requirement: 'waived' }] },
    ];
    for (const value of tampered) {
      writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...receipt, required_check_coverage: value }));
      await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
        .rejects.toThrow('RequiredCheckCoverageEvidence');
    }
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify({ ...receipt,
      required_check_coverage: { ...coverage, base_sha: 'e'.repeat(40) } }));
    await expect(verifyAcceptance({ root, authority: authorityFor(root), authorityHome: home }))
      .rejects.toThrow('does not bind the target revision');

    // The waiver identity, the protected path and the check are readable in the review projection.
    writeFileSync(acceptanceReceiptPath(root, home), JSON.stringify(receipt));
    const reviewPath = join(root, 'tasks', 'reviews', 'demo.review.md');
    projectAcceptance(reviewPath, receipt);
    expect(readFileSync(reviewPath, 'utf8'))
      .toContain('Required Check Coverage: protected "api-surface/entries.json"; waived by coverage-waiver: pass');
  } finally { restore(); }
});

test('a policy without a coverage block records null coverage', async () => {
  const { root, home } = makeFixture();
  const receipt = await recordFixtureAcceptance({
    root, authority: authorityFor(root), authorityHome: home,
    verification: '.ai/harness/runs/acceptance.report.json',
    disposition: 'external_pass' as const, reviewer: 'Claude', source: 'generic-review', actor: null,
    summary: 'candidate accepted without a coverage block', findings: [], failures: [],
  });
  expect(receipt.required_check_coverage).toBeNull();
});


test('a protected retired benchmark receipt is not normalized or counted as current acceptance', async () => {
  const { root, home, receipt } = await waivedFixture();
  for (const benchmark_evidence_sha256 of ['not-applicable', 'sha256:' + 'a'.repeat(64)]) {
    const oldBytes = JSON.stringify({ ...receipt, benchmark_evidence_sha256 }, null, 2) + '\n';
    const digest = 'sha256:' + createHash('sha256').update(oldBytes).digest('hex');
    const recordPath = acceptanceReceiptRecordPath(root, home, digest, true);
    writeFileSync(recordPath, oldBytes, { mode: 0o600 });
    expect(() => readAcceptanceReceiptRecord(root, home, digest)).toThrow('Retired benchmark receipt requires new owner admission and acceptance');
    expect(readFileSync(recordPath, 'utf8')).toBe(oldBytes);
  }
}, 30000);

test('retired benchmark output paths are no longer excluded from current review content', () => {
  const { root } = makeFixture();
  const retiredPaths = ['evals/harness/reports/profile-comparison.json', 'evals/harness/reports/profile-comparison.md',
    'evals/harness/reports/profile-comparison.sha256.json'];
  for (const path of retiredPaths) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), 'current changed content');
  }
  const operational = '.ai/harness/runs/retirement-review-test.json';
  writeFileSync(join(root, operational), 'current operational evidence');
  expect(run('git', ['add', '-f', '--', operational], root).status).toBe(0);
  const subject = buildReviewSubject(root, { targetRef: 'main' });
  expect(subject.status).toBe('ok');
  for (const path of retiredPaths) expect(subject.paths).toContain(path);
  expect(subject.excluded_paths).toContain(operational);
});

function deepSortKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(deepSortKeys) as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, deepSortKeys(record[key])])) as T;
}

describe('retained subject and receipt owners', () => {
  test('shared subject binds committed, staged, unstaged and untracked content', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-subject-'));
    tempDirs.push(root);
    const git = (args: string[]): string => {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    writeFileSync(join(root, 'base.txt'), 'base');
    git(['add', 'base.txt']);
    git(['commit', '-qm', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    writeFileSync(join(root, 'branch.txt'), 'branch');
    git(['add', 'branch.txt']);
    git(['commit', '-qm', 'branch']);
    writeFileSync(join(root, 'staged.txt'), 'staged');
    git(['add', 'staged.txt']);
    writeFileSync(join(root, 'base.txt'), 'unstaged');
    writeFileSync(join(root, 'untracked.txt'), 'untracked');
    const subject = buildReviewSubject(root, { targetRef: base });
    expect(subject.status).toBe('ok');
    if (subject.status !== 'ok') throw new Error(subject.reason);
    expect(subject.target_rev).toBe(base);
    expect(subject.paths).toEqual(expect.arrayContaining(['base.txt', 'branch.txt', 'staged.txt', 'untracked.txt']));
    const before = subject.review_subject_sha256;
    writeFileSync(join(root, 'untracked.txt'), 'changed');
    const changed = buildReviewSubject(root, { targetRef: base });
    expect(changed.status).toBe('ok');
    expect(changed.review_subject_sha256).not.toBe(before);
  });

  test('new acceptance uses only the merged generic-review source, not old launcher namespaces', () => {
    const current = parseAcceptancePolicy('## Acceptance Policy\n\n```json\n{"protocol":2,"reviewer":"Codex","source":"generic-review","user_waiver":"allowed"}\n```');
    expect(current.reviewer).toBe('Codex');
    expect(acceptancePolicySource()).toBe('generic-review');
    expect(() => parseAcceptancePolicy('## Acceptance Policy\n\n```json\n{"protocol":2,"reviewer":"Codex","source":"codex-review","user_waiver":"allowed"}\n```')).toThrow('source must be generic-review');
  });
});

describe('AcceptanceReceipt native verification fingerprint', () => {
  test('survives a semantics-preserving key-order change in the native report', async () => {
    const { root, home, receipt } = await acceptedFixture();
    const path = join(root, '.ai/harness/runs/acceptance.report.json');
    const report = JSON.parse(readFileSync(path, 'utf8'));
    const sorted = deepSortKeys(report);
    expect(sorted).toEqual(report);
    expect(JSON.stringify(sorted)).not.toBe(JSON.stringify(report));
    writeFileSync(path, JSON.stringify(sorted, null, 2) + '\n');
    const verified = await verifyAcceptance({ root, authorityHome: home, authority: authorityFor(root) });
    expect(verified.verification_evidence_sha256).toBe(receipt.verification_evidence_sha256);
    expect(verified.disposition).toBe('external_pass');
  }, 30000);

  test('refuses a report whose actual execution command has changed', async () => {
    const { root, home } = await acceptedFixture();
    const path = join(root, '.ai/harness/runs/acceptance.report.json');
    const report = JSON.parse(readFileSync(path, 'utf8'));
    report.results[0].command = 'forged different command';
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
    await expect(verifyAcceptance({ root, authorityHome: home, authority: authorityFor(root) })).rejects.toThrow('immutable evidence');
  }, 30000);
});
