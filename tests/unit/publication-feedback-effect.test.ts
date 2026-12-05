import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admittedFeedbackFixture } from '../helpers/admitted-feedback-fixture';
import { recordPluginSelection } from '../helpers/install-ownership';
import { buildFeedbackDeliveryReceipt, buildFeedbackEvent } from '../../src/core/publication/feedback';
import { FeedbackError, intakeGitHubFeedback, observeGitHubFeedback, projectPendingFeedbackOffer, showGitHubFeedback, transitionFeedbackDelivery, type FeedbackSubject, type FeedbackObservationInput } from '../../src/effects/fleet/provider-feedback';
import { commitAll } from '../helpers/repo-fixture';
import { readFeedbackDeliveryReceipt, readReactionAttemptReceipts, writeFeedbackDeliveryReceipt, writeFeedbackEvent } from '../../src/effects/publication/feedback-store';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const receipt: FeedbackSubject = {
  publication_id: `sha256:${'1'.repeat(64)}`, task_id: '1'.repeat(64), repository_id: '123',
  issue_id: '903', campaign_id: 'review', claim: { reference: 'https://github.com/acme/widgets/issues/903#issuecomment-1', revision: `sha256:${'2'.repeat(64)}` },
  admission_sha256: `sha256:${'3'.repeat(64)}`, head_sha: HEAD, base_sha: BASE, pr_number: 7,
  selection: { repository: 'acme/widgets', provider_repository_id: '123', pr_number: 7, expected_head_sha: HEAD, expected_base_sha: BASE },
};

function runner(overrides: {
  readonly truncated_reviews?: boolean;
  readonly truncated_changes_requested_reviews?: boolean;
  readonly missing_changes_requested_review_id?: boolean;
  readonly unknown_review_state?: boolean;
  readonly graph_errors?: boolean;
  readonly repeated_check_suite_cursor?: boolean;
  readonly unbounded_check_suite_pages?: boolean;
  readonly incomplete_check_conclusion?: 'FAILURE' | 'UNKNOWN';
  readonly changed_head?: boolean;
  readonly changes_requested?: boolean;
  readonly mergeability?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
} = {}): NonNullable<FeedbackObservationInput['gh_runner']> {
  let prReads = 0;
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
  return args => {
    const path = args[1];
    if (path === 'repos/acme/widgets') return ok(feedbackRepo);
    if (path === 'repos/acme/widgets/pulls/7') {
      prReads++;
      const state = overrides.mergeability === undefined ? 'MERGEABLE' : overrides.mergeability;
      const head = overrides.changed_head && prReads > 1 ? 'd'.repeat(40) : HEAD;
      return ok({ ...feedbackPull(7, head, BASE), mergeable: state === null ? undefined : state === 'UNKNOWN' ? null : state === 'MERGEABLE' });
    }
    if (path?.includes('/check-runs?')) {
      if (overrides.graph_errors) return ok({ message: 'provider refused query' });
      if (overrides.repeated_check_suite_cursor) return ok([{ total_count: 2, check_runs: [] }]);
      if (overrides.unbounded_check_suite_pages) return ok(Array.from({ length: 101 }, () => ({ total_count: 0, check_runs: [] })));
      return ok([{ total_count: 1, check_runs: [{ node_id: 'CHECK_1', head_sha: HEAD, name: 'test', details_url: null, output: null,
        status: overrides.incomplete_check_conclusion ? 'in_progress' : 'completed',
        conclusion: (overrides.incomplete_check_conclusion ?? 'FAILURE').toLowerCase(), completed_at: '2026-08-23T00:00:01Z',
      }] }]);
    }
    if (args[0] === 'api' && path === 'graphql') {
      return ok({
        data: {
          node: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: overrides.truncated_reviews === true, endCursor: null },
                nodes: [{ id: 'THREAD_1', isResolved: false, updatedAt: '2026-08-23T00:00:02Z' }],
              },
            },
          },
        },
      });
    }
    if (path?.includes('/pulls/7/reviews?')) {
      if (overrides.truncated_changes_requested_reviews) return ok([]);
      return ok([[{ id: 701, node_id: overrides.missing_changes_requested_review_id ? undefined : 'REVIEW_1',
        state: overrides.unknown_review_state ? 'UNKNOWN' : overrides.changes_requested ? 'CHANGES_REQUESTED' : 'APPROVED',
        submitted_at: '2026-08-23T00:00:03Z',
      }]]);
    }
    return { status: 2, stdout: '', stderr: `unexpected gh arguments: ${args.join(' ')}` };
  };
}

const feedbackRepo = { id: 123, node_id: 'R_feedback', full_name: 'acme/widgets', default_branch: 'main' };
const feedbackPull = (number: number, head: string, base: string) => ({
  number, html_url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', draft: false, merged: false,
  head: { sha: head, ref: 'work' }, base: { sha: base, ref: 'main', repo: feedbackRepo }, body: null, changed_files: 0, mergeable: true,
});

describe('GitHub provider feedback observation', () => {
  test('uses exact provider object IDs and complete page observations', () => {
    const read = runner();
    const events = observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: args => {
      if (args[0] === 'api') expect(args.slice(-2)).toEqual(['--hostname', 'github.com']);
      return read(args);
    } });
    expect(events.map((event) => event.provider_event_id)).toEqual(['CHECK_1', 'THREAD_1']);
    expect(events[0]?.failing_check_ids).toEqual(['CHECK_1']);
    expect(events[0]?.failing_checks).toEqual([{ id: 'CHECK_1', conclusion: 'FAILURE' }]);
    expect(events[1]?.unresolved_review_thread_ids).toEqual(['THREAD_1']);
    expect(events.every((event) => event.mergeability === 'MERGEABLE')).toBe(true);
    expect(events.every((event) => event.head_sha === HEAD)).toBe(true);
  });

  test('splits review-thread reads by recorded install profile (local GraphQL vs cloud CCR, no fallback)', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'feedback-cloud-home-'));
    try {
      const cloudEnv = { ...process.env, HOME: tempHome };
      recordPluginSelection(cloudEnv, ['architecture', 'product'], ['architecture', 'product'], 'cloud');
      const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
      const calls: string[][] = [];
      const cloudEvents = observeGitHubFeedback(receipt, {
        repo_root: '/tmp',
        env: cloudEnv,
        gh_runner: args => {
          calls.push([...args]);
          const path = args[1] ?? '';
          if (path === 'repos/acme/widgets') return ok(feedbackRepo);
          if (path === 'repos/acme/widgets/pulls/7') return ok(feedbackPull(7, HEAD, BASE));
          if (path.includes('/check-runs?')) return ok([{ total_count: 0, check_runs: [] }]);
          if (path.includes('/pulls/7/comments?')) return ok([[{ id: 101, updated_at: '2026-08-23T00:00:02Z', html_url: 'https://example.invalid/c/101', body: 'cloud comment' }]]);
          if (path === 'repos/acme/widgets/pulls/7/ccr/review_threads') return ok([{ comment_ids: [101], resolved: false }]);
          if (path.includes('/pulls/7/reviews?')) return ok([[]]);
          return { status: 2, stdout: '', stderr: `unexpected gh arguments: ${args.join(' ')}` };
        },
      });
      expect(cloudEvents.map(event => event.provider_event_id)).toEqual(['101']);
      expect(calls.some(args => args[1] === 'repos/acme/widgets/pulls/7/ccr/review_threads')).toBe(true);
      expect(calls.some(args => args[0] === 'api' && args[1] === 'graphql')).toBe(false);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test('fails closed for pagination truncation and a provider head torn read', () => {
    expect(() => observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner({ truncated_reviews: true }) }))
      .toThrow(FeedbackError);
    try {
      observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner({ truncated_reviews: true }) });
      throw new Error('expected observation to fail');
    } catch (error) {
      expect((error as FeedbackError).code).toBe('feedback_provider_incomplete');
    }

    expect(() => observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner({ changed_head: true }) }))
      .toThrow('provider identity changed during feedback observation');
  });

  test('turns each changes-requested review object into an immutable provider event', () => {
    const events = observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner({ changes_requested: true }) });
    expect(events.map((event) => event.provider_event_id)).toEqual(['CHECK_1', 'THREAD_1', 'REVIEW_1']);
    expect(events[2]).toMatchObject({
      provider_event_id: 'REVIEW_1', failing_check_ids: [], failing_checks: [], unresolved_review_thread_ids: [],
      changes_requested_review_ids: ['REVIEW_1'], mergeability: 'MERGEABLE',
      summary: 'GitHub review REVIEW_1 requested changes',
    });
  });

  test('fails closed when changes-requested review pagination, identity, or state is incomplete', () => {
    for (const overrides of [
      { truncated_changes_requested_reviews: true },
      { missing_changes_requested_review_id: true, changes_requested: true },
      { unknown_review_state: true },
    ]) {
      expect(() => observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner(overrides) })).toThrow(FeedbackError);
    }
  });

  test('fails closed for GraphQL errors, cyclic or unbounded cursors, and incomplete check conclusions', () => {
    for (const overrides of [
      { graph_errors: true },
      { repeated_check_suite_cursor: true },
      { unbounded_check_suite_pages: true },
      { incomplete_check_conclusion: 'FAILURE' as const },
      { incomplete_check_conclusion: 'UNKNOWN' as const },
      { mergeability: 'UNKNOWN' as const },
      { mergeability: null },
    ]) {
      try {
        observeGitHubFeedback(receipt, { repo_root: '/tmp', gh_runner: runner(overrides) });
        throw new Error('expected observation to fail closed');
      } catch (error) {
        expect(error).toBeInstanceOf(FeedbackError);
        expect((error as FeedbackError).code).toMatch(/feedback_provider_(incomplete|shape_invalid)/);
      }
    }
  });
});

async function installRepairFixture() {
  const fixture = await admittedFeedbackFixture(12);
  const receipt = { ...fixture.subject, pr_url: 'https://example.invalid/pr/12' };
  const event = buildFeedbackEvent({
    provider: 'github', provider_event_id: 'CHECK_REPAIR_12', publication_id: receipt.publication_id, head_sha: receipt.head_sha,
    failing_check_ids: ['CHECK_REPAIR_12'], failing_checks: [{ id: 'CHECK_REPAIR_12', conclusion: 'FAILURE' }],
    unresolved_review_thread_ids: [], changes_requested_review_ids: [], mergeability: 'MERGEABLE', summary: 'check failed',
    provider_url: receipt.pr_url, observed_at: '2026-08-23T06:31:00Z',
  });
  writeFeedbackEvent(fixture.root, event);
  writeFeedbackDeliveryReceipt(fixture.root, receipt.publication_id, buildFeedbackDeliveryReceipt({
    provider_event_id: event.provider_event_id, delivery_state: 'pending', delivery_channel: 'none',
    delivered_at: null, acknowledged_at: null, superseded_at: null,
  }));
  const identityRunner: NonNullable<FeedbackObservationInput['gh_runner']> = args => {
    if (args[1] === 'repos/acme/widgets') return { status: 0, stdout: JSON.stringify(feedbackRepo) };
    if (args[1] === 'repos/acme/widgets/pulls/12') return { status: 0, stdout: JSON.stringify(feedbackPull(12, receipt.head_sha, receipt.base_sha)) };
    return { status: 2, stdout: '' };
  };
  return { ...fixture, receipt, identityRunner };
}

describe('feedback repair lifecycle integration', () => {
  test('fetches a selected provider object on demand without persisting its untrusted body', async () => {
    const fixture = await installRepairFixture();
    try {
      const threadEvent = buildFeedbackEvent({
        provider: 'github', provider_event_id: 'THREAD_REPAIR_12', publication_id: fixture.receipt.publication_id,
        head_sha: fixture.receipt.head_sha, failing_check_ids: [], failing_checks: [], unresolved_review_thread_ids: ['THREAD_REPAIR_12'],
        changes_requested_review_ids: [], mergeability: 'MERGEABLE',
        summary: 'unresolved thread', provider_url: fixture.receipt.pr_url, observed_at: '2026-08-23T06:31:01Z',
      });
      writeFeedbackEvent(fixture.root, threadEvent);
      const beforeBinding = readFileSync(fixture.bindingPath, 'utf8');
      const beforeDelivery = readFeedbackDeliveryReceipt(fixture.root, fixture.receipt.publication_id, 'CHECK_REPAIR_12');
      const result = showGitHubFeedback({
        ...fixture.input,
        publication_id: fixture.receipt.publication_id,
        provider_event_id: 'CHECK_REPAIR_12',
        gh_runner: (args) => {
          const identity = fixture.identityRunner(args);
          if (identity.status === 0) return identity;
          if (args[1]?.includes('/check-runs?')) {
            return { status: 0, stdout: JSON.stringify([{ total_count: 1, check_runs: [{
              node_id: 'CHECK_REPAIR_12', name: 'unit', details_url: 'https://example.invalid/check/12', head_sha: fixture.receipt.head_sha,
              status: 'completed', conclusion: 'failure',
              output: { title: 'unit failed', summary: 'assertion failed', text: 'private-looking provider output' },
            }] }]) };
          }
          return { status: 2, stdout: '', stderr: `unexpected gh arguments: ${args.join(' ')}` };
        },
      });
      expect(result).toEqual({
        provider_event_id: 'CHECK_REPAIR_12', provider_url: fixture.receipt.pr_url,
        body: 'name: unit\nstatus: COMPLETED\nconclusion: FAILURE\ndetails_url: https://example.invalid/check/12\ntitle: unit failed\nsummary: assertion failed\ntext: private-looking provider output',
        untrusted: true,
      });
      expect(readFileSync(fixture.bindingPath, 'utf8')).toBe(beforeBinding);
      expect(readFeedbackDeliveryReceipt(fixture.root, fixture.receipt.publication_id, 'CHECK_REPAIR_12')).toEqual(beforeDelivery);
      expect(readReactionAttemptReceipts(fixture.root, fixture.receipt.publication_id)).toEqual([]);
      expect(() => showGitHubFeedback({
        ...fixture.input, publication_id: fixture.receipt.publication_id, provider_event_id: 'CHECK_REPAIR_12',
        gh_runner: (args) => fixture.identityRunner(args).status === 0 ? fixture.identityRunner(args) : ({ status: 0, stdout: JSON.stringify({ data: { node: { name: 'not an ID' } } }) }),
      })).toThrow(FeedbackError);
      expect(() => showGitHubFeedback({
        ...fixture.input, publication_id: fixture.receipt.publication_id, provider_event_id: 'CHECK_REPAIR_12',
        gh_runner: (args) => fixture.identityRunner(args).status === 0 ? fixture.identityRunner(args) : ({ status: 0, stdout: JSON.stringify({ data: { node: { id: 'CHECK_REPAIR_12', state: 'CHANGES_REQUESTED' } } }) }),
      })).toThrow(FeedbackError);
      expect(() => showGitHubFeedback({
        ...fixture.input, publication_id: fixture.receipt.publication_id, provider_event_id: 'THREAD_REPAIR_12',
        gh_runner: (args) => fixture.identityRunner(args).status === 0 ? fixture.identityRunner(args) : ({
          status: 0,
          stdout: JSON.stringify({ data: { node: { id: 'THREAD_REPAIR_12', isResolved: false, comments: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } }),
        }),
      })).toThrow(FeedbackError);
      expect(() => showGitHubFeedback({
        ...fixture.input, publication_id: fixture.receipt.publication_id, provider_event_id: 'missing',
        gh_runner: (args) => fixture.identityRunner(args).status === 0 ? fixture.identityRunner(args) : ({ status: 2, stdout: '', stderr: 'must not run' }),
      })).toThrow('provider feedback event is unavailable');
      expect(readFileSync(fixture.bindingPath, 'utf8')).toBe(beforeBinding);
      expect(readReactionAttemptReceipts(fixture.root, fixture.receipt.publication_id)).toEqual([]);
      expect(readFeedbackDeliveryReceipt(fixture.root, fixture.receipt.publication_id, 'CHECK_REPAIR_12')).toEqual(beforeDelivery);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

});


test('intake and show-body pin the actual gh API process despite hostile GH_HOST', async () => {
  const fixture = await admittedFeedbackFixture(12);
  const originalHost = process.env.GH_HOST;
  const executable = join(fixture.directory, 'offline-feedback-gh');
  const callsPath = join(fixture.directory, 'feedback-gh-calls.jsonl');
  const reviewUrl = 'https://github.com/acme/widgets/pull/12#pullrequestreview-1';
  // This executable is the external process boundary, never a real provider call.
  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, host: process.env.GH_HOST }) + '\\n');
const reply = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
if (args[0] === 'api' && (args.at(-2) !== '--hostname' || args.at(-1) !== 'github.com')) {
  process.stderr.write('fixture refused unpinned API host'); process.exit(9);
}
if (args[1] === 'repos/acme/widgets') reply(${JSON.stringify(feedbackRepo)});
if (args[1] === 'repos/acme/widgets/pulls/12') reply(${JSON.stringify(feedbackPull(12, fixture.head, fixture.base))});
if (args[1].includes('/check-runs?')) reply([{ total_count: 0, check_runs: [] }]);
if (args[1] === 'graphql') reply({ data: { node: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
if (args[1].includes('/reviews?')) reply([[{ node_id: 'REVIEW_HOST', state: 'CHANGES_REQUESTED', html_url: ${JSON.stringify(reviewUrl)},
  submitted_at: '2026-10-25T00:00:00Z', body: 'host-pinned untrusted body' }]]);
process.stderr.write('unexpected fixture arguments'); process.exit(7);
`);
  chmodSync(executable, 0o700);
  try {
    process.env.GH_HOST = 'hostile.example.invalid';
    const result = intakeGitHubFeedback({ ...fixture.input, gh_bin: executable });
    expect(result.event_count).toBe(1);
    expect(result.events[0]).toMatchObject({ provider_event_id: 'REVIEW_HOST',
      publication_id: fixture.publication_id, head_sha: fixture.head,
      changes_requested_review_ids: ['REVIEW_HOST'] });
    const callsBeforeShow = readFileSync(callsPath, 'utf8').trim().split('\n').length;
    const body = showGitHubFeedback({ ...fixture.input, gh_bin: executable, provider_event_id: 'REVIEW_HOST' });
    expect(body).toMatchObject({ provider_event_id: 'REVIEW_HOST', untrusted: true,
      body: `url: ${reviewUrl}\nsubmitted_at: 2026-10-25T00:00:00Z\nhost-pinned untrusted body` });
    const calls = readFileSync(callsPath, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { args: string[]; host: string });
    for (const phase of [calls.slice(0, callsBeforeShow), calls.slice(callsBeforeShow)]) {
      expect(phase.length).toBeGreaterThan(0);
      expect(phase.every(call => call.args[0] === 'api' && (call.args[1] === 'graphql' || call.args[1]?.startsWith('repos/acme/widgets')))).toBe(true);
      for (const call of phase) expect(call.args.slice(-2)).toEqual(['--hostname', 'github.com']);
    }
  } finally {
    if (originalHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = originalHost;
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('a local commit before push blocks only intake, not show, offers or ack', async () => {
  const fixture = await admittedFeedbackFixture(12);
  const reviewUrl = 'https://github.com/acme/widgets/pull/12#pullrequestreview-2';
  const gh_runner: NonNullable<FeedbackObservationInput['gh_runner']> = args => {
    const json = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
    const path = args[1];
    if (path === 'repos/acme/widgets') return json(feedbackRepo);
    if (path === 'repos/acme/widgets/pulls/12') return json(feedbackPull(12, fixture.head, fixture.base));
    if (path?.includes('/check-runs?')) return json([{ total_count: 0, check_runs: [] }]);
    if (path === 'graphql') return json({ data: { node: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
    if (path?.includes('/reviews?')) return json([[{ node_id: 'REVIEW_LOCAL', state: 'CHANGES_REQUESTED',
      html_url: reviewUrl, submitted_at: '2026-10-25T00:00:00Z', body: 'please fix' }]]);
    return { status: 2, stdout: '', stderr: `unexpected gh arguments: ${args.join(' ')}` };
  };
  const input = { ...fixture.input, gh_runner };
  try {
    expect(intakeGitHubFeedback(input).event_count).toBe(1);
    writeFileSync(join(fixture.root, 'local-fix.txt'), 'fix\n');
    commitAll(fixture.root, 'local fix before push');

    expect(showGitHubFeedback({ ...input, provider_event_id: 'REVIEW_LOCAL' }).body).toContain('please fix');
    expect(projectPendingFeedbackOffer(input)).toMatchObject({ state: 'offered', offer: { publication_id: fixture.publication_id, expected_head_sha: fixture.head } });
    const acknowledged = transitionFeedbackDelivery({ ...input, provider_event_id: 'REVIEW_LOCAL',
      transition: { delivery_state: 'acknowledged', delivery_channel: 'manual', transitioned_at: '2026-10-25T00:01:00Z' } });
    expect(acknowledged.delivery_state).toBe('acknowledged');

    expect(() => intakeGitHubFeedback(input)).toThrow('feedback intake requires the execution HEAD to equal the selected PR head');
    try { intakeGitHubFeedback(input); throw new Error('expected intake to refuse a local-only HEAD'); }
    catch (error) { expect((error as FeedbackError).code).toBe('head_moved'); }
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});
