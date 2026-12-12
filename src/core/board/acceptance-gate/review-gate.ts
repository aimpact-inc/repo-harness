import { isParentLink, type BoardPullRequestV1, type BoardV1 } from '../board-contract';
import { extractIssueScopePaths } from '../seats-dispatch/cluster';
import { pathHighHits, pathHighTierHits } from './hazards';
import { planRefusal, prHasCommentHold, requiredCheckDetail } from './merge';
import { boardPullRequestReviewRule } from './review-rules';
import { protectedPathMatches } from '../../publication/required-check-coverage';
import {
  isCloudOrigin,
  JOINT_DECISION_MARKER,
  WRITE_ACCESS,
  type BoardCommentPageV1,
} from '../source';

export type ReviewSkipReason = 'not_open' | 'draft' | 'ci_not_green' | 'accepted' | 'acceptance_unknown' | 'scope_growth' | 'started' | 'launch_circuit_broken' | 'writer_family_unknown' | 'review_family_unavailable' | 'plan_hold' | 'plan_unavailable' | 'merge_hold' | 'review_round_cap';

const JOINT_DECISION_DENIAL = /\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|cannot|can't|can\s+not|must\s+not|mustn't|should\s+not|shouldn't|will\s+not|won't|would\s+not|wouldn't|may\s+not|shall\s+not|never|not\s+(?:approve|approved|approving|allow|allowed|allowing|authorize|authorized|authorizing|permit|permitted|permitting|accept|accepted|accepting|clear|cleared|clearing|waive|waived|waiving|expand|expanded|expanding|grow|grew|growing|add|added|adding|include|included|including|exceed|exceeded|exceeding)|reject(?:ed|s|ing)?|den(?:y|ied|ies|ying)|refuse(?:d|s|ing)?|forbid(?:s|den)?|forbade|disallow(?:ed|s|ing)?|withhold(?:s|ing)?|withheld|prohibit(?:ed|s|ing)?|exclud(?:e|ed|es|ing)|except(?:ed|ing)?)\b|(?:不批准|拒绝|不要|禁止|不得|不允许|不同意|排除)/iu;

type ScopeViolation = { readonly kind: 'high_risk'; readonly path: string; readonly signals: readonly string[] };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function mentionsToken(text: string, token: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegex(token)}(?!(?:[A-Za-z0-9_/-]|\\.(?=[A-Za-z0-9_/-])))`, 'iu').test(text);
}

function splitDecisionClauses(body: string): readonly string[] {
  const chunks: string[] = [];
  const pushOuterChunks = (text: string): void => {
    for (const part of text.split(/\r?\n|[;；]+|(?:\.(?=\s|$)|。(?=\s|$))/gu)) {
      const subParts = part
        .split(/,\s+(?=(?:(?:do\s+not|don't|does\s+not|cannot|can't|must\s+not|reject|deny|refuse|forbid|disallow|withhold|prohibit|exclud(?:e|ed|es|ing)|not\s+|approve|allow|authorize|permit|accept|clear|waive)\b|不批准|拒绝|不要|禁止))|\s+(?=(?:exclud(?:e|ed|es|ing)|except)\b)/giu)
        .map(entry => entry.trim())
        .filter(Boolean);
      chunks.push(...subParts);
    }
  };
  // Peel parenthetical clauses without splitting e.g. `do not add (tmp) deploy/sql/.gitkeep` away from its negation.
  const withoutParens = body.replace(/\(([^()\n]+)\)|（([^（）\n]+)）/gu, (_, innerAscii: string | undefined, innerZh: string | undefined) => {
    pushOuterChunks(innerAscii ?? innerZh ?? '');
    return ' ';
  });
  pushOuterChunks(withoutParens);
  return chunks;
}

function jointDecisionClears(page: BoardCommentPageV1, violations: readonly ScopeViolation[]): boolean {
  const comments = page.comments.filter(comment => !isCloudOrigin(comment)
    && WRITE_ACCESS.has(comment.author_association) && JOINT_DECISION_MARKER.test(comment.body));
  if (comments.length === 0) return false;
  const parsed = comments.map((comment) => {
    const affirmative: string[] = [];
    const negative: string[] = [];
    for (const clause of splitDecisionClauses(comment.body)) {
      if (JOINT_DECISION_DENIAL.test(clause)) negative.push(clause);
      else affirmative.push(clause);
    }
    return { affirmative, negative };
  });
  return violations.every((violation) => parsed.some(({ affirmative, negative }) => {
    if (negative.some(clause => mentionsToken(clause, violation.path))) return false;
    return affirmative.some(clause => mentionsToken(clause, violation.path));
  }));
}

/**
 * Enforce unlisted high-risk path boundaries (I1/I2/I3, High-list signals, and uncleared change hazards)
 * before review starts unless named in a linked issue body or cleared by a write-access
 * `Joint decision (orchestrator + advisor)` comment.
 */
export function checkScopeGrowth(
  board: BoardV1,
  pr: BoardPullRequestV1,
  page: BoardCommentPageV1,
): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.files === null) {
    return { reason: 'scope_growth', detail: 'PR file list is incomplete, so high-risk path boundaries cannot be verified' };
  }
  if (pr.rename_sources === null) {
    return { reason: 'scope_growth', detail: 'PR rename sources could not be observed, so high-risk path boundaries cannot be verified' };
  }
  if (board.review_i3_paths === null) {
    return { reason: 'scope_growth', detail: 'review.i3_paths policy is unreadable or invalid' };
  }

  const allPaths = [...new Set([...pr.files, ...(pr.rename_sources ?? [])])];
  const i3 = board.review_i3_paths ?? [];
  const highHits = [...pathHighHits(allPaths), ...pathHighTierHits(allPaths, i3, pr.cleared_hazard_paths)];
  if (highHits.length === 0) return null;

  const namedPaths = new Set<string>();
  let unavailableBody = false;
  const scopeIssueNumbers = pr.closes.length > 0
    ? [...new Set(pr.closes)]
    : [...new Set(pr.refs.filter(number => board.parent === undefined || !isParentLink(board.parent, number)))];

  for (const issueNumber of scopeIssueNumbers) {
    const bodyState = board.issue_bodies?.[String(issueNumber)];
    if (board.issue_bodies !== undefined && (bodyState === undefined || bodyState.status !== 'observed')) {
      unavailableBody = true;
    }
    if (bodyState?.status === 'observed') {
      for (const cited of extractIssueScopePaths(bodyState.body)) namedPaths.add(cited);
    }
  }

  if (unavailableBody) {
    return {
      reason: 'scope_growth',
      detail: `cannot verify high-risk path ${highHits[0]!.path} against unavailable linked issue body`,
    };
  }

  const hitSignalsByPath = new Map<string, Set<string>>();
  for (const hit of highHits) {
    const set = hitSignalsByPath.get(hit.path) ?? new Set<string>();
    set.add(hit.signal);
    hitSignalsByPath.set(hit.path, set);
  }
  const namedGlobs = [...namedPaths].filter(entry => entry.includes('*') && entry.includes('/'));
  const violations: ScopeViolation[] = [];
  for (const [hitPath, signals] of hitSignalsByPath) {
    if (!namedPaths.has(hitPath) && !namedGlobs.some(glob => protectedPathMatches(glob, hitPath))) {
      violations.push({ kind: 'high_risk', path: hitPath, signals: [...signals] });
    }
  }

  if (violations.length === 0 || jointDecisionClears(page, violations)) return null;

  const summary = violations
    .map(v => `unlisted high-risk path ${v.path} (${v.signals.join(', ')})`)
    .join('; ');
  return {
    reason: 'scope_growth',
    detail: `PR scope exceeds linked issue boundaries without Joint decision (orchestrator + advisor): ${summary}`,
  };
}

/** Pre-comment gate for review eligibility: shared by `runReview` (to avoid wasted comment reads) and `planReview`. */
export function reviewGateSkip(board: BoardV1, pr: BoardPullRequestV1): { readonly reason: ReviewSkipReason; readonly detail: string } | null {
  if (pr.state !== 'open') return { reason: 'not_open', detail: `the pull request is ${pr.state}` };
  const refused = planRefusal(board, pr);
  if (refused !== null) return refused;
  if (prHasCommentHold(board, pr)) return { reason: 'merge_hold', detail: 'the pull request or a linked issue has a merge hold' };
  const rule = boardPullRequestReviewRule(pr, board.autopilot);
  if (pr.acceptance.status === 'accepted'
    && pr.review_fail === null
    && (pr.acceptance.via !== 'tier_low' || rule === 'none')) {
    return { reason: 'accepted', detail: `an acceptance covers ${pr.head_sha}` };
  }
  if (pr.acceptance.status === 'unknown') return { reason: 'acceptance_unknown', detail: pr.acceptance.reason };
  if (pr.is_draft) {
    if (pr.base_ref !== board.default_branch) {
      return { reason: 'draft', detail: `the pull request is a stacked draft on ${pr.base_ref}` };
    }
    const fastCheck = pr.draft_fast_check;
    if (fastCheck === undefined || fastCheck.status === 'missing') {
      return { reason: 'draft', detail: 'the pull request is a draft without passing fast checks' };
    }
    if (fastCheck.status !== 'success') {
      return { reason: 'ci_not_green', detail: requiredCheckDetail(fastCheck) };
    }
  } else if (pr.required_check.status !== 'success') {
    return { reason: 'ci_not_green', detail: requiredCheckDetail(pr.required_check) };
  }
  return null;
}
