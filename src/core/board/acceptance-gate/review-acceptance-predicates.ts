import {
  commentId,
  parseRecordFindings,
  type AcceptanceDispositionV1,
  type AcceptanceRowV1,
  type BoardCommentV1,
  type BoardPullRequestReadV1,
} from '../source';

/**
 * A FAIL row that a disposition resolves: the disposition names the row's record and subject and every finding of the record. A PASS
 * row, a record with an unreadable finding, or one unresolved finding keeps the row failing. No time or round supersedes a FAIL row.
 */
export function resolvedFail(record: BoardCommentV1, row: AcceptanceRowV1, dispositions: readonly AcceptanceDispositionV1[]): boolean {
  const findings = row.verdict === 'FAIL' ? parseRecordFindings(record) : null;
  if (findings === null) return false;
  const resolved = new Set(dispositions.filter(entry => entry.record === commentId(record.url) && entry.subject_sha === row.subject_sha).flatMap(entry => entry.findings));
  return findings.every(id => resolved.has(id));
}

/**
 * The rows of the head backed by a self-contained `acceptance record` comment (`row.claim !== null`)
 * with an explicit seat (`row.seat !== null`); the record comment id is the claim identity.
 */
export function claimedRows(_read: Pick<BoardPullRequestReadV1, 'comments'>, head: readonly AcceptanceRowV1[]): AcceptanceRowV1[] {
  return head.filter(row => row.claim !== null && row.seat !== null);
}

/** A dual review uses two distinct claims from the gatekeeper and reviewer seats.
 * Model relation is provenance, not acceptance authority. An unresolved FAIL still blocks.
 */
export function highRuleMet(read: BoardPullRequestReadV1, head: readonly AcceptanceRowV1[]): boolean {
  if (head.some(row => row.verdict === 'FAIL')) return false;
  const passes = claimedRows(read, head).filter(row => row.verdict === 'PASS');
  return passes.some(gatekeeper => gatekeeper.seat === 'gatekeeper'
    && passes.some(reviewer => reviewer.seat === 'reviewer' && reviewer.claim !== gatekeeper.claim));
}

/** A Medium review requires one claimed PASS from an explicit seat. */
export function mediumRuleMet(read: BoardPullRequestReadV1, head: readonly AcceptanceRowV1[]): boolean {
  return !head.some(row => row.verdict === 'FAIL') && claimedRows(read, head).some(row => row.verdict === 'PASS');
}
