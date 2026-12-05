import { admittedFeedbackFixture } from './helpers/admitted-feedback-fixture';
import { historicalRepairProof } from './helpers/publication-fixture';
import { dispatchedRepairFixture } from './helpers/publication-fixture';
import { seedReactionReceipt } from './helpers/publication-fixture';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';

import {
  buildReactionAttemptReceipt,
  deriveReactionToken,
} from '../src/core/publication/feedback';
import {
  intakeGitHubFeedback,
  projectPendingFeedbackOffer,
  type FeedbackObservationInput,
} from '../src/effects/fleet/provider-feedback';
import { readFeedbackEvents } from '../src/effects/publication/feedback-store';
import { resolveGitCommonDirectory } from '../src/effects/git/common-directory';

const roots: string[] = [];
const CLAIM = 'claim-feedback-concurrency';
const BASE = 'b'.repeat(40);

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const subject = await admittedFeedbackFixture();
  roots.push(subject.directory);
  return subject;
}

function feedbackRunner(head: string, tornFirstRound = false, restErrors = false): NonNullable<FeedbackObservationInput['gh_runner']> {
  let prReads = 0;
  const repo = { id: 123, node_id: 'R_feedback_concurrency', full_name: 'acme/widgets', default_branch: 'main' };
  const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value) });
  return (args) => {
    const endpoint = args[0] === 'api' ? (args[1] ?? '') : '';
    if (endpoint === 'repos/acme/widgets') return ok(repo);
    if (endpoint === 'repos/acme/widgets/pulls/9') {
      prReads += 1;
      const observedHead = tornFirstRound && prReads === 2 ? 'd'.repeat(40) : head;
      return ok({
        number: 9, html_url: 'https://example.invalid/pr/9', state: 'open', draft: false, merged: false,
        head: { sha: observedHead, ref: 'codex/feedback' },
        base: { sha: BASE, ref: 'main', repo },
        body: null, changed_files: 0, mergeable: true,
      });
    }
    if (endpoint.includes('/check-runs?')) {
      if (restErrors) return ok({ message: 'provider query failure' });
      return ok([{
        total_count: 1,
        check_runs: [{
          node_id: 'CHECK_9', head_sha: head, status: 'completed', conclusion: 'failure', completed_at: '2026-08-23T00:00:01Z',
        }],
      }]);
    }
    if (endpoint === 'graphql') {
      return ok({
        data: {
          node: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ id: 'THREAD_9', isResolved: false, updatedAt: '2026-08-23T00:00:02Z' }],
              },
            },
          },
        },
      });
    }
    if (endpoint.includes('/pulls/9/reviews?')) {
      return ok([[]]);
    }
    return { status: 2, stdout: '', stderr: `unexpected gh call: ${args.join(' ')}` };
  };
}

describe('provider feedback intake fences', () => {
  test('retries one torn provider round, deduplicates immutable events, and leaves admission binding bytes unchanged', async () => {
    const subject = await fixture();
    const ownerPath = subject.bindingPath;
    const before = readFileSync(ownerPath, 'utf-8');
    const input = { ...subject.input, gh_runner: feedbackRunner(subject.head, true) };
    const first = intakeGitHubFeedback(input);
    const second = intakeGitHubFeedback({ ...input, gh_runner: feedbackRunner(subject.head) });
    expect(first.event_count).toBe(2);
    expect(second.event_count).toBe(2);
    expect(readFeedbackEvents(subject.root, subject.publication_id)).toHaveLength(2);
    expect(readFileSync(ownerPath, 'utf-8')).toBe(before);
  });

  test('offer projection is read-only and halts after two completed same-token reactions', async () => {
    const subject = await fixture();
    const input = { ...subject.input, gh_runner: feedbackRunner(subject.head) };
    intakeGitHubFeedback(input);
    const ownerPath = subject.bindingPath;
    const before = readFileSync(ownerPath, 'utf-8');
    const offered = projectPendingFeedbackOffer(input);
    expect(offered.state).toBe('offered');
    if (offered.state !== 'offered') throw new Error('expected repair offer');
    const events = readFeedbackEvents(subject.root, subject.publication_id);
    const token = deriveReactionToken({
      publication_id: subject.publication_id, head_sha: subject.head,
      failing_checks: events.flatMap((event) => event.failing_checks),
      unresolved_review_thread_ids: events.flatMap((event) => event.unresolved_review_thread_ids),
      mergeability: 'MERGEABLE',
    });
    for (const [index, recordedAt] of ['2026-08-23T00:03:00Z', '2026-08-23T00:04:00Z'].entries()) {
      const takeover = index === 1;
      // Historical completion wire records remain explicit read-model fixtures.
      const prepared = historicalRepairProof({
        publication_id: subject.publication_id,
        receipt_sha256: `sha256:${'3'.repeat(64)}`,
        task_id: subject.task_id,
        task_revision: '2'.repeat(64),
        claim_id: CLAIM,
        generation: 1,
        head_sha: subject.head,
        ship_transaction_key: 'ship-feedback',
        feedback_revision: offered.offer.feedback_revision,
        before_reaction_token: token,
        action: takeover ? 'explicit_takeover' : 'resume_same_owner',
        phase: 'prepared',
        successor_claim_id: null,
        successor_generation: null,
        successor_state: null,
      });
      const proof = dispatchedRepairFixture(prepared, {
        successor_claim_id: takeover ? 'claim-feedback-next' : CLAIM,
        successor_generation: takeover ? 2 : 1,
        successor_state: takeover ? 'reserving' : 'bound',
      });
      seedReactionReceipt(subject.root, subject.publication_id, buildReactionAttemptReceipt({
        publication_id: subject.publication_id,
        repair_id: proof.repair_id,
        successor_claim_id: proof.successor_claim_id!,
        successor_generation: proof.successor_generation!,
        completion_publication_id: subject.publication_id,
        completion_receipt_sha256: `sha256:${'3'.repeat(64)}`,
        completion_head_sha: subject.head,
        completion_ship_transaction_key: `ship-feedback-completed-${index}`,
        before_reaction_token: token, after_reaction_token: token, outcome: 'completed', recorded_at: recordedAt,
      }));
    }
    const halted = projectPendingFeedbackOffer(input);
    expect(halted).toMatchObject({ state: 'no_progress', attention_owner: 'user', reaction_token: token });
    expect(readFileSync(ownerPath, 'utf-8')).toBe(before);
  });

  test('a stable provider head mismatch fails before any feedback write or admission binding mutation', async () => {
    const subject = await fixture();
    const ownerPath = subject.bindingPath;
    const before = readFileSync(ownerPath, 'utf-8');
    const normal = feedbackRunner(subject.head);
    const mismatched: NonNullable<FeedbackObservationInput['gh_runner']> = (args) => {
      const result = normal(args);
      if (args[0] !== 'api' || args[1] !== 'repos/acme/widgets/pulls/9') return result;
      const pr = JSON.parse(result.stdout);
      return { ...result, stdout: JSON.stringify({ ...pr, head: { ...pr.head, sha: 'd'.repeat(40) } }) };
    };
    expect(() => intakeGitHubFeedback({ ...subject.input, gh_runner: mismatched }))
      .toThrow('provider PR head does not match');
    const root = join(resolveGitCommonDirectory(subject.root), 'repo-harness', 'feedback');
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(ownerPath, 'utf-8')).toBe(before);
  });

  test('a REST error fails closed before feedback persistence or admission binding mutation', async () => {
    const subject = await fixture();
    const ownerPath = subject.bindingPath;
    const before = readFileSync(ownerPath, 'utf-8');
    try {
      intakeGitHubFeedback({
        ...subject.input, gh_runner: feedbackRunner(subject.head, false, true),
      });
      throw new Error('expected REST error to fail closed');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('feedback_provider_incomplete');
    }
    const root = join(resolveGitCommonDirectory(subject.root), 'repo-harness', 'feedback');
    expect(existsSync(root)).toBe(false);
    expect(readFileSync(ownerPath, 'utf-8')).toBe(before);
  });
});
