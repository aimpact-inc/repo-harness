import { parseJsonText } from '../../core/evidence/file-syntax';
import { approveDelegatedReviewAdmission } from '../../effects/admission/control-admission';
import { revokeActiveReviewAdmission } from '../../effects/admission/admission-store';
import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { readFileSync } from 'fs';
import { publishReview, ReviewPublishError } from '../../effects/review/review-publish';
import { collectReview } from '../../effects/review/review-collect';
import { agyReviewSource } from '../../effects/board/agy-review-session';
import type { BoardHostPortsV1 } from '../../core/board/board-contract';

/** Both control operations accept only a closed JSON object from the trusted Bot. */
function readControlRequest(file: string, fields: readonly string[]): Record<string, any> {
  const request = parseJsonText(readFileSync(file, 'utf8'), file) as Record<string, any>;
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || JSON.stringify(Object.keys(request).sort()) !== JSON.stringify([...fields].sort())) {
    throw new Error('review_control_request_invalid');
  }
  return request;
}

export function buildReviewCommand(host: BoardHostPortsV1): Command {
  const command = new Command('review').description('Publish, collect, admit and revoke acceptance review receipts');
  declareCommandEnvironment(command.command('admit'), 'both').description('Apply an already-authorized upstream Bot request (trusted integration only)')
    .requiredOption('--request <file>', 'JSON {admission, approval, expectedRevision}; approval requires upstream authorization_ref and bound scope')
    .option('--repo <path>', 'Execution repository', process.cwd())
    .action(opts => {
      try {
        const request = readControlRequest(opts.request, ['admission', 'approval', 'expectedRevision']);
        console.log(JSON.stringify(approveDelegatedReviewAdmission({ repoRoot: opts.repo,
          admission: request.admission, approval: request.approval, expectedRevision: request.expectedRevision })));
      } catch (error) {
        console.error(`review admit: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });
  declareCommandEnvironment(command.command('revoke'), 'both').description('Apply an upstream Bot revocation to the exact active grant (trusted integration only)')
    .requiredOption('--request <file>', 'JSON {repository_id, issue_id, campaign_id, expectedGrantSha256, expectedRevision}')
    .option('--repo <path>', 'Execution repository', process.cwd())
    .action(opts => {
      try {
        const request = readControlRequest(opts.request, ['repository_id', 'issue_id', 'campaign_id', 'expectedGrantSha256', 'expectedRevision']);
        console.log(JSON.stringify(revokeActiveReviewAdmission({ repoRoot: opts.repo, repository_id: request.repository_id,
          issue_id: request.issue_id, campaign_id: request.campaign_id,
          expectedGrantSha256: request.expectedGrantSha256, expectedRevision: request.expectedRevision })));
      } catch (error) {
        console.error(`review revoke: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });
  /** Both publish commands print one failure shape; a thrown ReviewPublishError carries its exit code and the URLs already posted. */
  const publishAction = (name: string, publish: (opts: Record<string, any>) => unknown) => (opts: Record<string, any>) => {
    try {
      console.log(JSON.stringify(publish(opts), null, opts.json ? undefined : 2));
    } catch (error) {
      if (error instanceof ReviewPublishError) {
        const failure = { ok: false, error: error.code, exit_code: error.exitCode,
          message: error.message, posted: error.posted,
          ...(error.code === 'review_publish_unknown' ? { inspect_required: true, confirmed_urls: error.posted } : {}) };
        console.log(JSON.stringify(failure, null, opts.json ? undefined : 2));
        process.exitCode = error.exitCode;
        return;
      }
      console.error(`review ${name}: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  };
  declareCommandEnvironment(command.command('publish'), 'both').description('Publish a gatekeeper or reviewer receipt as an acceptance claim, one COMMENT PR review, and an acceptance record')
    .requiredOption('--pr <number>', 'Pull request number')
    .requiredOption('--receipt <path>', 'Review publish receipt JSON')
    .option('--seat <gatekeeper|reviewer>', 'Required review seat recorded on the claim and record')
    .option('--owner-record <url>', 'Owner decision comment URL on the PR or an issue it closes; required for a round above 5')
    .option('--repo <path>', 'Owner repository worktree', process.cwd()).option('--json', 'Print compact JSON')
    .action(publishAction('publish', opts => {
      if (opts.seat !== 'gatekeeper' && opts.seat !== 'reviewer') {
        throw new ReviewPublishError('review_receipt_invalid', 'review publish requires --seat gatekeeper or --seat reviewer', 2);
      }
      return publishReview({ repoRoot: opts.repo, prNumber: Number(opts.pr), receiptPath: opts.receipt, ownerRecord: opts.ownerRecord, seat: opts.seat });
    }));
  declareCommandEnvironment(command.command('collect'), 'local').description('Publish the last RECEIPT-JSON block of a review seat session record (Pi, Claude Code or Codex) through the same path as publish')
    .requiredOption('--seat <terminal>', 'The review seat hc terminal; its session record is the one whose packet names the seat label, this PR and the PR head')
    .requiredOption('--pr <number>', 'Pull request number')
    .option('--owner-record <url>', 'Owner decision comment URL on the PR or an issue it closes; required for a round above 5')
    .option('--repo <path>', 'Owner repository worktree', process.cwd()).option('--json', 'Print compact JSON')
    .action(publishAction('collect', opts => collectReview({ repoRoot: opts.repo, prNumber: Number(opts.pr), seat: opts.seat, ownerRecord: opts.ownerRecord }, agyReviewSource, host)));
  return command;
}
