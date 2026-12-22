import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildReviewCommand } from '../../src/cli/commands/review';
import { renderAcceptanceClaim, renderAcceptanceRecord, validateReviewPublishReceipt } from '../../src/core/review/review-publish';
import { claimedRows, mediumRuleMet } from '../../src/core/board/acceptance-gate/review-acceptance-predicates';
import { acceptance, reviewForRule, reviewRecords, secondReview } from '../../src/core/board/acceptance-gate/review-rules';
import { parseAcceptanceRecord, type BoardCommentV1, type BoardPullRequestReadV1 } from '../../src/core/board/source';
import { parseReceipt, publishReview, ReviewPublishError } from '../../src/effects/review/review-publish';
import { withExecutionSlots } from '../../src/effects/board/execution-slots';
import { AGY_REVIEW_LAUNCH_LINE, AGY_REVIEW_PROMPT_OPTION, agyReviewSource, recordAgyReviewSession } from '../../src/effects/board/agy-review-session';
import { readAntigravityTranscriptBytes, withAntigravityTranscript } from '../../src/effects/board/antigravity-transcript';
import { createReviewAdmission, reviewCampaignKey, type ReviewAdmissionInput } from '../../src/core/review/authority-context';
import { readReviewAdmission } from '../../src/effects/admission/admission-store';
import { gatesDirectoryName } from '../../src/effects/git/repository-identity';
import * as accountHome from '../../src/effects/runtime/os-account-home';
import * as herdrBoardPorts from '../../src/effects/terminal/herdr-board-ports';
import * as herdrCore from '../../src/effects/terminal/herdr-core';
import { RH_ATTENTION_SERVICE_LABELS, RH_LABEL } from '../../src/effects/terminal/herdr-labels';
import { publishSeatReceipt, publishSeatReceiptAsync, readSeatReceipt } from '../../src/effects/review/review-collect';
import { hashVerificationPlan } from '../../src/core/evidence/verification-plan';
import { controlApprovalFixture } from '../helpers/control-approval-fixture';
import { compileNativeTestExecutable } from '../helpers/native-executable';
import { initGitRepo, tmpWorkspace } from '../helpers/repo-fixture';
import { recordPluginSelection } from '../helpers/install-ownership';
import { hardDependencyPluginIds, type InstallProfile, type PluginId, type PluginSelection } from '../../src/core/skill-surface/plugin-manifest';
import { HEAD as PUBLISH_HEAD, PR as PUBLISH_PR, REPOSITORY, REPOSITORY_ID as PUBLISH_REPOSITORY, installFakeGh, passingScenario } from '../helpers/publication-merge-fake-gh';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const hash = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

function peerGateFixture() {
  const root = tmpWorkspace('peer-gate'), home = join(root, 'home'); roots.push(root);
  const env = { ...process.env, HOME: home, REPO_HARNESS_HOME: join(home, '.repo-harness'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
  const probe = join(root, 'probe.ts');
  writeFileSync(probe, String.raw`process.on('exit', () => process.stderr.write('peer-modules:' + JSON.stringify(Object.keys(require.cache).filter(path => /[\\/]src[\\/](?:effects[\\/]terminal[\\/](?:herdr-notify-install|notify-relay)\.ts|cli[\\/]commands[\\/](?:herdr|events)-actions\.ts)|[\\/]assets[\\/]herdr[\\/]/.test(path))) + '\n'));`);
  const select = (plugins: readonly PluginId[], selection: PluginSelection = plugins) => recordPluginSelection(env, plugins, selection);
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, ['--preload', probe, join(import.meta.dir, '../../src/cli/index.ts'), ...args],
      { cwd: root, env, encoding: 'utf8', timeout: 20_000 });
    const loaded = JSON.parse(/peer-modules:(\[[^\n]*\])/.exec(result.stderr)?.[1] ?? 'null');
    return { ...result, loaded };
  };
  return { root, env, select, run };
}

test('peer-runtime guards refuse before loading actions and preserve the recorded selection repair', () => {
  const f = peerGateFixture();
  const commands = [
    ['herdr', 'notify', 'install'], ['herdr', 'notify', 'start'], ['herdr', 'notify', 'uninstall'],
    ['herdr', 'notify', 'relay', '--home', f.root], ['events', 'install'],
  ];
  for (const selection of [['operator'], 'all'] as const) {
    f.select(['operator'], selection);
    for (const args of commands) {
      const result = f.run(args);
      expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('install_plugin_unavailable: ');
      expect(result.stderr).toContain(selection === 'all' ? 'run: rh update\n' : 'run: rh install --plugins operator,peer-runtime\n');
      expect(result.loaded).toEqual([]);
    }
  }
});

test('core commands and help load no peer-runtime modules; a selected action loads its body', () => {
  const f = peerGateFixture(); f.select([]);
  for (const args of [
    ['status', '--json'], ['doctor', '--json'], ['seats', 'argv', 'worker', '--json'],
    ['review', 'admit', '--request', 'missing.json'], ['review', 'revoke', '--request', 'missing.json'],
    ['review', 'publish', '--pr', '1', '--receipt', 'missing.json', '--seat', 'gatekeeper'],
    ['herdr', 'notify', 'install', '--help'], ['events', 'install', '--help'],
  ]) {
    const result = f.run(args);
    expect(result.error).toBeUndefined();
    expect(result.stderr).not.toContain('install_plugin_unavailable: ');
    expect(result.loaded, args.join(' ')).toEqual([]);
  }
  f.select(hardDependencyPluginIds(), 'all');
  const selected = f.run(['herdr', 'notify', 'start']);
  expect(selected.status).toBe(1); // A private HOME has no notify config and starts no terminal.
  expect(selected.stderr).not.toContain('install_plugin_unavailable: ');
  expect(selected.loaded).toContainEqual(expect.stringContaining('/commands/herdr-actions.ts'));
});

function fixture() {
  const root = tmpWorkspace('review-cli-repo'), home = tmpWorkspace('review-cli-home'); roots.push(root, home); initGitRepo(root);
  const input: ReviewAdmissionInput = { issue_number: 903, execution_mode: 'contract', repository_id: 'R_provider', issue_id: 'I_903',
    campaign_id: 'review', actor_id: 'U_owner', goal: { revision: 'goal-1', content: 'Preserve feedback and acceptance.' }, oracles: [],
    policy: { reviewer: 'Codex', user_waiver: 'forbidden', policy_sha256: hash('policy') }, allowed_paths: ['src/**'], benchmark: 'not_required',
    verification_plan: { protocol: 1, checks: [{ id: 'behavior', kind: 'command', command: 'true', cwd: '.', phase: 'verification',
      cost: 'normal', evidence_policy: 'current_exact', necessity: 'Check the feature.', inputs: { env: [] } }] } };
  const admission = createReviewAdmission(input);
  const identity = { repository_id: input.repository_id, issue_id: input.issue_id, campaign_id: input.campaign_id };
  const active = join(home, '.repo-harness', 'gates', gatesDirectoryName(root), 'review-admissions', reviewCampaignKey(identity).slice(7), 'active.json');
  const request = (name: string, body: unknown) => { const file = join(root, `${name}.json`); writeFileSync(file, JSON.stringify(body)); return file; };
  const read = (grant: string) => readReviewAdmission({ repoRoot: root, authorityHome: home, ...identity, expectedGrantSha256: grant,
    expectedPolicySha256: input.policy.policy_sha256, expectedActor: input.actor_id, expectedGoal: input.goal,
    round: { subject: { status: 'ok', scope: 'normalized-final-content', target_ref: 'main', target_rev: '1'.repeat(40), head_rev: '2'.repeat(40),
      review_subject_sha256: hash('content') }, verification: { plan_sha256: hashVerificationPlan(input.verification_plan),
      source_sha256: hash('source'), evidence_sha256: hash('report'), tree_sha256: hash('tree') } } });
  return { root, home, input, admission, identity, active, request, read };
}

async function runReview(home: string, args: readonly string[]) {
  // Only the account home is redirected; the command still uses the real store, locks and CAS.
  const homeSpy = spyOn(accountHome, 'osAccountHome').mockReturnValue(home);
  const exitCode = process.exitCode;
  let stdout = '', stderr = '';
  const out = spyOn(console, 'log').mockImplementation((value: unknown) => { stdout += `${String(value)}\n`; });
  const err = spyOn(console, 'error').mockImplementation((value: unknown) => { stderr += `${String(value)}\n`; });
  try {
    process.exitCode = 0;
    await buildReviewCommand(herdrBoardPorts.boardHostPorts()).parseAsync([...args], { from: 'user' });
    return { status: Number(process.exitCode ?? 0), stdout, stderr };
  } finally {
    homeSpy.mockRestore(); out.mockRestore(); err.mockRestore(); process.exitCode = exitCode;
  }
}

test('review revoke applies an exact active-grant CAS and task consumers observe the revocation', async () => {
  const f = fixture();
  const admitted = await runReview(f.home, ['admit', '--repo', f.root, '--request', f.request('admit', {
    admission: f.input, approval: controlApprovalFixture(f.root, f.admission, 0), expectedRevision: 0 })]);
  expect(admitted.status, admitted.stderr).toBe(0);
  const grant = JSON.parse(admitted.stdout).grant_sha256 as string;
  expect(f.read(grant).revision).toBe(1);
  const revoke = (name: string, changes: Record<string, unknown>) => runReview(f.home, ['revoke', '--repo', f.root, '--request',
    f.request(name, { ...f.identity, expectedGrantSha256: grant, expectedRevision: 1, ...changes })]);

  const before = readFileSync(f.active, 'utf8');
  const stale = await revoke('stale-grant', { expectedGrantSha256: hash('stale grant') });
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain('review revoke: review_admission_revoked_or_replaced');
  const staleRevision = await revoke('stale-revision', { expectedRevision: 0 });
  expect(staleRevision.status).toBe(1);
  expect(staleRevision.stderr).toContain('review_admission_revision_changed');
  const unknown = await revoke('unknown', { campaign_id: 'unknown-campaign' });
  expect(unknown.status).toBe(1);
  expect(unknown.stderr).toContain('review_admission_missing');
  const extra = await revoke('extra-field', { approval: {} });
  expect(extra.status).toBe(1);
  expect(extra.stderr).toContain('review_control_request_invalid');
  expect(readFileSync(f.active, 'utf8')).toBe(before);
  expect(f.read(grant).revision).toBe(1);

  const revoked = await revoke('revoke', {});
  expect(revoked.status, revoked.stderr).toBe(0);
  expect(JSON.parse(revoked.stdout)).toEqual({ revision: 2, revoked_grant_sha256: grant });
  expect(() => f.read(grant)).toThrow('revoked_or_replaced');
  const again = await revoke('revoke-again', { expectedRevision: 2 });
  expect(again.status).toBe(1);
  expect(again.stderr).toContain('review_admission_revoked_or_replaced');
});
const publishHome = () => { const home = tmpWorkspace('review-publish-home'); roots.push(home); return home; };

function publishReceipt(overrides: Record<string, unknown> = {}) {
  return {
    protocol: 3,
    kind: 'repo-harness-review-publish-receipt',
    round: 1,
    subject_sha: PUBLISH_HEAD,
    risk_tier: 'high',
    reviewer: { harness: 'codex', actual_model: 'gpt-5.1-codex' },
    verdict: 'FAIL',
    model_relation: 'different-family',
    summary: 'One blocking finding and one NIT.',
    findings: [
      { id: 'F1', severity: 'P1', path: 'src/example.ts', line: 12, trigger: 'Pass a list with one item to the guard.', evidence: 'The guard drops the last item.', fix: 'Use the inclusive bound.' },
      { id: 'N1', severity: 'P3', message: 'Rename the helper for clarity.' },
    ],
    confirmed_fixed: [],
    ...overrides,
  };
}

test('parseReceipt accepts the native agy seat harness and refuses an unknown harness', () => {
  const reviewer = { harness: 'agy', actual_model: 'gemini-helium-thinking' };
  expect(parseReceipt(publishReceipt({ reviewer }), 'local')).toMatchObject({ reviewer });
  expect(() => parseReceipt(publishReceipt({ reviewer: { ...reviewer, harness: 'other' } }), 'local')).toThrow('reviewer.harness is invalid');
});

// Lines 10-14 of src/example.ts are in the PR diff; the default F1 finding sits on line 12.
const DIFF_PATCH = '@@ -10,3 +10,5 @@\n context\n-old\n+new\n+added\n context\n context\n';
const publishScenario = (overrides: Parameters<typeof passingScenario>[0] = {}) =>
  passingScenario({ changedFiles: [{ filename: 'src/example.ts', patch: DIFF_PATCH }], ...overrides });

function publishFixture(scenario = publishScenario()) {
  const root = tmpWorkspace('review-publish-root'); roots.push(root);
  const gh = installFakeGh(root, scenario);
  return { root, gh, receipt: join(root, 'receipt.json') };
}

async function runPublish(fixture: ReturnType<typeof publishFixture>, seat: string | undefined, receipt: unknown, extraArgs: readonly string[] = [], profile?: InstallProfile) {
  writeFileSync(fixture.receipt, JSON.stringify(receipt));
  const previous = process.env.REPO_HARNESS_GH_BIN;
  const previousHome = process.env.HOME;
  const home = publishHome();
  process.env.REPO_HARNESS_GH_BIN = fixture.gh.bin;
  try {
    if (profile !== undefined) {
      recordPluginSelection({ ...process.env, HOME: home }, ['architecture', 'product'], ['architecture', 'product'], profile);
      process.env.HOME = home;
    }
    const seatArgs = seat === undefined ? [] : ['--seat', seat];
    return await runReview(home, ['publish', '--repo', fixture.root, '--pr', String(PUBLISH_PR), '--receipt', fixture.receipt, '--json', ...seatArgs, ...extraArgs]);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previous === undefined) delete process.env.REPO_HARNESS_GH_BIN;
    else process.env.REPO_HARNESS_GH_BIN = previous;
  }
}

function postedInputs(fixture: ReturnType<typeof publishFixture>, suffix: string) {
  return fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg === suffix || arg.endsWith(suffix)));
}

test('publish posts the claim, one review thread per P1/P2, then the record', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: true, pr: PUBLISH_PR, head_sha: PUBLISH_HEAD, round: 1, threads: 1, resolved_threads: [] });
  expect(output.claim_url).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(output.review_url).toContain('#pullrequestreview-');
  expect(output.record_url).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');

  const posts = fixture.gh.inputs().filter((entry) => entry.input !== '').map((entry) => JSON.parse(entry.input));
  expect(posts).toHaveLength(3);
  expect(posts[0].body).toContain('repo-harness acceptance claim\nRole: acceptor\nSeat: gatekeeper\n');
  expect(posts[0].body).toContain('Tier: high');
  expect(posts[0].body).toContain('Agent: codex (gpt-5.1-codex), read-only');
  expect(posts[1]).toMatchObject({ commit_id: PUBLISH_HEAD, event: 'COMMENT' });
  expect(posts[1].comments).toHaveLength(1);
  expect(posts[1].comments[0]).toMatchObject({ path: 'src/example.ts', line: 12, side: 'RIGHT' });
  expect(posts[1].comments[0].body).toContain('**Trigger**: Pass a list with one item to the guard.\n\nThe guard drops the last item.');
  expect(posts[1].comments[0].body).toContain('Use the inclusive bound.');
  expect(posts[1].body).toContain('Rename the helper for clarity.');
  expect(posts[1].body).not.toContain('The guard drops the last item.');
  expect(posts[1].comments[0].body).not.toContain('Rename the helper for clarity.');
  expect(posts[2].body).toContain('repo-harness acceptance record');
  expect(posts[2].body).toContain('\nSeat: gatekeeper\n');
  expect(posts[2].body).toContain('Model relation: different-family');
  expect(posts[2].body).toContain('FAIL: 1 P1, 1 P3');
  expect(posts[2].body).toContain('- P1 F1 at src/example.ts:12: trigger: Pass a list with one item to the guard.; The guard drops the last item. -> Use the inclusive bound.');
  expect(posts[2].body).toContain(output.claim_url);
  expect(posts[2].body).toContain('read-only');
  expect(posts[2].body).not.toContain('fresh context');

  const reviewerFixture = publishFixture();
  const reviewerResult = await runPublish(reviewerFixture, 'reviewer', publishReceipt());
  expect(reviewerResult.status, reviewerResult.stderr).toBe(0);
  const reviewerPosts = reviewerFixture.gh.inputs().filter((entry) => entry.input !== '').map((entry) => JSON.parse(entry.input));
  expect(reviewerPosts[0].body).toContain('\nSeat: reviewer\n');
  expect(reviewerPosts[2].body).toContain('\nSeat: reviewer\n');
});

test.each([['omitted', undefined], ['invalid', 'worker']] as const)('publish refuses an %s seat before calling GitHub', async (_case, seat) => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, seat, publishReceipt());

  expect(fixture.gh.calls()).toEqual([]);
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false, error: 'review_receipt_invalid', exit_code: 2, posted: [],
    message: 'review publish requires --seat gatekeeper or --seat reviewer',
  });
});

test('a FAIL receipt with no blocking finding is invalid and posts nothing', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ findings: [{ id: 'N1', severity: 'P3', message: 'Only a NIT.' }] }));
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', exit_code: 2, posted: [] });
  expect(fixture.gh.calls()).toEqual([]);
});

test('a FAIL receipt whose only finding is a P2 is invalid: P2 does not block the merge', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ findings: [
    { id: 'F1', severity: 'P2', path: 'src/example.ts', line: 12, evidence: 'A small real defect.', fix: 'Close the boundary case.' }] }));
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', exit_code: 2, posted: [] });
  expect(JSON.parse(result.stdout).message).toContain('FAIL requires at least one P0 or P1 finding');
  expect(fixture.gh.calls()).toEqual([]);
});

test('a PASS receipt that carries a P2 is accepted, and the P2 gets its own follow-up thread', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ verdict: 'PASS', findings: [
    { id: 'F2', severity: 'P2', path: 'src/example.ts', line: 12, evidence: 'A small real defect.', fix: 'Close the boundary case.' }] }));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, threads: 1 });
  const posts = fixture.gh.inputs().filter((entry) => entry.input !== '').map((entry) => JSON.parse(entry.input));
  expect(posts[1].comments).toHaveLength(1);
  expect(posts[1].comments[0].body).toContain('**P2 F2**\n\nA small real defect.');
  expect(posts[2].body).toContain('PASS: 1 P2');
  expect(posts[2].body).toContain('- P2 F2 at src/example.ts:12: A small real defect. -> Close the boundary case.');
});

const OWNER_BASE = 'https://github.com/example/repo-harness';
const ownerRecord = (path: string) => OWNER_BASE + path + '#issuecomment-900';

test('a round above 5 without an owner record is refused and posts nothing', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 6 }));
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', posted: [] });
  expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
});

test('a round above 5 with an owner record on the PR names it in the claim and the record', async () => {
  const url = ownerRecord('/pull/' + PUBLISH_PR);
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', url]);
  expect(result.status, result.stderr).toBe(0);
  const posts = fixture.gh.inputs().filter((entry) => entry.input !== '').map((entry) => JSON.parse(entry.input));
  expect(posts[0].body).toContain('Round: 6\n');
  expect(posts[0].body).toContain('Owner record: ' + url);
  expect(posts[2].body).toContain('Owner record: ' + url);
});

test('a round above 5 accepts an owner record on an issue the PR closes and refuses other issues', async () => {
  const closingIssue = { body: 'Closes #2000', closingIssues: [{ number: 2000 }] };
  const closing = publishFixture(publishScenario(closingIssue));
  const accepted = await runPublish(closing, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2000')], 'local');
  expect(closing.gh.calls().some(args => args[1] === 'graphql' && args.some(arg => arg.includes('closingIssuesReferences')))).toBe(true);
  expect(closing.gh.calls().some(args => args[1]?.includes('/timeline?'))).toBe(false);
  expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  const other = publishFixture(publishScenario(closingIssue));
  const refused = await runPublish(other, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2001')]);
  expect(refused.status).toBe(2);
  expect(other.gh.inputs().some((entry) => entry.input !== '')).toBe(false);

  const manualFixture = publishFixture(publishScenario({
    baseRef: 'feat/parent', body: 'Refs #2002', closingIssues: [{ number: 2002, manual: true }],
  }));
  const manualAccepted = await runPublish(manualFixture, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2002')]);
  expect(manualAccepted.status, manualAccepted.stderr).toBe(0);

  const stacked = publishFixture(publishScenario({ ...closingIssue, baseRef: 'feat/parent' }));
  const stackedRefused = await runPublish(stacked, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2000')]);
  expect(stackedRefused.status).toBe(2);
  expect(stacked.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
});

describe('cloud closing links', () => {
  const target = { number: 2000, repository: { full_name: REPOSITORY } };
  const other = { number: target.number, repository: { full_name: 'other/repo' } };
  const comments = Array.from({ length: 19 }, () => ({ event: 'commented' }));
  const targetOnFirstPage = [{ event: 'connected', subject: target }, ...comments];

  test('cloud review publish accepts a sidebar connection on a later page', async () => {
    const fixture = publishFixture(publishScenario({
      body: 'Refs #2000',
      closingTimelinePages: [
        [{ event: 'connected', subject: other }, ...comments],
        [{ event: 'connected', subject: target }, { event: 'disconnected', subject: other }],
      ],
    }));
    const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2000')], 'cloud');
    const calls = fixture.gh.calls();
    expect(calls.some(args => args[1] === 'graphql')).toBe(false);
    expect(calls.filter(args => args[1]?.includes('/timeline?')).map(args => args[1])).toEqual(
      [1, 2].map(page => `repos/${REPOSITORY}/issues/${PUBLISH_PR}/timeline?per_page=20&page=${page}`));
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  test.each([
    ['a body keyword alone', [[]], 'did not prove an active Development sidebar connection'],
    ['a disconnected issue', [targetOnFirstPage, [{ event: 'disconnected', subject: target }]], 'did not prove an active Development sidebar connection'],
    ['a connection with no subject identity', [[{ event: 'connected' }]], 'event is missing its subject repository or issue number'],
    ['a failed timeline page', [targetOnFirstPage, 'unavailable'], 'timeline unavailable'],
  ] as const)('cloud review publish refuses %s', async (_label, closingTimelinePages, reason) => {
    const fixture = publishFixture(publishScenario({ body: 'Closes #2000', closingTimelinePages }));
    const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord('/issues/2000')], 'cloud');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ error: 'review_publish_provider_unavailable', posted: [] });
    expect(result.stdout).toContain(reason);
    expect(result.stdout).toContain('local host or through Remote Control');
    expect(fixture.gh.calls().some(args => args[1] === 'graphql' || args.includes('POST'))).toBe(false);
  });
});

test('an owner record must match the closing issue repository and the path kind', async () => {
  const refuse = async (repository: string, path: string) => {
    const fixture = publishFixture(publishScenario({ body: `Closes ${repository}#2000`, closingIssues: [{ repository, number: 2000 }] }));
    const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 6 }), ['--owner-record', ownerRecord(path)]);
    expect(result.status).toBe(2);
    expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
  };
  await refuse('other/repo', '/issues/2000');
  await refuse('example/repo-harness', '/pull/2000');
});

test('an owner record with a round up to 5 is refused', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 5 }), ['--owner-record', ownerRecord('/pull/' + PUBLISH_PR)]);
  expect(result.status).toBe(2);
  expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
});

test('a stale subject exits 2 and posts nothing', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ subject_sha: 'b'.repeat(40) }));
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_subject_stale', exit_code: 2, posted: [] });
  expect(fixture.gh.calls().some((args) => args.includes('POST'))).toBe(false);
  expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
});

test('a PASS receipt with no P1/P2 opens no review thread', async () => {
  const fixture = publishFixture();
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ verdict: 'PASS', findings: [
    { id: 'N1', severity: 'P3', message: 'Rename the helper for clarity.' },
  ] }));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, threads: 0 });
  const review = JSON.parse(postedInputs(fixture, '/reviews')[0]!.input);
  expect(review.comments ?? []).toEqual([]);
  expect(review.body).toContain('Rename the helper for clarity.');
  expect(review.event).toBe('COMMENT');
});

const earlierReview = (round: number) => 'repo-harness acceptance review\nRound: ' + round + '\nSubject: ' + 'b'.repeat(40) + '\n';
const confirmReceipt = (ids: readonly string[]) => publishReceipt({ round: 2, verdict: 'PASS', findings: [], confirmed_fixed: ids });
// Local GraphQL thread mutations in call order: the mutation name and its body variable, if any.
const threadMutations = (fixture: ReturnType<typeof publishFixture>) => fixture.gh.calls()
  .filter((args) => args.some((arg) => arg.startsWith('query=mutation')))
  .map((args) => [/\{ (\w+)\(/.exec(args.find((arg) => arg.startsWith('query='))!)![1], args.find((arg) => arg.startsWith('body='))?.slice(5)]);
// Cloud REST/CCR thread writes in request order, with the REST reply body when present.
const cloudThreadMutations = (fixture: ReturnType<typeof publishFixture>) => fixture.gh.inputs().flatMap(({ args, input }) => {
  const stage = args[1]?.match(/\/(replies|resolve)$/u)?.[1];
  return stage === undefined ? [] : [[stage, input === '' ? undefined : JSON.parse(input).body]];
});

test('publish replies on and resolves an earlier-round thread that its receipt confirms, after the record', async () => {
  const fixture = publishFixture(publishScenario({ threadNodes: { PRRT_one: { reviewBody: earlierReview(1) } } }));
  const result = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one']));
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.resolved_threads).toEqual(['PRRT_one']);
  expect(threadMutations(fixture)).toEqual([
    ['addPullRequestReviewThreadReply', 'repo-harness review reply\nAgent: codex (gpt-5.1-codex), read-only\nDisposition: confirmed fixed in round 2 on '
      + PUBLISH_HEAD + '\nWhy: ' + output.record_url + '\n'],
    ['resolveReviewThread', undefined]]);
  const calls = fixture.gh.calls();
  // The reply cites the record, so the record POST comes first.
  expect(calls.findIndex((args) => args.some((arg) => arg.includes('addPullRequestReviewThreadReply'))))
    .toBeGreaterThan(calls.map((args) => args.some((arg) => arg.endsWith('/issues/' + PUBLISH_PR + '/comments'))).lastIndexOf(true));
  expect(calls.some((args) => args.some((arg) => arg.includes('/ccr/')))).toBe(false);
});

test('publish splits thread confirmation and resolution by recorded install profile (local GraphQL vs cloud CCR, no fallback)', () => {
  const localHome = tmpWorkspace('review-publish-local-home'); roots.push(localHome);
  const cloudHome = tmpWorkspace('review-publish-cloud-home'); roots.push(cloudHome);
  const localEnv = { ...process.env, HOME: localHome, REPO_HARNESS_HOME: join(localHome, '.repo-harness') };
  const cloudEnv = { ...process.env, HOME: cloudHome, REPO_HARNESS_HOME: join(cloudHome, '.repo-harness') };
  recordPluginSelection(localEnv, ['architecture'], ['architecture'], 'local');
  recordPluginSelection(cloudEnv, ['architecture', 'product'], ['architecture', 'product'], 'cloud');

  // Local rejects cloud numeric root comment IDs before touching GitHub.
  const localRejected = publishFixture(publishScenario({ threadNodes: { '101': { reviewBody: earlierReview(1) } } }));
  writeFileSync(localRejected.receipt, JSON.stringify(confirmReceipt(['101'])));
  expect(() => publishReview({
    repoRoot: localRejected.root, prNumber: PUBLISH_PR, receiptPath: localRejected.receipt, seat: 'gatekeeper',
    ghBin: localRejected.gh.bin, env: localEnv,
  })).toThrow('node ids');
  expect(localRejected.gh.calls()).toEqual([]);

  // Local resolves PRRT_ IDs through GraphQL without calling CCR.
  const localOk = publishFixture(publishScenario({ threadNodes: { PRRT_one: { reviewBody: earlierReview(1) } } }));
  writeFileSync(localOk.receipt, JSON.stringify(confirmReceipt(['PRRT_one'])));
  const localResult = publishReview({
    repoRoot: localOk.root, prNumber: PUBLISH_PR, receiptPath: localOk.receipt, seat: 'gatekeeper',
    ghBin: localOk.gh.bin, env: localEnv,
  });
  expect(localResult.resolved_threads).toEqual(['PRRT_one']);
  expect(threadMutations(localOk).map(([name]) => name)).toEqual(['addPullRequestReviewThreadReply', 'resolveReviewThread']);
  expect(localOk.gh.calls().some(args => args.some(arg => arg.includes('/ccr/')))).toBe(false);

  // Cloud rejects local PRRT_ IDs before touching GitHub.
  const cloudRejected = publishFixture(publishScenario({ threadNodes: { PRRT_one: { reviewBody: earlierReview(1) } } }));
  writeFileSync(cloudRejected.receipt, JSON.stringify(confirmReceipt(['PRRT_one'])));
  expect(() => publishReview({
    repoRoot: cloudRejected.root, prNumber: PUBLISH_PR, receiptPath: cloudRejected.receipt, seat: 'gatekeeper',
    ghBin: cloudRejected.gh.bin, env: cloudEnv,
  })).toThrow('root comment IDs');
  expect(cloudRejected.gh.calls()).toEqual([]);

  // Cloud resolves numeric root comment IDs via REST replies + CCR resolve + CCR readback, never calling GraphQL.
  const cloudOk = publishFixture(publishScenario({ stateful: true, threadNodes: { '101': { reviewBody: earlierReview(1) } } }));
  writeFileSync(cloudOk.receipt, JSON.stringify(confirmReceipt(['101'])));
  const cloudResult = publishReview({
    repoRoot: cloudOk.root, prNumber: PUBLISH_PR, receiptPath: cloudOk.receipt, seat: 'gatekeeper',
    ghBin: cloudOk.gh.bin, env: cloudEnv,
  });
  expect(cloudResult.resolved_threads).toEqual(['101']);
  expect(cloudThreadMutations(cloudOk)).toEqual([
    ['replies', 'repo-harness review reply\nAgent: codex (gpt-5.1-codex), read-only\nDisposition: confirmed fixed in round 2 on '
      + PUBLISH_HEAD + '\nWhy: ' + cloudResult.record_url + '\n'],
    ['resolve', undefined],
  ]);
  expect(cloudOk.gh.calls().some(args => args[1] === 'graphql')).toBe(false);
  expect(cloudOk.gh.calls().some(args => args[1]?.endsWith('/ccr/comments/101/resolve'))).toBe(true);

  // Cloud fails closed on CCR resolve failure without falling back to GraphQL.
  const cloudFailed = publishFixture(publishScenario({
    stateful: true, threadNodes: { '101': { reviewBody: earlierReview(1) } },
    failThread: { stage: 'resolve', id: '101', outcome: 'unknown' },
  }));
  writeFileSync(cloudFailed.receipt, JSON.stringify(confirmReceipt(['101'])));
  expect(() => publishReview({
    repoRoot: cloudFailed.root, prNumber: PUBLISH_PR, receiptPath: cloudFailed.receipt, seat: 'gatekeeper',
    ghBin: cloudFailed.gh.bin, env: cloudEnv,
  })).toThrow('resolve outcome on thread 101 is unknown');
  expect(cloudFailed.gh.calls().some(args => args[1] === 'graphql')).toBe(false);
});

test('a confirmed id that is not an earlier publish thread of this PR is refused and nothing is posted', async () => {
  for (const thread of [{ reviewBody: 'Looks good to me.' }, { pr: PUBLISH_PR + 1, reviewBody: earlierReview(1) }, { reviewBody: earlierReview(2) },
    { association: 'NONE', reviewBody: earlierReview(1) }]) {
    const fixture = publishFixture(publishScenario({ threadNodes: { PRRT_one: thread } }));
    const result = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one']));
    expect(result.status, JSON.stringify(thread)).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', posted: [] });
    expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
    expect(threadMutations(fixture)).toEqual([]);
  }
});

test('an already-resolved confirmed thread is left as is only when it passes the provenance rule', async () => {
  const fixture = publishFixture(publishScenario({ threadNodes: { PRRT_one: { reviewBody: earlierReview(1) }, PRRT_done: { isResolved: true, reviewBody: earlierReview(1) } } }));
  const result = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_done', 'PRRT_one']));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ resolved_threads: ['PRRT_one'], already_resolved_threads: ['PRRT_done'] });
  expect(fixture.gh.calls().filter((args) => args.includes('id=PRRT_done') && args.some((arg) => arg.startsWith('query=mutation')))).toEqual([]);
  const outside = publishFixture(publishScenario({ threadNodes: { PRRT_done: { isResolved: true, association: 'NONE', reviewBody: earlierReview(1) } } }));
  const refused = await runPublish(outside, 'gatekeeper', confirmReceipt(['PRRT_done']));
  expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', posted: [] });
  expect(outside.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
  expect(threadMutations(outside)).toEqual([]);
});

test('a failed or unknown thread write stops publish, names the record and both thread sets, and is not retried', async () => {
  const threadNodes = { PRRT_one: { reviewBody: earlierReview(1) }, PRRT_two: { reviewBody: earlierReview(1) }, PRRT_three: { reviewBody: earlierReview(1) } };
  for (const [stage, outcome, error] of [['reply', 'rejected', 'review_publish_partial'], ['resolve', 'unknown', 'review_publish_unknown'],
    ['reply', 'unconfirmed', 'review_publish_unknown'], ['resolve', 'unconfirmed', 'review_publish_unknown']] as const) {
    const fixture = publishFixture(publishScenario({ threadNodes, failThread: { stage, id: 'PRRT_two', outcome } }));
    const result = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one', 'PRRT_two', 'PRRT_three']));
    expect(result.status, stage).toBe(5);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ ok: false, error });
    const recordUrl = output.posted.at(-1);
    expect(recordUrl).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
    expect(output.message).toContain('record ' + recordUrl + '; resolved threads: PRRT_one; unresolved threads: PRRT_two, PRRT_three');
    expect(threadMutations(fixture).map(([name]) => name)).toEqual(stage === 'reply'
      ? ['addPullRequestReviewThreadReply', 'resolveReviewThread', 'addPullRequestReviewThreadReply']
      : ['addPullRequestReviewThreadReply', 'resolveReviewThread', 'addPullRequestReviewThreadReply', 'resolveReviewThread']);
  }
});

test('head movement between thread writes stops before the next write with the thread progress', async () => {
  const fixture = publishFixture(publishScenario({ threadNodes: { PRRT_one: { reviewBody: earlierReview(1) }, PRRT_two: { reviewBody: earlierReview(1) } },
    headSequence: [PUBLISH_HEAD, PUBLISH_HEAD, PUBLISH_HEAD, PUBLISH_HEAD, PUBLISH_HEAD, 'f'.repeat(40)] }));
  const result = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one', 'PRRT_two']));
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_partial' });
  expect(output.message).toContain('to the reply on thread PRRT_two; record ' + output.posted.at(-1) + '; resolved threads: PRRT_one; unresolved threads: PRRT_two');
  expect(threadMutations(fixture).map(([name]) => name)).toEqual(['addPullRequestReviewThreadReply', 'resolveReviewThread']);
});

test('a finding outside the diff goes into the review body, not an inline comment', async () => {
  const fixture = publishFixture();
  const outside = { id: 'F2', severity: 'P2', path: 'src/example.ts', line: 15, evidence: 'A pre-existing call site ignores the result.', fix: 'Check the result.' };
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt({ findings: [
    { id: 'F1', severity: 'P1', path: 'src/example.ts', line: 12, trigger: 'Pass a list with one item to the guard.', evidence: 'The guard drops the last item.', fix: 'Use the inclusive bound.' }, outside] }));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, threads: 1 });
  const review = JSON.parse(postedInputs(fixture, '/reviews')[0]!.input);
  expect(review.comments).toHaveLength(1);
  expect(review.comments[0].line).toBe(12);
  expect(review.body).toContain('## Findings outside the diff');
  expect(review.body).toContain('F2 at src/example.ts:15');
  expect(review.body).not.toContain('F1 at');
});

test('a retry reuses the claim already on the PR instead of posting a second one', async () => {
  const claimUrl = 'https://github.com/example/repo-harness/pull/' + PUBLISH_PR + '#issuecomment-777';
  const claimBody = renderAcceptanceClaim(validateReviewPublishReceipt(publishReceipt()));
  const fixture = publishFixture(publishScenario({ existingComments: [{ body: claimBody, html_url: claimUrl }] }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).claim_url).toBe(claimUrl);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance claim'))).toHaveLength(0);
  expect(JSON.parse(postedInputs(fixture, '/issues/' + PUBLISH_PR + '/comments').find((entry) => entry.input !== '')!.input).body).toContain('Claim: ' + claimUrl);
});

test('a later conflicting claim for the same subject and round stops the retry even after an identical one', async () => {
  const claimBody = renderAcceptanceClaim(validateReviewPublishReceipt(publishReceipt({ risk_tier: 'low' })));
  const fixture = publishFixture(publishScenario({ existingComments: [
    { body: renderAcceptanceClaim(validateReviewPublishReceipt(publishReceipt())), html_url: 'https://github.com/example/repo-harness/pull/' + PUBLISH_PR + '#issuecomment-777' },
    { body: claimBody, html_url: 'https://github.com/example/repo-harness/pull/' + PUBLISH_PR + '#issuecomment-778' }] }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict', exit_code: 2, posted: [] });
  expect(fixture.gh.inputs().some((entry) => entry.input !== '')).toBe(false);
});

// A High round has two reviews of one subject (acceptor.md section 2.2): they publish in turn, each with its own claim (#2061).
test('a second reviewer agent of the same subject and round posts its own claim and record', async () => {
  const pass = (harness: string, actual_model: string) => publishReceipt({ reviewer: { harness, actual_model }, verdict: 'PASS', summary: 'No blocking finding.', findings: [] });
  const posted = (fixture: ReturnType<typeof publishFixture>) => postedInputs(fixture, '/issues/' + PUBLISH_PR + '/comments')
    .filter((entry) => entry.input !== '').map((entry) => (JSON.parse(entry.input) as { body: string }).body);
  const first = publishFixture();
  const gatekeeper = await runPublish(first, 'gatekeeper', pass('codex', 'gpt-5.1-codex'));
  expect(gatekeeper.status, gatekeeper.stderr).toBe(0);
  const firstClaim = JSON.parse(gatekeeper.stdout).claim_url as string;
  const [claimBody, recordBody] = posted(first);
  const second = publishFixture(publishScenario({ existingComments: [{ body: claimBody!, html_url: firstClaim }, { body: recordBody!, html_url: JSON.parse(gatekeeper.stdout).record_url }] }));
  const reviewer = await runPublish(second, 'reviewer', pass('claude', 'claude-opus-5-5'));
  expect(reviewer.status, reviewer.stderr).toBe(0);
  const secondClaim = JSON.parse(reviewer.stdout).claim_url as string;
  expect(secondClaim).not.toBe(firstClaim);
  expect(posted(second).map((body) => body.split('\n')[0])).toEqual(['repo-harness acceptance claim', 'repo-harness acceptance record']);
  expect([recordBody, posted(second)[1]].map((body) => body!.split('\n')[1])).toEqual(['Claim: ' + firstClaim, 'Claim: ' + secondClaim]);
});

test('a failure after the claim stops with review_publish_partial and the posted URLs', async () => {
  const fixture = publishFixture(publishScenario({ failPost: 'review' }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_partial', exit_code: 5 });
  expect(output.posted).toHaveLength(1);
  expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(1);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});

test('a POST with an unknown outcome exits 5 with the confirmed URLs and is not retried', async () => {
  const fixture = publishFixture(publishScenario({ unknownPost: 'review' }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_unknown', exit_code: 5, inspect_required: true });
  expect(output.posted).toHaveLength(1);
  expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(output.confirmed_urls).toEqual(output.posted);
  expect(output.message).toContain('inspection is required');
  expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(1);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});

test('a claim POST with no provider answer exits 5 with no confirmed URL and requires inspection', async () => {
  const fixture = publishFixture(publishScenario({ unknownPost: 'claim', unknownPostMode: 'timeout' }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_unknown', exit_code: 5, inspect_required: true, posted: [] });
  expect(output.confirmed_urls).toEqual([]);
  expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(0);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});

test('a POST transport failure with exit 1 and EOF reports the unknown outcome', async () => {
  const fixture = publishFixture(publishScenario({ unknownPost: 'review', unknownPostMode: 'transport' }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_unknown', exit_code: 5, inspect_required: true });
  expect(output.posted).toHaveLength(1);
  expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(output.message).toContain('gh: EOF');
  expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(1);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});

test('a record POST whose response fails URL validation exits 5 and keeps the confirmed URLs', async () => {
  const fixture = publishFixture(publishScenario({ unknownPost: 'record', unknownPostMode: 'bad_url' }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_unknown', exit_code: 5, inspect_required: true });
  expect(output.posted).toHaveLength(2);
  expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(output.posted[1]).toContain('#pullrequestreview-');
  expect(output.confirmed_urls).toEqual(output.posted);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(1);
});

test('a valid review URL with a wrong binding or state is retained in the unknown outcome', async () => {
  for (const reviewBinding of ['wrong_commit', 'wrong_state'] as const) {
    const fixture = publishFixture(publishScenario({ reviewBinding }));
    const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
    expect(result.status).toBe(5);
    const output = JSON.parse(result.stdout);
    expect(output).toMatchObject({ ok: false, error: 'review_publish_unknown', exit_code: 5, inspect_required: true });
    expect(output.posted).toHaveLength(2);
    expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
    expect(output.posted[1]).toContain('#pullrequestreview-');
    expect(output.confirmed_urls).toEqual(output.posted);
    expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(1);
    expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
  }
});

test('head movement between the claim and the review stops before the review', async () => {
  const moved = 'f'.repeat(40);
  const fixture = publishFixture(publishScenario({ headSequence: [PUBLISH_HEAD, moved] }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_partial', exit_code: 5 });
  expect(output.posted).toHaveLength(1);
  expect(output.posted[0]).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(output.message).toContain('head moved');
  expect(output.message).toContain('inspection is required');
  expect(fixture.gh.inputs().filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews')))).toHaveLength(0);
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});

test('head movement between the review and the record stops before the record', async () => {
  const moved = 'f'.repeat(40);
  const fixture = publishFixture(publishScenario({ headSequence: [PUBLISH_HEAD, PUBLISH_HEAD, moved] }));
  const result = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(result.status).toBe(5);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ ok: false, error: 'review_publish_partial', exit_code: 5 });
  expect(output.posted).toHaveLength(2);
  expect(output.posted[1]).toContain('#pullrequestreview-');
  expect(output.message).toContain('before the record');
  expect(fixture.gh.inputs().filter((entry) => entry.input.includes('repo-harness acceptance record'))).toHaveLength(0);
});


const seatPacket = (seat = 'gatekeeper', head = PUBLISH_HEAD, round = 1) => `Task: review PR #${PUBLISH_PR} at head ${head} (tier high, round ${round}), as the ${seat} of repo-harness-issue-flow. Review.`;
const seatLaunchPrompt = (seat?: string, head?: string) => `${seatPacket(seat, head)}\nReview launch: 92f69bad-a7d6-4f41-9e02-7d8825f7dbb0`;
const piLaunchArgv = (head = PUBLISH_HEAD, seat = 'gatekeeper') => ['/bin/zsh', '-lic', 'exec "$@"', '--', 'pi', '--model', 'm', seatLaunchPrompt(seat, head)];
const packetWriterLine = (family: string) => `\nWriter models from the head branch claims: ["neutral-writer"]. Writer model family: ${family}.`;
const PI_FOREGROUND_ARGV = ['pi', '', ''];

function seatFixture(texts: readonly string[] | null, options: { agentDir?: string; symlinkCwd?: boolean; seat?: string; head?: string } = {}) {
  const fixture = publishFixture();
  const home = join(fixture.root, 'home');
  const real = join(fixture.root, 'seat-real');
  mkdirSync(real, { recursive: true });
  const realCwd = realpathSync(real);
  let cwd = real;
  if (options.symlinkCwd) { cwd = join(fixture.root, 'seat-link'); symlinkSync(real, cwd); }
  const agentDir = options.agentDir ?? join(home, '.pi', 'agent');
  const directory = join(agentDir, 'sessions', '--' + realCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--');
  if (texts !== null) {
    mkdirSync(directory, { recursive: true });
    const lines = [JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: seatLaunchPrompt(options.seat, options.head) }] } }),
      ...texts.map((text) => JSON.stringify({ type: 'message', message: { role: 'assistant', model: 'gpt-5.1-codex', content: [{ type: 'text', text }] } }))];
    writeFileSync(join(directory, 'a.jsonl'), lines.join('\n') + '\n');
  }
  return { ...fixture, home, cwd, directory, head: options.head };
}

async function runCollect(fixture: ReturnType<typeof seatFixture>, agentDir?: string, seat = 'gatekeeper', terminal: {
  repository?: string; pr?: string; status?: string; name?: string;
  argv?: readonly string[] | null; foregroundArgv?: readonly string[]; agyBinding?: string; closed?: string[];
  /** The foreground process after the first terminal read; the launch recorded pid 1. */
  closingPid?: number;
} = {}) {
  const seen = (pid: number) => ({ address: 't9', cwd: fixture.cwd, status: terminal.status === undefined ? null : { state: terminal.status },
    argv: terminal.argv === undefined ? piLaunchArgv(fixture.head, seat) : terminal.argv,
    foreground: terminal.foregroundArgv === undefined ? null : { pid, name: terminal.name ?? 'pi', argv: terminal.foregroundArgv, cwd: fixture.cwd },
    labels: { 'repo-harness.seat': seat, 'repo-harness.repository': terminal.repository, 'repo-harness.pr': terminal.pr,
      [RH_LABEL.agyReview]: terminal.agyBinding, [RH_LABEL.agentPid]: '1' } }) as never;
  const hc = spyOn(herdrCore, 'hcGet').mockReturnValue(seen(terminal.closingPid ?? 1)).mockReturnValueOnce(seen(1));
  const ports = spyOn(herdrBoardPorts, 'boardHostPorts').mockReturnValue({
    seatTerminals: () => ({ status: 'observed', terminals: [] }),
    closeTerminal: (address: string) => { terminal.closed?.push(address); return { status: 'closed' }; },
  } as never);
  const previous = process.env.REPO_HARNESS_GH_BIN;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.REPO_HARNESS_GH_BIN = fixture.gh.bin;
  if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await runReview(fixture.home, ['collect', '--repo', fixture.root, '--seat', 't9', '--pr', String(PUBLISH_PR), '--json']);
  } finally {
    hc.mockRestore();
    ports.mockRestore();
    if (previous === undefined) delete process.env.REPO_HARNESS_GH_BIN; else process.env.REPO_HARNESS_GH_BIN = previous;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}

const receiptBlock = (receipt: unknown) => 'Done.\nRECEIPT-JSON\n```json\n' + JSON.stringify(receipt, null, 2) + '\n```\n';
const AGY_REVIEWER = { harness: 'agy', actual_model: 'gemini-helium-xhigh' };
const agyLine = (type: string, content: string, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ type, ...(type === 'PLANNER_RESPONSE' ? { model: AGY_REVIEWER.actual_model } : {}), ...fields, content }) + '\n';

function agySeatFixture(decoyPi: string | null = null) {
  const fixture = seatFixture(decoyPi === null ? null : [decoyPi]);
  const launch = randomUUID();
  const sessionId = 'review-conversation';
  const transcript = (session: string) => join(fixture.home, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs', 'transcript_full.jsonl');
  const ownTranscript = transcript(sessionId);
  mkdirSync(dirname(ownTranscript), { recursive: true });
  const packet = (head = PUBLISH_HEAD, round = 1) => seatPacket('gatekeeper', head, round) + AGY_REVIEW_LAUNCH_LINE + launch;
  const record = (path = ownTranscript) => recordAgyReviewSession(launch, { sessionId, transcriptPath: path }, { HOME: fixture.home });
  const collect = (head = PUBLISH_HEAD, seat = 'gatekeeper', repository = PUBLISH_REPOSITORY, round = 1) => runCollect(fixture, undefined, seat, {
    repository, pr: String(PUBLISH_PR), name: 'agy', foregroundArgv: ['agy', AGY_REVIEW_PROMPT_OPTION, packet(head, round)],
    agyBinding: `${launch} ${seatPacket('gatekeeper', head, round)}`,
  });
  return { ...fixture, launch, transcript, ownTranscript, packet, record, collect };
}

async function observeFileOpens<T>(run: () => Promise<T>) {
  const opened: string[] = [];
  const open = fs.openSync;
  const read = fs.readFileSync;
  const opening = spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
    opened.push(String(args[0]));
    return open(...args);
  });
  const reading = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    opened.push(String(args[0]));
    return read(...args);
  }) as typeof fs.readFileSync);
  try {
    return { result: await run(), opened };
  } finally {
    opening.mockRestore();
    reading.mockRestore();
  }
}

test('collect publishes only the native agy fallback receipt from its recorded conversation', async () => {
  const f = agySeatFixture();
  const decoy = join(f.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const other = f.transcript('parallel-conversation');
  mkdirSync(dirname(other), { recursive: true });
  const own = receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, summary: 'Receipt of the selected launch.' }));
  const competing = receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, summary: 'Receipt of a different launch.' }));
  writeFileSync(decoy, 'decoy token');
  writeFileSync(other, agyLine('PLANNER_RESPONSE', competing));
  recordAgyReviewSession(randomUUID(), { sessionId: 'parallel-conversation', transcriptPath: other }, { HOME: f.home });
  writeFileSync(f.ownTranscript, agyLine('USER_INPUT', f.packet()) + agyLine('PLANNER_RESPONSE', own) + agyLine('SYSTEM_MESSAGE', competing));
  f.record();

  const { result, opened } = await observeFileOpens(f.collect);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, pr: PUBLISH_PR, head_sha: PUBLISH_HEAD, round: 1 });
  expect(opened).toContain(f.ownTranscript);
  expect(opened).not.toContain(other);
  expect(opened).not.toContain(decoy);
  const posted = f.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain('Seat: gatekeeper');
  expect(posted).toContain('agy (gemini-helium-xhigh)');
  expect(posted).toContain('Receipt of the selected launch.');
  expect(posted).not.toContain('Receipt of a different launch.');
});

test.each([
  { field: 'round', receipt: { round: 1 } },
  { field: 'tier', receipt: { round: 2, risk_tier: 'medium' } },
])('collect refuses an agy receipt with a different $field from the launch packet', async ({ field, receipt }) => {
  const f = agySeatFixture();
  writeFileSync(f.ownTranscript, agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, ...receipt }))));
  f.record();
  const result = await f.collect(PUBLISH_HEAD, 'gatekeeper', PUBLISH_REPOSITORY, 2);
  expect(result.status, result.stdout).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ error: 'review_receipt_invalid', message: expect.stringContaining(`packet ${field}`), posted: [] });
  expect(f.gh.calls().some(args => args.includes('POST'))).toBe(false);
});

test('collect routes a shell foreground by its agy review binding before any Pi read', async () => {
  const f = agySeatFixture(receiptBlock(publishReceipt()));
  writeFileSync(f.ownTranscript, agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER }))));
  f.record();
  const collectFromShell = (agyBinding: string) => observeFileOpens(() => runCollect(f, undefined, 'gatekeeper', {
    repository: PUBLISH_REPOSITORY, pr: String(PUBLISH_PR), name: 'zsh', foregroundArgv: ['zsh', '-li'], agyBinding,
  }));
  const incomplete = await collectFromShell(f.launch);
  expect(incomplete.result.status, incomplete.result.stdout).toBe(2);
  expect(JSON.parse(incomplete.result.stdout)).toMatchObject({ error: 'review_receipt_invalid', posted: [] });
  expect(incomplete.opened).not.toContain(join(f.directory, 'a.jsonl'));
  expect(f.gh.calls().some(args => args.includes('POST'))).toBe(false);

  const bound = await collectFromShell(`${f.launch} ${seatPacket()}`);
  expect(bound.result.status, bound.result.stdout + bound.result.stderr).toBe(0);
  expect(bound.opened).toContain(f.ownTranscript);
  expect(bound.opened).not.toContain(join(f.directory, 'a.jsonl'));
  expect(f.gh.inputs().map(({ input }) => input).join('\n')).toContain('agy (gemini-helium-xhigh)');
});

test('collect refuses an agy receipt superseded by a model error', async () => {
  const f = agySeatFixture();
  const receipt = receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, verdict: 'PASS', findings: [] }));
  writeFileSync(f.ownTranscript, agyLine('PLANNER_RESPONSE', receipt) + agyLine('ERROR_MESSAGE', 'Model failed'));
  f.record();
  const result = await f.collect();
  expect(result.status, result.stdout).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ error: 'review_receipt_invalid', message: expect.stringContaining('no RECEIPT-JSON block'), posted: [] });
  expect(f.gh.calls().some(args => args.includes('POST'))).toBe(false);
});

test('collect refuses malformed, unbound and unsafe agy transcripts before publication', async () => {
  const good = receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER }));
  const cases = [
    { label: 'missing native record', record: false, message: 'session record is missing' },
    { label: 'user text', contents: agyLine('USER_INPUT', good), message: 'no RECEIPT-JSON block' },
    { label: 'bad JSON', contents: agyLine('PLANNER_RESPONSE', 'RECEIPT-JSON\n{'), message: 'final RECEIPT-JSON block does not decode' },
    { label: 'later malformed reply', contents: agyLine('PLANNER_RESPONSE', good) + agyLine('PLANNER_RESPONSE', 'RECEIPT-JSON\n{'), message: 'final RECEIPT-JSON block does not decode' },
    { label: 'malformed final block in the same reply', contents: agyLine('PLANNER_RESPONSE', `${good}RECEIPT-JSON:\n{"round": `), message: 'final RECEIPT-JSON block does not decode' },
    { label: 'retired receipt protocol', contents: agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, protocol: 1 }))), message: 'protocol must be 3' },
    { label: 'other harness', contents: agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt())), message: 'must name reviewer.harness agy' },
    { label: 'other subject', contents: agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER, subject_sha: 'b'.repeat(40) }))), message: 'not the packet head' },
    { label: 'other seat', seat: 'reviewer', message: 'no complete agy review launch packet' },
    { label: 'other repository', repository: '987', message: 'belongs to a different repository' },
    { label: 'earlier head', head: 'b'.repeat(40), code: 'review_subject_stale', message: 'the agy launch packet is for' },
    { label: 'credential path', path: 'token', message: 'must name a native transcript' },
    { label: 'credential symlink', path: 'link', message: 'is not a regular transcript' },
    { label: 'other conversation path', path: 'other', message: 'outside the conversation logs' },
    { label: 'two conversations', path: 'ambiguous', message: 'expected one agy review session record, found 2' },
  ];
  for (const row of cases) {
    const f = agySeatFixture();
    const decoy = join(f.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    writeFileSync(decoy, agyLine('PLANNER_RESPONSE', good));
    const other = f.transcript('another-session');
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, agyLine('PLANNER_RESPONSE', good));
    if (row.path === 'link') symlinkSync(decoy, f.ownTranscript);
    else writeFileSync(f.ownTranscript, row.contents ?? agyLine('PLANNER_RESPONSE', good));
    const recordedPath = row.path === 'token' ? decoy : f.ownTranscript;
    if (row.record !== false) f.record(row.path === 'other' ? other : recordedPath);
    if (row.path === 'ambiguous') recordAgyReviewSession(f.launch, { sessionId: 'another-session', transcriptPath: other }, { HOME: f.home });
    const { result, opened } = await observeFileOpens(() => f.collect(row.head, row.seat, row.repository));
    expect(opened, row.label).not.toContain(decoy);
    expect(opened, row.label).not.toContain(other);
    if (row.contents === undefined) expect(opened, row.label).not.toContain(f.ownTranscript);
    expect(result.status, row.label).toBe(2);
    const reply = JSON.parse(result.stdout);
    expect(reply, row.label).toMatchObject({ ok: false, error: row.code ?? 'review_receipt_invalid', posted: [] });
    expect(reply.message, row.label).toContain(row.message);
    expect(f.gh.calls().some(args => args.includes('POST')), row.label).toBe(false);
  }
});

test('watcher reads a bound Antigravity receipt without GitHub', () => {
  const fixture = agySeatFixture();
  writeFileSync(fixture.ownTranscript, agyLine('PLANNER_RESPONSE', receiptBlock(publishReceipt({ reviewer: AGY_REVIEWER }))));
  fixture.record();
  const home = spyOn(accountHome, 'osAccountHome').mockReturnValue(fixture.home);
  const hc = spyOn(herdrCore, 'hcGet').mockReturnValue({
    address: 't9', name: null, state: 'live', turn: 1, pid: 1, cwd: fixture.cwd, status: { state: 'done' }, reason: null,
    foreground: null,
    labels: { [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: String(PUBLISH_PR),
      [RH_LABEL.repository]: PUBLISH_REPOSITORY, [RH_LABEL.agyReview]: `${fixture.launch} ${seatPacket()}` },
  });
  try {
    const read = readSeatReceipt({ seat: 't9', prNumber: PUBLISH_PR, repoRoot: fixture.root, ghBin: fixture.gh.bin }, agyReviewSource, Number(PUBLISH_REPOSITORY));
    expect(read.receipt).toMatchObject({ subject_sha: PUBLISH_HEAD, reviewer: AGY_REVIEWER });
    expect(fixture.gh.calls()).toEqual([]);
  } finally {
    hc.mockRestore();
    home.mockRestore();
  }
});

test('watcher receipt reading uses the local launch head and publication still refuses a stale head', () => {
  const launchHead = 'b'.repeat(40);
  const fixture = seatFixture([receiptBlock(publishReceipt({ subject_sha: launchHead }))], { head: launchHead });
  const repositoryId = 1001;
  const home = spyOn(accountHome, 'osAccountHome').mockReturnValue(fixture.home);
  const terminal = {
    address: 't9', name: null, state: 'live', turn: 1, pid: 1, cwd: fixture.cwd, status: { state: 'done' }, reason: null,
    argv: piLaunchArgv(launchHead),
    foreground: { pid: 1, name: 'pi', argv: PI_FOREGROUND_ARGV, cwd: fixture.cwd },
    labels: { 'repo-harness.seat': 'gatekeeper', 'repo-harness.pr': String(PUBLISH_PR), 'repo-harness.repository': String(repositoryId) },
  } satisfies herdrCore.HcTerminal;
  const unboundTerminal = { ...terminal, argv: ['/bin/zsh'], foreground: { ...terminal.foreground, argv: ['pi', seatPacket('gatekeeper', launchHead)] } };
  const hc = spyOn(herdrCore, 'hcGet').mockReturnValueOnce(terminal).mockReturnValueOnce(unboundTerminal);
  try {
    const input = { seat: 't9', prNumber: PUBLISH_PR, repoRoot: fixture.root, ghBin: fixture.gh.bin };
    const read = readSeatReceipt(input, agyReviewSource, repositoryId);
    expect(read.receipt.subject_sha).toBe(launchHead);
    expect(fixture.gh.calls()).toEqual([]);
    expect(() => publishSeatReceipt(input, read, () => { throw new Error('stale review cannot close a terminal'); })).toThrow(/is not the PR head/);
    expect(fixture.gh.calls().some(args => args.includes('POST'))).toBe(false);

    expect(() => readSeatReceipt(input, agyReviewSource, repositoryId)).toThrow('the terminal has no launch prompt for this review seat and PR');
  } finally {
    hc.mockRestore();
    home.mockRestore();
  }
});

// The Windows fake uses environment paths. Bind them to its executable, as the POSIX fixture does, outside the worker.
function receiptProvider(fixture: ReturnType<typeof seatFixture>): string {
  if (process.platform !== 'win32') return fixture.gh.bin;
  const script = join(fixture.root, 'receipt-provider.ts');
  const paths = Object.fromEntries(['FAKE_GH_SCENARIO', 'FAKE_GH_LOG', 'FAKE_GH_INPUT_LOG', 'FAKE_GH_READBACKS', 'FAKE_GH_PR_VIEWS']
    .map(name => [name, process.env[name]]));
  writeFileSync(script, `
    import { spawnSync } from 'node:child_process';
    const child = spawnSync(${JSON.stringify(fixture.gh.bin)}, process.argv.slice(2), {
      env: { ...process.env, ...${JSON.stringify(paths)} }, stdio: 'inherit',
    });
    process.exit(child.status ?? 1);
  `);
  return compileNativeTestExecutable(fixture.root, 'receipt-provider', script);
}

test.each(['slot acquired', 'stop during review', 'stop during record', 'unknown POST'] as const)('Supervisor PASS yields under the publication lock (%s)', async scenario => {
  const fixture = seatFixture([receiptBlock(publishReceipt({ verdict: 'PASS', findings: [] }))]);
  const arrivedFile = join(fixture.root, 'arrived');
  const releaseFile = join(fixture.root, 'release');
  const finalPost = scenario === 'stop during record';
  fixture.gh.setScenario(publishScenario({
    postBarrier: { stage: finalPost ? 'record' : 'review', arrivedFile, releaseFile },
    unknownPost: scenario === 'unknown POST' ? 'review' : undefined,
  }));
  const env = { HOME: fixture.home, REPO_HARNESS_HOME: join(fixture.home, 'harness'), REPO_HARNESS_GH_BIN: receiptProvider(fixture) };
  const stop = new AbortController();
  let held = false;
  const host = withExecutionSlots({
    ...herdrBoardPorts.boardHostPorts({ env }),
    seatTerminals: () => ({ status: 'observed', terminals: [{
      address: 't9', state: 'live', name: null, agent: null, agent_pid: null, turn: 1, cwd: fixture.cwd, where: null,
      status: 'done', status_kind: null, status_msg: null, status_ms: 1, labels: { seat: 'gatekeeper', pr: String(PUBLISH_PR) },
    }] }),
    closeTerminal: () => { throw new Error('must not close a held or unpublished seat'); },
  }, repository_id => ({ status: 'observed', slots: held ? [{
    repository_id, hc_address: 't9', thread_id: 'review', role: 'gatekeeper', wake_id: 'wake', assignment_id: 'assignment', session_id: 'session',
  }] : [] }));
  host.seatTerminals(PUBLISH_REPOSITORY);
  const home = spyOn(accountHome, 'osAccountHome').mockReturnValue(fixture.home);
  const hc = spyOn(herdrCore, 'hcGet').mockReturnValue({
    address: 't9', name: null, state: 'live', turn: 1, pid: 1, cwd: fixture.cwd, status: { state: 'done' }, reason: null,
    argv: piLaunchArgv(), foreground: { pid: 1, name: 'pi', argv: PI_FOREGROUND_ARGV, cwd: fixture.cwd },
    labels: { [RH_LABEL.seat]: 'gatekeeper', [RH_LABEL.pr]: String(PUBLISH_PR), [RH_LABEL.repository]: PUBLISH_REPOSITORY, [RH_LABEL.agentPid]: '1' },
  });
  const input = { seat: 't9', prNumber: PUBLISH_PR, repoRoot: fixture.root, env };
  try {
    const read = readSeatReceipt(input, agyReviewSource, Number(PUBLISH_REPOSITORY));
    const publication = publishSeatReceiptAsync(input, read, address => {
      expect(address).toBe('t9');
      return host.closeTerminal(address);
    }, stop.signal);
    try {
      await waitForSignal(() => existsSync(arrivedFile), 'locked provider POST');
      expect(fs.readdirSync(join(env.REPO_HARNESS_HOME, 'review-publish'))).toHaveLength(1);
      expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: finalPost ? 1 : 0 });
      if (scenario === 'stop during review' || finalPost) stop.abort();
      held = scenario === 'slot acquired';
    } finally {
      writeFileSync(releaseFile, 'go');
    }
    const published = scenario === 'slot acquired' || finalPost;
    if (published) {
      expect(await publication).toMatchObject({ ok: true, reviewer_model: read.reviewer_model,
        seat_close: { outcome: 'kept', reason: finalPost ? 'watch_stopped' : 'execution_slot_held' } });
    } else {
      const failure = await publication.catch(error => error);
      expect(failure).toBeInstanceOf(ReviewPublishError);
      expect(failure).toMatchObject(scenario === 'stop during review'
        ? { code: 'review_publish_partial', exitCode: 5, posted: [expect.any(String), expect.any(String)] }
        : { code: 'review_publish_unknown', exitCode: 5, posted: [expect.any(String)], details: { inspect_required: true } });
    }
    expect(fs.readdirSync(join(env.REPO_HARNESS_HOME, 'review-publish'))).toEqual([]);
    expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: published ? 1 : 0 });
  } finally {
    hc.mockRestore();
    home.mockRestore();
  }
});

test('collect publishes the last RECEIPT-JSON block of the seat session', async () => {
  const fixture = seatFixture([receiptBlock(publishReceipt({ subject_sha: 'b'.repeat(40) })), receiptBlock(publishReceipt())]);
  const result = await runCollect(fixture);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, pr: PUBLISH_PR, head_sha: PUBLISH_HEAD, round: 1, threads: 1, seat_close: { outcome: 'kept', reason: 'other_pr' } });
});

test.each([
  { name: 'done with a matching packet', status: 'done', argv: piLaunchArgv(), error: null, closes: true },
  { name: 'done with an earlier head', status: 'done', argv: piLaunchArgv('b'.repeat(40)), error: 'review_subject_stale', closes: false },
  { name: 'done with a foreground-only packet', status: 'done', argv: ['/bin/zsh'], foregroundArgv: ['pi', seatPacket()], error: 'review_receipt_invalid', closes: false },
  { name: 'done without launch argv', status: 'done', argv: null, error: 'review_receipt_invalid', closes: false },
  { name: 'working with a matching packet', status: 'working', argv: piLaunchArgv(), error: null, closes: false, kept: 'seat_not_done' },
  { name: 'done and another program follows in its shell', status: 'done', argv: piLaunchArgv(), closingPid: 2, error: null, closes: false, kept: 'foreground_unbound' },
])('collect binds a Pi seat to its launch when $name', async ({ status, argv, foregroundArgv, closingPid, error, closes, kept }) => {
  const closed: string[] = [];
  const fixture = seatFixture([receiptBlock(publishReceipt())]);
  const result = await runCollect(fixture, undefined, 'gatekeeper', {
    pr: String(PUBLISH_PR), status, argv, foregroundArgv: foregroundArgv ?? PI_FOREGROUND_ARGV, closingPid, closed,
  });
  if (error !== null) {
    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ error, posted: [] });
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).seat_close).toEqual(closes ? { outcome: 'closed' } : { outcome: 'kept', reason: kept });
  }
  expect(closed).toEqual(closes ? ['t9'] : []);
});

test('collect fails closed on a missing record, block, bad JSON, invalid receipt and stale subject', async () => {
  const cases: [string, readonly string[] | null, string, string][] = [
    ['missing session', null, 'review_receipt_invalid', 'session record is missing'],
    ['no block', ['no receipt here'], 'review_receipt_invalid', 'no RECEIPT-JSON block'],
    ['bad JSON', ['RECEIPT-JSON\n{"protocol": '], 'review_receipt_invalid', 'decodes to a repo-harness-review-publish-receipt object'],
    ['not a receipt', ['RECEIPT-JSON\n{"protocol": 1}'], 'review_receipt_invalid', 'decodes to a repo-harness-review-publish-receipt object'],
    ['top-level array', ['RECEIPT-JSON\n' + JSON.stringify([publishReceipt()])], 'review_receipt_invalid', 'decodes to a repo-harness-review-publish-receipt object'],
    ['invalid receipt', ['RECEIPT-JSON\n' + JSON.stringify(publishReceipt({ protocol: 1 }))], 'review_receipt_invalid', ''],
    ['stale subject', [receiptBlock(publishReceipt({ subject_sha: 'b'.repeat(40) }))], 'review_subject_stale', ''],
    ['receipt for another head than its packet', [receiptBlock(publishReceipt({ subject_sha: 'b'.repeat(40) }))], 'review_receipt_invalid', 'not the packet head'],
  ];
  for (const [label, texts, code, message] of cases) {
    const fixture = seatFixture(texts, label === 'stale subject' ? { head: 'b'.repeat(40) } : {});
    const result = await runCollect(fixture);
    expect(result.status, label).toBe(2);
    expect(JSON.parse(result.stdout), label).toMatchObject({ ok: false, error: code, posted: [] });
    expect(JSON.parse(result.stdout).message, label).toContain(message);
    expect(fixture.gh.calls().some((args) => args.includes('POST')), label).toBe(false);
  }
});

test('collect binds the terminal launch packet across Pi, Claude and Codex records', async () => {
  const line = (role: string, text: string) => JSON.stringify({ message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } }) + '\n';
  const OLD_HEAD = 'b'.repeat(40);
  const session = (seat: string, head: string, receiptHead = head) => line('user', seatLaunchPrompt(seat, head)) + line('assistant', receiptBlock(publishReceipt({ subject_sha: receiptHead })));
  const newer = (path: string) => { const future = new Date(Date.now() + 60_000); utimesSync(path, future, future); };

  // Two Pi gatekeeper seats and an earlier round share one worktree; the other seat's and the earlier round's sessions are newer.
  const pi = seatFixture([receiptBlock(publishReceipt())]);
  for (const [name, text] of [['fallback.jsonl', session('gatekeeper-fallback', PUBLISH_HEAD)], ['round0.jsonl', session('gatekeeper', OLD_HEAD)]] as const) {
    writeFileSync(join(pi.directory, name), text);
    newer(join(pi.directory, name));
  }
  // An aborted attempt has its own packet and cannot claim the selected launch.
  writeFileSync(join(pi.directory, 'aborted.jsonl'), line('user', seatLaunchPrompt().replace('92f69bad', '983e01cb')) + line('assistant', 'I stopped early.'));
  const own = await runCollect(pi);
  expect(own.status, own.stderr).toBe(0);
  expect(JSON.parse(own.stdout)).toMatchObject({ ok: true, head_sha: PUBLISH_HEAD });
  const fallback = await runCollect(pi, undefined, 'gatekeeper-fallback');
  expect(fallback.status, fallback.stderr).toBe(0);

  // Claude Code: string user content under CLAUDE_CONFIG_DIR/projects, with a hook entry before the packet.
  const claude = seatFixture(null);
  const configDir = join(claude.root, 'claude-config');
  const projectDir = join(configDir, 'projects', realpathSync(claude.cwd).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 's.jsonl'), line('user', '<system-reminder>x</system-reminder>') + session('reviewer', PUBLISH_HEAD));
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const result = await runCollect(claude, undefined, 'reviewer');
    expect(result.status, result.stderr).toBe(0);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }

  // Codex: a rollout under CODEX_HOME/sessions/<date> whose session_meta names the cwd; other cwds are skipped.
  const codex = seatFixture(null);
  const codexHome = join(codex.root, 'codex-home');
  const day = join(codexHome, 'sessions', '2026', '11', '16');
  mkdirSync(day, { recursive: true });
  const item = (role: string, kind: string, text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: kind, text }] } }) + '\n';
  const meta = (cwd: string) => JSON.stringify({ type: 'session_meta', payload: { cwd, base_instructions: { text: 'x'.repeat(100_000) } } }) + '\n';
  writeFileSync(join(day, 'rollout-a.jsonl'), meta(realpathSync(codex.cwd)) + item('user', 'input_text', '# AGENTS.md') + item('user', 'input_text', seatLaunchPrompt()) + item('assistant', 'output_text', receiptBlock(publishReceipt())));
  writeFileSync(join(day, 'rollout-b.jsonl'), meta(tmpdir()) + item('user', 'input_text', seatLaunchPrompt()));
  process.env.CODEX_HOME = codexHome;
  try {
    const result = await runCollect(codex);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, head_sha: PUBLISH_HEAD });
    // Two sessions that received the exact same launch packet are ambiguous.
    writeFileSync(join(day, 'rollout-c.jsonl'), meta(realpathSync(codex.cwd)) + item('user', 'input_text', seatLaunchPrompt()) + item('assistant', 'output_text', receiptBlock(publishReceipt())));
    const ambiguous = await runCollect(codex);
    expect(ambiguous.status).toBe(2);
    expect(JSON.parse(ambiguous.stdout).message).toContain('2 sessions');
  } finally { delete process.env.CODEX_HOME; }
});

test('collect selects the requested terminal after a rerun on the same head', async () => {
  const selected = seatLaunchPrompt();
  const other = selected.replace('92f69bad', '983e01cb');
  const fixture = seatFixture([]);
  const session = (packet: string, summary: string) => [
    JSON.stringify({ message: { role: 'user', content: packet } }),
    JSON.stringify({ message: { role: 'assistant', content: receiptBlock(publishReceipt({ summary })) } }),
  ].join('\n');
  writeFileSync(join(fixture.directory, 'a.jsonl'), session(other, 'Earlier launch receipt.'));
  writeFileSync(join(fixture.directory, 'b.jsonl'), session(selected, 'Selected launch receipt.'));
  const result = await runCollect(fixture, undefined, 'gatekeeper', { argv: [...piLaunchArgv().slice(0, -1), selected] });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain('Selected launch receipt.');
  expect(posted).not.toContain('Earlier launch receipt.');
});

test('collect reads a review packet delivered after the selected terminal starts', async () => {
  const fixture = seatFixture([]);
  const launch = 'Wait for the review packet.\nReview launch: 983e01cb-6af6-4793-9c79-6122830ca3f4';
  const packet = seatPacket('reviewer');
  const line = (role: string, content: string) => JSON.stringify({ message: { role, content } }) + '\n';
  const session = (prompt: string, summary: string) => line('user', prompt) + line('assistant', 'Ready.') + line('user', packet)
    + line('assistant', receiptBlock(publishReceipt({ summary })));
  writeFileSync(join(fixture.directory, 'a.jsonl'), session(launch, 'Selected manual review receipt.'));
  writeFileSync(join(fixture.directory, 'b.jsonl'), session(launch.replace('983e01cb', '92f69bad'), 'Other manual review receipt.'));
  const result = await runCollect(fixture, undefined, 'reviewer', {
    pr: String(PUBLISH_PR), status: 'done', argv: [...piLaunchArgv().slice(0, -1), launch],
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain('Selected manual review receipt.');
  expect(posted).not.toContain('Other manual review receipt.');
  expect(JSON.parse(result.stdout).seat_close).toEqual({ outcome: 'kept', reason: 'launch_unbound' });
});

test('collect reads the actual model from the reviewed turn of a Pi session log and replaces a different self-report', async () => {
  const fixture = seatFixture(null);
  mkdirSync(fixture.directory, { recursive: true });
  const observed = 'neutral-pi-log-model';
  const reported = 'neutral-pi-self-model';
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const entry = (id: string, role: string, model: string | null, content: unknown) => JSON.stringify({
    type: 'message', id, parentId: null, timestamp: '2026-12-19T00:00:00.000Z',
    message: {
      role, timestamp: 1, content,
      ...(role === 'assistant' && model !== null ? { api: 'neutral-api', provider: 'neutral-provider', model, usage, stopReason: 'stop' } : {}),
      ...(role === 'toolResult' ? { toolCallId: 'call-neutral', toolName: 'read', isError: false } : {}),
    },
  });
  const user = (id: string, text: string) => entry(id, 'user', null, [{ type: 'text', text }]);
  const assistant = (id: string, text: string, model: string) => entry(id, 'assistant', model, [{ type: 'text', text }]);
  writeFileSync(join(fixture.directory, 'pi.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'neutral-pi-session', timestamp: '2026-12-19T00:00:00.000Z', cwd: realpathSync(fixture.cwd) }),
    JSON.stringify({ type: 'model_change', id: 'mc0', parentId: null, timestamp: '2026-12-19T00:00:00.000Z', provider: 'neutral-provider', modelId: observed }),
    user('u0', 'Earlier question'), assistant('a0', 'Earlier answer', 'neutral-pi-other-turn'),
    user('u1', seatLaunchPrompt()), assistant('a1', 'Working', observed),
    entry('t1', 'toolResult', null, [{ type: 'text', text: 'neutral tool output' }]),
    assistant('a2', receiptBlock(publishReceipt({ reviewer: { harness: 'pi', actual_model: reported } })), observed),
  ].join('\n') + '\n');
  const result = await runCollect(fixture);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.reviewer_model).toEqual({
    source: 'session_log', actual_model: observed, reported_model: reported, differs: true,
    notice: expect.stringContaining(observed), model_relation: 'unknown', reported_relation: 'different-family',
  });
  expect(output.reviewer_model.notice).toContain(reported);
  expect(output.reviewer_model.notice).toContain('log wins');
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain(`pi (${observed})`);
  expect(posted).not.toContain(reported);
});

test('collect reads the actual model from the reviewed turn of a Claude Code session log, ignores sidechains, and replaces a different self-report', async () => {
  const fixture = seatFixture(null);
  const configDir = join(fixture.root, 'claude-home');
  const projectDir = join(configDir, 'projects', realpathSync(fixture.cwd).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  const observed = 'neutral-claude-log-model';
  const reported = 'neutral-claude-self-model';
  const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'user', sessionId: 'neutral-claude-session', uuid: randomUUID(), ...extra, message: { role: 'user', content },
  }) + '\n';
  const assistant = (text: string, model: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    type: 'assistant', sessionId: 'neutral-claude-session', uuid: randomUUID(), requestId: 'req-neutral', ...extra,
    message: {
      id: 'msg-neutral', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }],
      stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
    },
  }) + '\n';
  writeFileSync(join(projectDir, 's.jsonl'), [
    user('Earlier question'),
    assistant('Earlier answer', 'neutral-claude-other-turn'),
    user([{ type: 'text', text: seatLaunchPrompt() }]),
    assistant('Working', observed),
    user([{ type: 'tool_result', tool_use_id: 'toolu_neutral', content: 'neutral tool output' }], { toolUseResult: { stdout: 'neutral' } }),
    assistant('Subagent work', 'neutral-claude-sidechain-model', { isSidechain: true }),
    assistant('API Error: neutral retry', '<synthetic>', { isApiErrorMessage: true }),
    assistant(receiptBlock(publishReceipt({ reviewer: { harness: 'claude', actual_model: reported } })), observed),
  ].join(''));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  let result;
  try { result = await runCollect(fixture); } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
  }
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.reviewer_model).toMatchObject({
    source: 'session_log', actual_model: observed, reported_model: reported, differs: true,
  });
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain(`claude (${observed})`);
  expect(posted).not.toContain(reported);
});

test('collect reads the actual model from the reviewed turn of a Codex rollout and replaces a different self-report', async () => {
  const fixture = seatFixture(null);
  const codexHome = join(fixture.root, 'codex-home');
  const day = join(codexHome, 'sessions', '2026', '12', '19');
  mkdirSync(day, { recursive: true });
  const observed = 'neutral-codex-log-model';
  const reported = 'neutral-codex-self-model';
  const cwd = realpathSync(fixture.cwd);
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-12-19T00:00:00.000Z', type, payload }) + '\n';
  const message = (role: string, kind: string, text: string) => line('response_item', { type: 'message', role, content: [{ type: kind, text }] });
  writeFileSync(join(day, 'rollout-neutral.jsonl'), [
    line('session_meta', { id: 'neutral-codex-session', timestamp: '2026-12-19T00:00:00.000Z', cwd, originator: 'codex_cli_rs', cli_version: '0.0.0-neutral', model_provider: 'neutral-provider' }),
    line('event_msg', { type: 'task_started', turn_id: 'turn-earlier' }),
    line('turn_context', { cwd, turn_id: 'turn-earlier', model: 'neutral-codex-other-turn', effort: 'high', summary: 'auto' }),
    message('user', 'input_text', 'Earlier question'),
    message('assistant', 'output_text', 'Earlier answer'),
    line('event_msg', { type: 'task_started', turn_id: 'turn-review' }),
    line('turn_context', { cwd, turn_id: 'turn-review', model: observed, effort: 'high', summary: 'auto' }),
    message('user', 'input_text', seatLaunchPrompt()),
    message('assistant', 'output_text', receiptBlock(publishReceipt({ reviewer: { harness: 'codex', actual_model: reported } }))),
    line('token_usage_record', { turn_id: 'turn-review', model: observed, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
  ].join(''));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  let result;
  try { result = await runCollect(fixture); } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
  }
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.reviewer_model).toMatchObject({
    source: 'session_log', actual_model: observed, reported_model: reported, differs: true,
  });
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain(`codex (${observed})`);
  expect(posted).not.toContain(reported);
});

test('collect reads the actual model from the reviewed turn of an agy transcript and replaces a different self-report', async () => {
  const fixture = agySeatFixture();
  const observed = 'neutral-agy-log-model';
  const reported = 'neutral-agy-self-model';
  const line = (type: string, fields: Record<string, unknown>) => JSON.stringify({
    type, created_at: '2026-12-19T00:00:00Z', source: 'MODEL', status: 'DONE', step_index: 1, ...fields,
  }) + '\n';
  writeFileSync(fixture.ownTranscript, [
    line('USER_INPUT', { source: 'USER', step_index: 0, content: 'Earlier question' }),
    line('PLANNER_RESPONSE', { model: 'neutral-agy-other-turn', content: 'Earlier answer', input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 }),
    line('USER_INPUT', { source: 'USER', step_index: 2, content: fixture.packet() }),
    line('PLANNER_RESPONSE', { model: observed, content: '', tool_calls: [{ name: 'view_file' }], input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 }),
    line('PLANNER_RESPONSE', { model: observed, content: receiptBlock(publishReceipt({ reviewer: { harness: 'agy', actual_model: reported } })), input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 }),
  ].join(''));
  fixture.record();
  const result = await fixture.collect();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output.reviewer_model).toMatchObject({
    source: 'session_log', actual_model: observed, reported_model: reported, differs: true,
  });
  const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
  expect(posted).toContain(`agy (${observed})`);
  expect(posted).not.toContain(reported);
});

test('collect records null actual_model when the reviewed turn names no model or more than one', async () => {
  const reported = 'neutral-self-model';
  const piResult = async (models: readonly string[]) => {
    const fixture = seatFixture(null);
    mkdirSync(fixture.directory, { recursive: true });
    const entry = (role: string, model: string | null, content: unknown) => JSON.stringify({
      type: 'message', id: randomUUID(), parentId: null, timestamp: '2026-12-19T00:00:00.000Z',
      message: {
        role, timestamp: 1, content,
        ...(role === 'assistant' ? {
          api: 'neutral-api', provider: 'neutral-provider', stopReason: 'stop',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } : {}),
        ...(model === null ? {} : { model }),
      },
    });
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'neutral-pi-session', timestamp: '2026-12-19T00:00:00.000Z', cwd: realpathSync(fixture.cwd) }),
      entry('user', null, [{ type: 'text', text: seatLaunchPrompt() }]),
      ...models.map((model) => entry('assistant', model, [{ type: 'text', text: 'Working' }])),
      entry('assistant', models.at(-1) ?? null, [{ type: 'text', text: receiptBlock(publishReceipt({ reviewer: { harness: 'pi', actual_model: reported } })) }]),
    ];
    writeFileSync(join(fixture.directory, 'pi.jsonl'), lines.join('\n') + '\n');
    const result = await runCollect(fixture);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.reviewer_model).toMatchObject({ actual_model: null, reported_model: reported, differs: true });
    expect(output.reviewer_model.notice).toContain('no single model');
    const posted = fixture.gh.inputs().map(({ input }) => input).join('\n');
    expect(posted).toContain('pi (unobserved)');
    expect(posted).not.toContain(reported);
  };
  await piResult([]);
  await piResult(['neutral-pi-model-a', 'neutral-pi-model-b']);

  // Codex: two turn_context models in one turn are ambiguous.
  {
    const fixture = seatFixture(null);
    const codexHome = join(fixture.root, 'codex-home');
    const day = join(codexHome, 'sessions', '2026', '12', '19');
    mkdirSync(day, { recursive: true });
    const cwd = realpathSync(fixture.cwd);
    const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-12-19T00:00:00.000Z', type, payload }) + '\n';
    writeFileSync(join(day, 'rollout-neutral.jsonl'), [
      line('session_meta', { id: 'neutral-codex-session', timestamp: '2026-12-19T00:00:00.000Z', cwd, originator: 'codex_cli_rs' }),
      line('turn_context', { cwd, turn_id: 'turn-review', model: 'neutral-codex-model-a', effort: 'high', summary: 'auto' }),
      line('turn_context', { cwd, turn_id: 'turn-review', model: 'neutral-codex-model-b', effort: 'high', summary: 'auto' }),
      line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: seatLaunchPrompt() }] }),
      line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: receiptBlock(publishReceipt({ reviewer: { harness: 'codex', actual_model: reported } })) }] }),
    ].join(''));
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    let result;
    try { result = await runCollect(fixture); } finally {
      if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    }
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).reviewer_model).toMatchObject({ actual_model: null, reported_model: reported, differs: true });
  }

  // agy: two planner-response models in one turn are ambiguous.
  {
    const fixture = agySeatFixture();
    const line = (type: string, fields: Record<string, unknown>) => JSON.stringify({ type, created_at: '2026-12-19T00:00:00Z', source: 'MODEL', status: 'DONE', step_index: 1, ...fields }) + '\n';
    writeFileSync(fixture.ownTranscript, [
      line('USER_INPUT', { source: 'USER', step_index: 0, content: fixture.packet() }),
      line('PLANNER_RESPONSE', { model: 'neutral-agy-model-a', content: '', tool_calls: [{ name: 'view_file' }], input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 }),
      line('PLANNER_RESPONSE', { model: 'neutral-agy-model-b', content: receiptBlock(publishReceipt({ reviewer: { harness: 'agy', actual_model: reported } })), input_tokens: 1, cache_read_tokens: 0, output_tokens: 1 }),
    ].join(''));
    fixture.record();
    const result = await fixture.collect();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).reviewer_model).toMatchObject({ actual_model: null, reported_model: reported, differs: true });
  }
});

test('collect finds the session directory from the realpath of the seat cwd and the Pi agent dir', async () => {
  const viaLink = seatFixture([receiptBlock(publishReceipt())], { symlinkCwd: true });
  const linked = await runCollect(viaLink);
  expect(linked.status, linked.stderr).toBe(0);

  const agentDir = join(mkdtempSync(join(tmpdir(), 'rh-pi-agent-')), 'agent');
  try {
    const moved = seatFixture([receiptBlock(publishReceipt())], { agentDir });
    const result = await runCollect(moved, agentDir);
    expect(result.status, result.stderr).toBe(0);
    // Without the override the same seat has no record, and the error names the directory looked for.
    const missing = await runCollect(moved);
    expect(JSON.parse(missing.stdout).message).toContain(join(moved.home, '.pi', 'agent', 'sessions'));
  } finally {
    rmSync(join(agentDir, '..'), { recursive: true, force: true });
  }
});

test('collect decodes the seat form RECEIPT-JSON: with a fenced block and takes the last receipt', async () => {
  const earlier = publishReceipt({ summary: 'Evidence: RECEIPT-JSON: followed by fenced JSON.' });
  const last = publishReceipt();
  const seatForm = (receipt: unknown) => 'RECEIPT-JSON:\n```json\n' + JSON.stringify(receipt, null, 2) + '\n```\n';
  const result = await runCollect(seatFixture([seatForm(earlier), seatForm(last)]));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, head_sha: PUBLISH_HEAD });
});

test('collect skips a RECEIPT-JSON marker inside a string and takes the last receipt object', async () => {
  const quoted = publishReceipt({ summary: 'See RECEIPT-JSON { "kind": "x" } for the format.' });
  const fixture = seatFixture([receiptBlock(quoted), 'The block is below.\nRECEIPT-JSON is the marker.']);
  const result = await runCollect(fixture);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, head_sha: PUBLISH_HEAD });
});

test('collect writes Seat: gatekeeper or Seat: reviewer into acceptance claim and record, mapping gatekeeper-fallback to gatekeeper and refusing non-review seats', async () => {
  const posted = (fixture: ReturnType<typeof seatFixture>) =>
    fixture.gh.inputs().filter((entry) => entry.input !== '').map((entry) => JSON.parse(entry.input).body as string);
  for (const [seatLabel, expectedSeat] of [['gatekeeper', 'gatekeeper'], ['gatekeeper-fallback', 'gatekeeper'], ['gatekeeper-light', 'gatekeeper'], ['reviewer', 'reviewer']] as const) {
    const fixture = seatFixture([receiptBlock(publishReceipt())], { seat: seatLabel });
    const result = await runCollect(fixture, undefined, seatLabel);
    expect(result.status, result.stderr).toBe(0);
    const bodies = posted(fixture);
    expect(bodies[0]).toContain(`Role: acceptor\nSeat: ${expectedSeat}\n`);
    expect(bodies[2]).toContain(`\nSeat: ${expectedSeat}\n`);
  }
  const worker = seatFixture([receiptBlock(publishReceipt())], { seat: 'worker-opus-high' });
  const refused = await runCollect(worker, undefined, 'worker');
  expect(refused.status).toBe(2);
  expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, error: 'review_receipt_invalid', posted: [] });
  expect(JSON.parse(refused.stdout).message).toContain('non-review seat worker');
});

async function waitForSignal(ready: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

function postCounts(fixture: ReturnType<typeof publishFixture>) {
  const inputs = fixture.gh.inputs().filter((entry) => entry.input !== '');
  return {
    claims: inputs.filter((entry) => entry.input.includes('repo-harness acceptance claim')).length,
    reviews: inputs.filter((entry) => entry.args.some((arg) => arg.endsWith('/reviews'))).length,
    records: inputs.filter((entry) => entry.input.includes('repo-harness acceptance record')).length,
  };
}

test('publish is idempotent for the same receipt, rejects conflicting verdicts, ignores non-write records, and still posts for a new round or head', async () => {
  const spoofedClaimUrl = `https://github.com/example/repo-harness/pull/${PUBLISH_PR}#issuecomment-1`;
  const spoofedRecord = renderAcceptanceRecord(validateReviewPublishReceipt(publishReceipt()), spoofedClaimUrl, undefined, 'gatekeeper');
  const fixture = publishFixture(publishScenario({
    stateful: true,
    existingComments: [{ body: spoofedRecord, html_url: `https://github.com/example/repo-harness/pull/${PUBLISH_PR}#issuecomment-2`, author_association: 'NONE' }],
  }));

  const first = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(first.status, first.stderr).toBe(0);
  const firstOut = JSON.parse(first.stdout);
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  const second = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(second.status, second.stderr).toBe(0);
  const secondOut = JSON.parse(second.stdout);
  expect(secondOut).toMatchObject({
    ok: true, claim_url: firstOut.claim_url, review_url: firstOut.review_url, record_url: firstOut.record_url, threads: 1,
  });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  const conflicting = await runPublish(fixture, 'gatekeeper', publishReceipt({ verdict: 'PASS', findings: [] }));
  expect(conflicting.status).toBe(2);
  expect(JSON.parse(conflicting.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict', posted: [] });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  const round2 = await runPublish(fixture, 'gatekeeper', publishReceipt({ round: 2 }));
  expect(round2.status, round2.stderr).toBe(0);
  const round2Out = JSON.parse(round2.stdout);
  expect(round2Out.review_url).not.toBe(firstOut.review_url);
  expect(round2Out.record_url).not.toBe(firstOut.record_url);
  expect(postCounts(fixture)).toEqual({ claims: 2, reviews: 2, records: 2 });

  const nextHead = 'd'.repeat(40);
  fixture.gh.setScenario(publishScenario({ stateful: true, head: nextHead }));
  const newHead = await runPublish(fixture, 'gatekeeper', publishReceipt({ subject_sha: nextHead }));
  expect(newHead.status, newHead.stderr).toBe(0);
  const newHeadOut = JSON.parse(newHead.stdout);
  expect(newHeadOut.review_url).not.toBe(firstOut.review_url);
  expect(newHeadOut.record_url).not.toBe(firstOut.record_url);
  expect(postCounts(fixture)).toEqual({ claims: 3, reviews: 3, records: 3 });
});

test.each([
  ['the same family', 'openai', ['codex/gpt-6.2-sol'], 'same-family', false],
  ['a different family', 'anthropic', ['codex/gpt-6.2-sol'], 'different-family', true],
  ['no single log model', 'anthropic', ['codex/gpt-6.2-sol', 'group/deepseek-v4.1-flash'], 'unknown', false],
  ['an unknown writer family', 'unknown', ['codex/gpt-6.2-sol'], 'unknown', false],
] as const)('collect derives the model relation from the packet writer and the log model: %s', async (_label, writer, models, relation, meetsMedium) => {
  const fixture = seatFixture(null);
  fixture.gh.setScenario(publishScenario({ stateful: true }));
  mkdirSync(fixture.directory, { recursive: true });
  const launch = `${seatPacket()}${packetWriterLine(writer)}\nReview launch: 11111111-a7d6-4f41-9e02-7d8825f7dbb0`;
  const receipt = publishReceipt({
    reviewer: { harness: 'pi', actual_model: 'gemini-helium-xhigh' }, verdict: 'PASS', model_relation: 'different-family', findings: [],
  });
  writeFileSync(join(fixture.directory, 'gk.jsonl'), [
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: launch }] } }),
    ...models.map((model, index) => JSON.stringify({ type: 'message', message: {
      role: 'assistant', model, content: [{ type: 'text', text: index === models.length - 1 ? receiptBlock(receipt) : 'Working' }],
    } })),
  ].join('\n') + '\n');
  const result = await runCollect(fixture, undefined, 'gatekeeper', { pr: String(PUBLISH_PR), status: 'done', argv: [...piLaunchArgv().slice(0, -1), launch] });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).reviewer_model).toMatchObject({ model_relation: relation, reported_relation: 'different-family' });
  const comments: BoardCommentV1[] = readFileSync(join(fixture.root, 'fake-gh-state.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { kind: string; value: { html_url: string; body: string; author_association: string } })
    .filter(entry => entry.kind === 'comment')
    .map(({ value }) => ({ url: value.html_url, created_at: '2026-12-20T00:00:00Z', author_association: value.author_association, body: value.body }));
  const record = comments.find(comment => comment.body.startsWith('repo-harness acceptance record\n'))!;
  expect(record.body).toContain(`Model relation: ${relation}`);
  const read = { state: 'open', head_sha: PUBLISH_HEAD, comments: { truncated: false, comments } } as unknown as BoardPullRequestReadV1;
  expect(mediumRuleMet(read, parseAcceptanceRecord(record) ?? [])).toBe(meetsMedium);
});

test('collect posts distinct rows for gatekeeper and gatekeeper-light on the same round and head, stays idempotent per receipt, and meets the dual board merge bar (#4038)', async () => {
  const fixture = seatFixture(null);
  fixture.gh.setScenario(publishScenario({ stateful: true }));
  mkdirSync(fixture.directory, { recursive: true });
  const gkLaunch = `${seatPacket('gatekeeper', PUBLISH_HEAD, 2)}${packetWriterLine('anthropic')}\nReview launch: 11111111-a7d6-4f41-9e02-7d8825f7dbb0`;
  const lightLaunch = `${seatPacket('gatekeeper-light', PUBLISH_HEAD, 2)}${packetWriterLine('anthropic')}\nReview launch: 22222222-a7d6-4f41-9e02-7d8825f7dbb0`;
  const gkPass = publishReceipt({
    round: 2,
    reviewer: { harness: 'pi', actual_model: 'codex/gpt-6.2-sol' },
    verdict: 'PASS',
    model_relation: 'different-family',
    summary: 'Gatekeeper passed.',
    findings: [],
  });
  const lightPass = publishReceipt({
    round: 2,
    reviewer: { harness: 'pi', actual_model: 'group/deepseek-v4.1-flash' },
    verdict: 'PASS',
    model_relation: 'different-family',
    summary: 'Light gatekeeper passed.',
    findings: [],
  });
  const session = (prompt: string, receipt: { reviewer: { actual_model: string } }) => [
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', model: receipt.reviewer.actual_model, content: [{ type: 'text', text: receiptBlock(receipt) }] } }),
  ].join('\n') + '\n';
  writeFileSync(join(fixture.directory, 'gk.jsonl'), session(gkLaunch, gkPass));
  writeFileSync(join(fixture.directory, 'light.jsonl'), session(lightLaunch, lightPass));

  const collectSeat = (seat: 'gatekeeper' | 'gatekeeper-light', launch: string) =>
    runCollect(fixture, undefined, seat, { pr: String(PUBLISH_PR), status: 'done', argv: [...piLaunchArgv().slice(0, -1), launch] });

  const first = await collectSeat('gatekeeper', gkLaunch);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const firstOut = JSON.parse(first.stdout);
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  const second = await collectSeat('gatekeeper-light', lightLaunch);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  const secondOut = JSON.parse(second.stdout);
  expect(secondOut.claim_url).not.toBe(firstOut.claim_url);
  expect(secondOut.review_url).not.toBe(firstOut.review_url);
  expect(secondOut.record_url).not.toBe(firstOut.record_url);
  expect(postCounts(fixture)).toEqual({ claims: 2, reviews: 2, records: 2 });

  // Re-collecting the same receipt from either seat stays idempotent and returns that seat's own URLs.
  const lightRepeat = await collectSeat('gatekeeper-light', lightLaunch);
  expect(lightRepeat.status, lightRepeat.stdout + lightRepeat.stderr).toBe(0);
  expect(JSON.parse(lightRepeat.stdout)).toMatchObject({
    ok: true, claim_url: secondOut.claim_url, review_url: secondOut.review_url, record_url: secondOut.record_url,
  });
  const gkRepeat = await collectSeat('gatekeeper', gkLaunch);
  expect(gkRepeat.status, gkRepeat.stdout + gkRepeat.stderr).toBe(0);
  expect(JSON.parse(gkRepeat.stdout)).toMatchObject({
    ok: true, claim_url: firstOut.claim_url, review_url: firstOut.review_url, record_url: firstOut.record_url,
  });
  expect(postCounts(fixture)).toEqual({ claims: 2, reviews: 2, records: 2 });

  // Both posted comments parse cleanly and satisfy the board dual-review merge bar as two distinct claimed rows.
  const persistedComments: BoardCommentV1[] = readFileSync(join(fixture.root, 'fake-gh-state.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; value: { html_url: string; body: string; author_association: string } })
    .filter((entry) => entry.kind === 'comment')
    .map((entry, index) => ({
      url: entry.value.html_url,
      created_at: `2026-12-06T05:00:0${index}Z`,
      author_association: entry.value.author_association,
      body: entry.value.body,
    }));
  const records = persistedComments.filter((comment) => comment.body.startsWith('repo-harness acceptance record\n'));
  expect(records).toHaveLength(2);
  const parsedRows = records.flatMap((record) => parseAcceptanceRecord(record) ?? []);
  expect(parsedRows).toHaveLength(2);
  expect(parsedRows.map((row) => row.model)).toEqual(['codex/gpt-6.2-sol', 'group/deepseek-v4.1-flash']);
  const prRead = { state: 'open', head_sha: PUBLISH_HEAD, comments: { truncated: false, comments: persistedComments } } as unknown as BoardPullRequestReadV1;
  const claimed = claimedRows(prRead, parsedRows);
  expect(claimed).toHaveLength(2);
  expect(new Set(claimed.map((row) => row.claim)).size).toBe(2);
  expect(acceptance(reviewForRule(prRead, 'dual'), { status: 'success', completed_at: '2026-12-06T05:00:00Z', contexts: [] }, ['high'])).toMatchObject({
    status: 'accepted',
    via: 'record',
  });
  expect(secondReview(reviewForRule(prRead, 'dual'))).toBe('not_required');
  expect(reviewRecords(prRead)).toMatchObject({
    status: 'observed',
    head: { gatekeeper: true, reviewer: false },
  });
});

test('collect posts distinct rows without conflict when gatekeeper and gatekeeper-light disagree on verdict, and still rejects a verdict conflict from the same seat (#4038)', async () => {
  const fixture = seatFixture(null);
  fixture.gh.setScenario(publishScenario({ stateful: true }));
  mkdirSync(fixture.directory, { recursive: true });
  const gkLaunch = `${seatPacket('gatekeeper', PUBLISH_HEAD, 2)}\nReview launch: 33333333-a7d6-4f41-9e02-7d8825f7dbb0`;
  const lightLaunch = `${seatPacket('gatekeeper-light', PUBLISH_HEAD, 2)}\nReview launch: 44444444-a7d6-4f41-9e02-7d8825f7dbb0`;
  const gkFail = publishReceipt({
    round: 2,
    reviewer: { harness: 'pi', actual_model: 'codex/gpt-6.2-sol' },
    verdict: 'FAIL',
    model_relation: 'different-family',
  });
  const lightPass = publishReceipt({
    round: 2,
    reviewer: { harness: 'pi', actual_model: 'group/deepseek-v4.1-flash' },
    verdict: 'PASS',
    model_relation: 'different-family',
    summary: 'Light gatekeeper passed.',
    findings: [],
  });
  const session = (prompt: string, receipt: { reviewer: { actual_model: string } }) => [
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', model: receipt.reviewer.actual_model, content: [{ type: 'text', text: receiptBlock(receipt) }] } }),
  ].join('\n') + '\n';
  writeFileSync(join(fixture.directory, 'gk.jsonl'), session(gkLaunch, gkFail));
  writeFileSync(join(fixture.directory, 'light.jsonl'), session(lightLaunch, lightPass));

  const collectSeat = (seat: 'gatekeeper' | 'gatekeeper-light', launch: string) =>
    runCollect(fixture, undefined, seat, { pr: String(PUBLISH_PR), status: 'done', argv: [...piLaunchArgv().slice(0, -1), launch] });

  const first = await collectSeat('gatekeeper', gkLaunch);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const firstOut = JSON.parse(first.stdout);

  const second = await collectSeat('gatekeeper-light', lightLaunch);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  const secondOut = JSON.parse(second.stdout);
  expect(secondOut.claim_url).not.toBe(firstOut.claim_url);
  expect(secondOut.review_url).not.toBe(firstOut.review_url);
  expect(secondOut.record_url).not.toBe(firstOut.record_url);
  expect(postCounts(fixture)).toEqual({ claims: 2, reviews: 2, records: 2 });

  // A conflicting verdict for the same reviewer identity still fails closed without posting.
  const conflict = await runPublish(fixture, 'gatekeeper', publishReceipt({
    round: 2,
    reviewer: { harness: 'pi', actual_model: 'group/deepseek-v4.1-flash' },
    verdict: 'FAIL',
    model_relation: 'different-family',
  }));
  expect(conflict.status).toBe(2);
  expect(JSON.parse(conflict.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict', posted: [] });
  expect(postCounts(fixture)).toEqual({ claims: 2, reviews: 2, records: 2 });
});

test.each([
  ['gatekeeper', 'reviewer'],
  ['reviewer', 'gatekeeper'],
] as const)('republishing the same receipt under another --seat (%s -> %s) fails closed as a conflict and leaves one row (#4038)', async (firstSeat, secondSeat) => {
  const pass = publishReceipt({
    round: 1,
    reviewer: { harness: 'pi', actual_model: 'codex/gpt-6.2-sol' },
    verdict: 'PASS',
    model_relation: 'different-family',
    summary: 'No blocking finding.',
    findings: [],
  });
  const fixture = publishFixture(publishScenario({ stateful: true }));
  const first = await runPublish(fixture, firstSeat, pass);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  const duplicate = await runPublish(fixture, secondSeat, pass);
  expect(duplicate.status, duplicate.stdout + duplicate.stderr).toBe(2);
  expect(JSON.parse(duplicate.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict', exit_code: 2, posted: [] });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  // A claim-only retry (before any record exists) under the other seat also fails closed in findExistingClaim.
  const claimOnly = publishFixture(publishScenario({
    stateful: true,
    existingComments: [{
      body: renderAcceptanceClaim(validateReviewPublishReceipt(pass), undefined, firstSeat),
      html_url: `https://github.com/example/repo-harness/pull/${PUBLISH_PR}#issuecomment-777`,
    }],
  }));
  const claimConflict = await runPublish(claimOnly, secondSeat, pass);
  expect(claimConflict.status, claimConflict.stdout + claimConflict.stderr).toBe(2);
  expect(JSON.parse(claimConflict.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict', exit_code: 2, posted: [] });
  expect(postCounts(claimOnly)).toEqual({ claims: 0, reviews: 0, records: 0 });
});

test('retry after review succeeds and record fails posts only the missing record', async () => {
  const fixture = publishFixture(publishScenario({ stateful: true, failPost: 'record' }));
  const first = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(first.status).toBe(5);
  const firstOut = JSON.parse(first.stdout);
  expect(firstOut).toMatchObject({ ok: false, error: 'review_publish_partial', exit_code: 5 });
  expect(firstOut.posted).toHaveLength(2);
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });

  fixture.gh.setScenario(publishScenario({ stateful: true }));
  const retry = await runPublish(fixture, 'gatekeeper', publishReceipt());
  expect(retry.status, retry.stderr).toBe(0);
  const retryOut = JSON.parse(retry.stdout);
  expect(retryOut).toMatchObject({
    ok: true, claim_url: firstOut.posted[0], review_url: firstOut.posted[1], threads: 1,
  });
  expect(retryOut.record_url).toContain('/pull/' + PUBLISH_PR + '#issuecomment-');
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 2 });
});

test('retry after thread reply fails reuses the existing record and resolves pending confirmed_fixed threads', async () => {
  const threadNodes = { PRRT_one: { reviewBody: earlierReview(1) }, PRRT_two: { reviewBody: earlierReview(1) } };
  const fixture = publishFixture(publishScenario({
    stateful: true, threadNodes, failThread: { stage: 'reply', id: 'PRRT_two', outcome: 'rejected' },
  }));
  const first = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one', 'PRRT_two']));
  expect(first.status).toBe(5);
  const firstOut = JSON.parse(first.stdout);
  expect(firstOut).toMatchObject({ ok: false, error: 'review_publish_partial', exit_code: 5 });
  expect(firstOut.posted).toHaveLength(3);
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });
  const mutationsBeforeRetry = threadMutations(fixture).length;

  fixture.gh.setScenario(publishScenario({ stateful: true, threadNodes }));
  const retry = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one', 'PRRT_two']));
  expect(retry.status, retry.stderr).toBe(0);
  const retryOut = JSON.parse(retry.stdout);
  expect(retryOut).toMatchObject({
    ok: true,
    claim_url: firstOut.posted[0],
    review_url: firstOut.posted[1],
    record_url: firstOut.posted[2],
    resolved_threads: ['PRRT_two'],
    already_resolved_threads: ['PRRT_one'],
  });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });
  expect(threadMutations(fixture).slice(mutationsBeforeRetry)).toEqual([
    ['addPullRequestReviewThreadReply', expect.stringContaining('Why: ' + firstOut.posted[2])],
    ['resolveReviewThread', undefined],
  ]);

  const mutationsAfterRetry = threadMutations(fixture).length;
  const third = await runPublish(fixture, 'gatekeeper', confirmReceipt(['PRRT_one', 'PRRT_two']));
  expect(third.status, third.stderr).toBe(0);
  expect(JSON.parse(third.stdout)).toMatchObject({
    ok: true, claim_url: firstOut.posted[0], review_url: firstOut.posted[1], record_url: firstOut.posted[2],
    resolved_threads: [], already_resolved_threads: ['PRRT_one', 'PRRT_two'],
  });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });
  expect(threadMutations(fixture).length).toBe(mutationsAfterRetry);
});

test('retry after an unknown review POST reconciles GitHub before posting', async () => {
  // Landed before transport drop: retry skips review POST and posts only the record.
  const landed = publishFixture(publishScenario({ stateful: true, unknownPost: 'review', unknownPostMode: 'transport', unknownPostPersisted: true }));
  const landedFirst = await runPublish(landed, 'gatekeeper', publishReceipt());
  expect(landedFirst.status).toBe(5);
  expect(JSON.parse(landedFirst.stdout)).toMatchObject({ ok: false, error: 'review_publish_unknown', inspect_required: true });
  landed.gh.setScenario(publishScenario({ stateful: true }));
  const landedRetry = await runPublish(landed, 'gatekeeper', publishReceipt());
  expect(landedRetry.status, landedRetry.stderr).toBe(0);
  expect(JSON.parse(landedRetry.stdout).review_url).toContain('#pullrequestreview-');
  expect(postCounts(landed)).toEqual({ claims: 1, reviews: 1, records: 1 });

  // Dropped before reaching GitHub: retry reconciles absence and completes with one review and one record.
  const absent = publishFixture(publishScenario({ stateful: true, unknownPost: 'review', unknownPostMode: 'transport', unknownPostPersisted: false }));
  expect((await runPublish(absent, 'gatekeeper', publishReceipt())).status).toBe(5);
  absent.gh.setScenario(publishScenario({ stateful: true }));
  const absentRetry = await runPublish(absent, 'gatekeeper', publishReceipt());
  expect(absentRetry.status, absentRetry.stderr).toBe(0);
  expect(postCounts(absent)).toEqual({ claims: 1, reviews: 2, records: 1 });

  // Landed with wrong commit binding: reconciliation refuses instead of posting a second review.
  const misbound = publishFixture(publishScenario({ stateful: true, reviewBinding: 'wrong_commit' }));
  expect((await runPublish(misbound, 'gatekeeper', publishReceipt())).status).toBe(5);
  misbound.gh.setScenario(publishScenario({ stateful: true }));
  const misboundRetry = await runPublish(misbound, 'gatekeeper', publishReceipt());
  expect(misboundRetry.status).toBe(2);
  expect(JSON.parse(misboundRetry.stdout)).toMatchObject({ ok: false, error: 'review_publish_conflict' });
  expect(postCounts(misbound)).toEqual({ claims: 1, reviews: 1, records: 0 });
});

test('two publishers meeting the same receipt concurrently serialize and leave one review and one record', async () => {
  const fixture = publishFixture();
  const lockHome = join(fixture.root, 'rh-home');
  const arrivedFile = join(fixture.root, 'barrier-arrived');
  const releaseFile = join(fixture.root, 'barrier-release');
  const receipt = publishReceipt();
  writeFileSync(fixture.receipt, JSON.stringify(receipt));
  fixture.gh.setScenario(publishScenario({ stateful: true, postBarrier: { stage: 'review', arrivedFile, releaseFile } }));

  // Manual publication probes for a live collector. Keep this lock fixture off the host's hc.
  const env = { ...process.env, PATH: fixture.root, REPO_HARNESS_HOME: lockHome, REPO_HARNESS_GH_BIN: fixture.gh.bin };
  const collectModule = join(import.meta.dir, '../../src/effects/review/review-collect.ts');
  const publishModule = join(import.meta.dir, '../../src/effects/review/review-publish.ts');
  const spawnEntry = (script: string) => Bun.spawn([process.execPath, '-e', script], {
    cwd: fixture.root, env, stdout: 'pipe', stderr: 'pipe',
  });

  // Entry A (watcher / collect path) holds the publish lock across the review POST barrier.
  const entryA = spawnEntry(`
    import { readFileSync } from 'node:fs';
    import { publishSeatReceipt } from ${JSON.stringify(collectModule)};
    const receipt = JSON.parse(readFileSync(${JSON.stringify(fixture.receipt)}, 'utf8'));
    const terminal = { address: 't9', name: null, state: 'live', turn: 1, pid: 1, status: { state: 'working' }, foreground: null, reason: null, labels: { 'repo-harness.seat': 'gatekeeper' } };
    console.log(JSON.stringify(publishSeatReceipt({ repoRoot: ${JSON.stringify(fixture.root)}, seat: 't9', prNumber: ${PUBLISH_PR}, ghBin: ${JSON.stringify(fixture.gh.bin)} }, { terminal, seat: 'gatekeeper', reviewSeat: 'gatekeeper', receipt }, () => { throw new Error('working seat'); })));
  `);
  let entryB: ReturnType<typeof spawnEntry> | undefined;
  try {
    await waitForSignal(() => existsSync(arrivedFile), 'entry A review POST barrier');

    // A short-timeout contender fails closed without posting while the lock is held.
    const previousHome = process.env.REPO_HARNESS_HOME;
    const list = spyOn(herdrCore, 'hcList').mockReturnValue([]);
    process.env.REPO_HARNESS_HOME = lockHome;
    try {
      expect(() => publishReview({
        repoRoot: fixture.root, prNumber: PUBLISH_PR, receiptPath: fixture.receipt, seat: 'gatekeeper',
        ghBin: fixture.gh.bin, lockWaitTimeoutMs: 50,
      })).toThrow(/holds the publish lock/);
    } finally {
      list.mockRestore();
      if (previousHome === undefined) delete process.env.REPO_HARNESS_HOME;
      else process.env.REPO_HARNESS_HOME = previousHome;
    }

    // Entry B (manual review publish path) arrives while Entry A is mid-flight, waits on the lock, and reuses Entry A's URLs.
    const prViewsBeforeB = fixture.gh.calls().filter((args) => args[0] === 'api' && args[1] === `repos/{owner}/{repo}/pulls/${PUBLISH_PR}`).length;
    entryB = spawnEntry(`
      import { publishReview } from ${JSON.stringify(publishModule)};
      console.log(JSON.stringify(publishReview({ repoRoot: ${JSON.stringify(fixture.root)}, prNumber: ${PUBLISH_PR}, receiptPath: ${JSON.stringify(fixture.receipt)}, seat: 'gatekeeper', ghBin: ${JSON.stringify(fixture.gh.bin)} })));
    `);
    await waitForSignal(() => fixture.gh.calls().filter((args) => args[0] === 'api' && args[1] === `repos/{owner}/{repo}/pulls/${PUBLISH_PR}`).length > prViewsBeforeB, 'entry B pre-lock REST PR read');
  } finally {
    writeFileSync(releaseFile, 'go\n');
  }

  const [codeA, codeB, outA, errA, outB, errB] = await Promise.all([
    entryA.exited, entryB!.exited,
    new Response(entryA.stdout).text(), new Response(entryA.stderr).text(),
    new Response(entryB!.stdout).text(), new Response(entryB!.stderr).text(),
  ]);
  expect(codeA, errA).toBe(0);
  expect(codeB, errB).toBe(0);
  const resA = JSON.parse(outA);
  const resB = JSON.parse(outB);
  expect(resB).toMatchObject({ ok: true, claim_url: resA.claim_url, review_url: resA.review_url, record_url: resA.record_url });
  expect(postCounts(fixture)).toEqual({ claims: 1, reviews: 1, records: 1 });
});

test('publish refuses when the PR and seat have a live auto-collect binding and allows unbound or non-review watchers', async () => {
  const seatTerminal = (overrides: Partial<herdrCore.HcTerminal> = {}): herdrCore.HcTerminal => ({
    address: 't9', name: null, state: 'live', turn: 1, pid: 1, status: { state: 'done' }, foreground: null, reason: null,
    argv: piLaunchArgv(PUBLISH_HEAD, 'gatekeeper'),
    labels: { [RH_LABEL.seat]: 'gatekeeper-light', [RH_LABEL.pr]: String(PUBLISH_PR), [RH_LABEL.repository]: PUBLISH_REPOSITORY },
    ...overrides,
  });
  const watcherTerminal = (reviewFlag: boolean): herdrCore.HcTerminal => ({
    address: 't5', name: null, state: 'live', turn: 1, pid: 2, status: { state: 'working' }, foreground: null, reason: null,
    argv: ['bun', 'rh', 'board', 'attention', '--parent', '3902', '--watch', '--deliver', ...(reviewFlag ? ['--review'] : [])],
    labels: { ...RH_ATTENTION_SERVICE_LABELS, [RH_LABEL.repository]: PUBLISH_REPOSITORY, [RH_LABEL.parent]: '3902' },
  });

  let activeSeat = seatTerminal();
  let activeWatcher = watcherTerminal(true);
  const listSpy = spyOn(herdrCore, 'hcList').mockImplementation((labels) => {
    if (labels[RH_LABEL.pr] === String(PUBLISH_PR)) return [{ address: activeSeat.address, name: null, state: activeSeat.state, agent: null }];
    if (labels[RH_LABEL.service] === 'attention' && labels[RH_LABEL.repository] === PUBLISH_REPOSITORY) {
      return [{ address: activeWatcher.address, name: null, state: activeWatcher.state, agent: null }];
    }
    return [];
  });
  const getSpy = spyOn(herdrCore, 'hcGet').mockImplementation((address) => {
    if (address === activeSeat.address) return activeSeat;
    if (address === activeWatcher.address) return activeWatcher;
    throw new herdrCore.HerdrCoreError('hc', 'failed', 1, 'not_found');
  });
  try {
    // Live JSONL seat + --review watcher -> refused without posting.
    const blocked = publishFixture();
    const refused = await runPublish(blocked, 'gatekeeper', publishReceipt());
    expect(refused.status).toBe(2);
    const refusedOut = JSON.parse(refused.stdout);
    expect(refusedOut).toMatchObject({ ok: false, error: 'review_publish_conflict', exit_code: 2, posted: [] });
    expect(refusedOut.message).toContain('live auto-collect binding');
    expect(refusedOut.message).toContain('seat t9, watcher t5');
    expect(refusedOut.message).toContain(`rh review collect --seat t9 --pr ${PUBLISH_PR}`);
    expect(postCounts(blocked)).toEqual({ claims: 0, reviews: 0, records: 0 });

    // Live native agy review seat + --review watcher -> also refused.
    activeSeat = seatTerminal({
      argv: ['/bin/zsh'],
      labels: {
        [RH_LABEL.seat]: 'gatekeeper',
        [RH_LABEL.pr]: String(PUBLISH_PR),
        [RH_LABEL.repository]: PUBLISH_REPOSITORY,
        [RH_LABEL.agyReview]: `${randomUUID()} ${seatPacket('gatekeeper', PUBLISH_HEAD)}`,
      },
    });
    const agyBlocked = publishFixture();
    const agyRefused = await runPublish(agyBlocked, 'gatekeeper', publishReceipt());
    expect(agyRefused.status).toBe(2);
    expect(postCounts(agyBlocked)).toEqual({ claims: 0, reviews: 0, records: 0 });

    // Different seat (`reviewer`) is not bound by `gatekeeper` seat and still publishes.
    const otherSeat = publishFixture();
    expect((await runPublish(otherSeat, 'reviewer', publishReceipt())).status).toBe(0);
    expect(postCounts(otherSeat)).toEqual({ claims: 1, reviews: 1, records: 1 });

    // Watcher without `--review` does not auto-collect, so publish is allowed.
    activeSeat = seatTerminal();
    activeWatcher = watcherTerminal(false);
    const noReviewFlag = publishFixture();
    expect((await runPublish(noReviewFlag, 'gatekeeper', publishReceipt())).status).toBe(0);

    // Seat bound to an older head does not block a new head publish.
    activeSeat = seatTerminal({ argv: piLaunchArgv('b'.repeat(40), 'gatekeeper') });
    activeWatcher = watcherTerminal(true);
    const staleSeat = publishFixture();
    expect((await runPublish(staleSeat, 'gatekeeper', publishReceipt())).status).toBe(0);
  } finally {
    listSpy.mockRestore();
    getSpy.mockRestore();
  }
});

function agyTranscriptFixture() {
  const root = tmpWorkspace('agy-transcript'), home = join(root, 'home');
  roots.push(root);
  const logs = join(home, '.gemini', 'antigravity-cli', 'brain', 'conversation', '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, 'transcript.jsonl'), full = join(logs, 'transcript_full.jsonl');
  return { root, env: { HOME: home }, transcript, full };
}

const plannerLine = (input: number, cached: number) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: input, cache_read_tokens: cached }) + '\n';

/** The contract seat-reset-store.ts relies on: a missing transcript throws ENOENT rather than returning null. */
const thrownCode = (run: () => unknown) => {
  try { run(); return null; } catch (error) { return (error as NodeJS.ErrnoException).code ?? null; }
};

test('readAntigravityTranscriptBytes prefers the sibling transcript_full.jsonl over a compacted transcript.jsonl', () => {
  const f = agyTranscriptFixture();
  const full = plannerLine(10, 2990);
  writeFileSync(f.transcript, plannerLine(10, 0));
  writeFileSync(f.full, full);
  expect(readAntigravityTranscriptBytes('conversation', f.transcript, f.env)).toBe(Buffer.byteLength(full));
  // A caller that already names the full transcript reads the same validated file.
  expect(readAntigravityTranscriptBytes('conversation', f.full, f.env)).toBe(Buffer.byteLength(full));
});

test('readAntigravityTranscriptBytes falls back to transcript.jsonl when the full sibling is absent', () => {
  const f = agyTranscriptFixture();
  const compacted = plannerLine(7, 3);
  writeFileSync(f.transcript, compacted);
  expect(readAntigravityTranscriptBytes('conversation', f.transcript, f.env)).toBe(Buffer.byteLength(compacted));
});

test.each([
  ['a symlink to transcript.jsonl', (f: ReturnType<typeof agyTranscriptFixture>) => symlinkSync(f.transcript, f.full)],
  ['a symlink outside the conversation logs', (f: ReturnType<typeof agyTranscriptFixture>) => {
    const outside = join(f.root, 'outside.jsonl');
    writeFileSync(outside, plannerLine(5, 5));
    symlinkSync(outside, f.full);
  }],
  ['a directory', (f: ReturnType<typeof agyTranscriptFixture>) => mkdirSync(f.full)],
])('withAntigravityTranscript fails closed when the full sibling is %s without a fallback', (_case, build) => {
  const f = agyTranscriptFixture();
  writeFileSync(f.transcript, plannerLine(1, 1));
  build(f);
  expect(withAntigravityTranscript('conversation', f.transcript, f.env, (fd) => readFileSync(fd, 'utf8'))).toBeNull();
});

test('withAntigravityTranscript propagates ENOENT when neither transcript exists', () => {
  const f = agyTranscriptFixture();
  expect(thrownCode(() => withAntigravityTranscript('conversation', f.transcript, f.env, () => 'read'))).toBe('ENOENT');
});
