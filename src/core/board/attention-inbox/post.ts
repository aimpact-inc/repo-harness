import { isDeepStrictEqual } from 'node:util';
import { GIT_OID_PREFIX_SOURCE, isGitOid } from '../../evidence/git-oid';
import { isPublicDevActivityText, isPublicRepoPath } from '../../public-projections/public-text';
import {
  CosignProposalError, decodeCosignProposalFields, parseCosignProposal, serializeCosignProposal,
  type CosignProposalTargetV1, type CosignProposalV1,
} from '../acceptance-gate/cosign-proposal';
import { AUTOPILOT_PARK_CATEGORIES, isAutopilotParkCategory, type AutopilotParkCategory } from '../autopilot';
import { planFromComments } from '../board-snapshot/board';
import { formatIssueRef, parseIssueRef, type IssueRefV1 } from '../github-repository';
import { redactReviewInputText } from '../redaction';
import { decodePlanBlock, decodePlanBlockValue, PLAN_COMMENT_HEADER, renderPlanComment, type PlanBlockV3, type PlanCommentFieldsV1 } from '../plan-block';
import { holdIssueKey, isAutopilotParkReleased, isOwnerQuestionDefaultAction, MERGE_HOLD_HEADER, MERGE_HOLD_RELEASED_HEADER, OWNER_QUESTION_DEFAULT_ACTIONS, parseHoldDurationMs, parseMergeHoldRelease, readMergeHold, renderMergeHoldComment, renderMergeHoldReleaseComment, type BoardMergeHoldV1, type MergeHoldCommentFieldsV1, type MergeHoldReleaseCommentFieldsV1 } from '../merge-hold';
import {
  RELEASE_SET_GO_HEADER,
  parseIsoDeadline,
  parseOwnerInboxCommentFields,
  parseRelativeDurationMs,
  parseReleaseSetGoComment,
  renderReleaseSetGoComment,
  type ReleaseSetGoCommentFieldsV1,
} from './owner-inbox';
import {
  ACCEPTANCE_DISPOSITION_HEADER,
  ADVISOR_PLAN_HEADER,
  BOUNDARY_QUESTION_HEADER,
  BoardSourceError,
  DECISION_HEADER,
  commentId,
  decodeAdvisorPlanBlockValue,
  field,
  openQuestions,
  parseAcceptanceDisposition,
  parseAdvisorPlanComment,
  parseDecisionComment,
  protocolComments,
  renderAcceptanceDispositionComment,
  renderAdvisorPlanComment,
  renderBoundaryQuestionComment,
  renderDecisionComment,
  type AcceptanceDispositionCommentFieldsV1,
  type AdvisorPlanBlockV1,
  type AdvisorPlanCommentFieldsV1,
  type BoardCommentPageV1,
  type BoardCommentV1,
  type BoundaryQuestionCommentFieldsV1,
  type DecisionCommentFieldsV1,
} from '../source';

/**
 * `rh board post`: the protocol comments that the board parses, written from a JSON fields object. Each kind renders one comment
 * next to its parser, and the existing parser decodes the rendered text before anything is posted. A comment is posted only after
 * its own parser accepts the text, so `rh board --parent <n>` never fails on a plan that this command wrote.
 */
export const BOARD_POST_KINDS = ['plan', 'hold', 'release', 'disposition', 'question', 'decision', 'advisor-plan', 'release-set-go', 'cosign-proposal'] as const;
export type BoardPostKind = typeof BOARD_POST_KINDS[number];
type LinePostKind = Exclude<BoardPostKind, 'cosign-proposal'>;

/** An unknown key, a missing required field or a wrong type. Nothing is posted. The message is `<key>: <reason>`. */
export class BoardPostFieldsError extends Error {
  readonly code = 'board_post_fields_invalid' as const;
  constructor(readonly key: string, reason: string) {
    super(`${key}: ${reason}`);
    this.name = 'BoardPostFieldsError';
  }
}

/** The rendered text that the kind's own parser refuses. Nothing is posted. */
export class BoardPostRoundtripError extends Error {
  readonly code = 'board_post_roundtrip_failed' as const;
  constructor(readonly kind: BoardPostKind, detail: string) {
    super(`${kind}: ${detail}`);
    this.name = 'BoardPostRoundtripError';
  }
}

/** The target thread already holds a plan and the fields name no `supersedes`. Nothing is posted. */
export class BoardPostSupersedesError extends Error {
  readonly code = 'board_post_supersedes_required' as const;
  constructor(detail: string) {
    super(detail);
    this.name = 'BoardPostSupersedesError';
  }
}

/** The validated fields of one comment, tagged with its kind. `renderPostBody` and `checkPostBody` take this value. */
export type BoardPostFieldsV1 =
  | { readonly kind: 'plan'; readonly fields: PlanCommentFieldsV1 }
  | { readonly kind: 'hold'; readonly fields: MergeHoldCommentFieldsV1 }
  | { readonly kind: 'release'; readonly fields: MergeHoldReleaseCommentFieldsV1 }
  | { readonly kind: 'disposition'; readonly fields: AcceptanceDispositionCommentFieldsV1 }
  | { readonly kind: 'question'; readonly fields: BoundaryQuestionCommentFieldsV1 }
  | { readonly kind: 'decision'; readonly fields: DecisionCommentFieldsV1 }
  | { readonly kind: 'cosign-proposal'; readonly fields: CosignProposalV1 }
  | { readonly kind: 'advisor-plan'; readonly fields: AdvisorPlanCommentFieldsV1 }
  | { readonly kind: 'release-set-go'; readonly fields: ReleaseSetGoCommentFieldsV1 };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field that the template names, with the reason that a present value is refused. */
interface FieldSpec {
  readonly required: boolean;
  readonly refuse?: (value: unknown) => string | null;
}

const issueNumberList = (value: unknown): string | null => Array.isArray(value) && value.every(entry => Number.isSafeInteger(entry) && (entry as number) > 0)
  ? null : 'not a list of issue numbers';
const parseHoldIssueFieldEntry = (entry: unknown): IssueRefV1 | null => {
  if (typeof entry === 'number') {
    return Number.isSafeInteger(entry) && entry > 0 ? parseIssueRef(String(entry)) : null;
  }
  return typeof entry === 'string' ? parseIssueRef(entry) : null;
};
const holdIssueRefList = (value: unknown): string | null => {
  if (!Array.isArray(value) || value.length === 0) {
    return 'not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)';
  }
  const refs: IssueRefV1[] = [];
  for (const entry of value) {
    const parsed = parseHoldIssueFieldEntry(entry);
    if (parsed === null) return 'not a non-empty list of issue refs (<number> or <owner>/<repo>#<number>)';
    refs.push(parsed);
  }
  return new Set(refs.map(holdIssueKey)).size === refs.length ? null : 'contains duplicate issue refs';
};
const uniqueIssueNumberList = (value: unknown): string | null => {
  const err = issueNumberList(value);
  if (err !== null) return err;
  const list = value as readonly number[];
  if (list.length === 0) return 'empty';
  return new Set(list).size === list.length ? null : 'contains duplicate issue numbers';
};
const findingList = (value: unknown): string | null => Array.isArray(value) && value.length > 0
  && value.every(entry => typeof entry === 'string' && entry.trim() !== '' && !entry.includes(','))
  ? null : 'not a non-empty list of finding ids, none with a comma';
const unavailableScopesList = (value: unknown): string | null => Array.isArray(value)
  && value.every(entry => typeof entry === 'string' && entry.trim() !== '' && !entry.includes(',') && !/[\r\n]/u.test(entry))
  ? null : 'not a list of one-line scope names without commas';
const BASELINE = new RegExp(String.raw`^\S+@${GIT_OID_PREFIX_SOURCE}$`, 'u');
const baseline = (value: unknown): string | null => typeof value === 'string' && BASELINE.test(value) ? null : 'not <branch>@<sha>';
const commentUrl = (value: unknown): string | null => (typeof value === 'string' && commentId(value) !== null ? null : 'not a comment URL');

const parkCategory = (value: unknown): string | null =>
  (isAutopilotParkCategory(value) ? null : `expected one of ${AUTOPILOT_PARK_CATEGORIES.join(', ')}`);
const releaseSubjectSha = (value: unknown): string | null =>
  (typeof value === 'string' && isGitOid(value.toLowerCase()) ? null : 'not a full subject sha');
const isoDeadline = (value: unknown): string | null =>
  (typeof value === 'string' && parseIsoDeadline(value) !== null ? null : 'not a valid ISO-8601 date or timestamp');
const relativeDuration = (value: unknown): string | null =>
  (typeof value === 'string' && parseRelativeDurationMs(value) !== null ? null : 'not a valid relative duration (for example 24h, 7d)');

/** Every field of each kind, keyed as `templates.md` names them. `plan` adds `block`, the plan block object. */
const KINDS: Readonly<Record<LinePostKind, Readonly<Record<string, FieldSpec>>>> = {
  plan: { coordinator: { required: true, refuse: commentUrl }, baseline: { required: true, refuse: baseline }, supersedes: { required: false, refuse: commentUrl }, adopts: { required: false, refuse: commentUrl }, block: { required: true } },
  hold: {
    issues: { required: false, refuse: holdIssueRefList },
    reason: { required: true },
    park: { required: false, refuse: parkCategory },
    recommendation: { required: false },
    default_action: { required: false },
    deadline: { required: false, refuse: isoDeadline },
    after: { required: false },
  },
  release: {
    category: { required: false, refuse: parkCategory },
    subject: { required: false, refuse: releaseSubjectSha },
    reason: { required: true },
  },
  disposition: {
    record: { required: true, refuse: commentUrl },
    subject: { required: true, refuse: value => (isGitOid(value) ? null : 'not a full subject sha') },
    findings: { required: true, refuse: findingList },
    decision: { required: true, refuse: commentUrl },
  },
  question: {
    to: { required: true, refuse: value => (value === 'coordinator' ? null : 'not coordinator') },
    claim: { required: true }, blocker: { required: true }, evidence: { required: true }, options: { required: true }, holding: { required: true },
  },
  decision: {
    re: { required: true, refuse: value => (value === 'parent' || commentId(typeof value === 'string' ? value : '') !== null ? null : "not 'parent' or a comment URL") },
    decision: { required: true },
    why: { required: true },
    applies_to: { required: true, refuse: uniqueIssueNumberList },
  },
  'advisor-plan': {
    baseline: { required: true, refuse: baseline },
    summary: { required: true },
    bundle_audit: { required: true },
    merge_strategy: { required: true },
    source_verified: { required: true },
    supersedes: { required: false, refuse: commentUrl },
    unavailable_scopes: { required: false, refuse: unavailableScopesList },
    block: { required: true },
  },
  'release-set-go': {
    reason: { required: true },
    recommendation: { required: false },
    deadline: { required: false, refuse: isoDeadline },
    after: { required: false, refuse: relativeDuration },
  },
};

/** The comment header of each kind; the roundtrip check reads it back from the rendered text. */
const POST_HEADERS: Readonly<Record<LinePostKind, string>> = {
  plan: PLAN_COMMENT_HEADER, hold: MERGE_HOLD_HEADER, release: MERGE_HOLD_RELEASED_HEADER,
  disposition: ACCEPTANCE_DISPOSITION_HEADER, question: BOUNDARY_QUESTION_HEADER,
  decision: DECISION_HEADER, 'advisor-plan': ADVISOR_PLAN_HEADER, 'release-set-go': RELEASE_SET_GO_HEADER,
};

function parseKind(value: string): BoardPostKind {
  const kind = BOARD_POST_KINDS.find(candidate => candidate === value);
  if (kind === undefined) throw new BoardPostFieldsError('kind', `not one of ${BOARD_POST_KINDS.join(', ')}`);
  return kind;
}

/** A required one-line field value: absent, empty, of another type, or with a line break is refused. */
function text(body: Record<string, unknown>, key: string, spec: FieldSpec): string {
  const value = body[key];
  if (value === undefined || value === null) throw new BoardPostFieldsError(key, 'required');
  if (typeof value !== 'string') throw new BoardPostFieldsError(key, 'not a string');
  if (value.trim() === '') throw new BoardPostFieldsError(key, 'empty');
  const refused = spec.refuse?.(value);
  if (refused !== null && refused !== undefined) throw new BoardPostFieldsError(key, refused);
  // Each field is one `Field: value` line, so a line break would put text outside the field that the parser reads.
  if (/[\r\n]/u.test(value)) throw new BoardPostFieldsError(key, 'holds a line break; each field is one line');
  return value.trim();
}

/** An optional one-line string field: absent/null returns null; a present non-string, blank, invalid, or multi-line value is refused. */
function optionalText(body: Record<string, unknown>, key: string, spec: FieldSpec): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  return text(body, key, spec);
}

/** An optional value of any shape, refused by the spec when it is present. */
function optional<T>(body: Record<string, unknown>, key: string, spec: FieldSpec): T | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  const refused = spec.refuse?.(value);
  if (refused !== null && refused !== undefined) throw new BoardPostFieldsError(key, refused);
  return value as T;
}

function requiredList(body: Record<string, unknown>, key: string, spec: FieldSpec): readonly string[] {
  const value = body[key];
  if (value === undefined || value === null) throw new BoardPostFieldsError(key, 'required');
  const refused = spec.refuse?.(value);
  if (refused !== null && refused !== undefined) throw new BoardPostFieldsError(key, refused);
  return Object.freeze((value as readonly string[]).map(entry => entry.trim()));
}

/** The plan block of the fields, through the block decoder that the board itself uses. */
function planBlock(body: Record<string, unknown>): PlanBlockV3 {
  const value = body.block;
  if (value === undefined || value === null) throw new BoardPostFieldsError('block', 'required');
  try {
    return decodePlanBlockValue(value);
  } catch (error) {
    throw new BoardPostFieldsError('block', (error as Error).message);
  }
}

/** The advisor-plan block of the fields, through the shared advisor-plan block decoder. */
function advisorPlanBlock(body: Record<string, unknown>): AdvisorPlanBlockV1 {
  const value = body.block;
  if (value === undefined || value === null) throw new BoardPostFieldsError('block', 'required');
  try {
    return decodeAdvisorPlanBlockValue(value);
  } catch (error) {
    throw new BoardPostFieldsError('block', (error as Error).message);
  }
}

/**
 * The fields of one comment, from the JSON object of `--fields-file`. Every key is a field of the template in `templates.md`,
 * or `block` for `plan`/`advisor-plan`. An unknown key, a missing required field or a wrong type throws `BoardPostFieldsError` before anything is
 * posted.
 */
export function decodePostFields(kindName: string, value: unknown, target?: CosignProposalTargetV1): BoardPostFieldsV1 {
  const kind = parseKind(kindName);
  if (kind === 'cosign-proposal') {
    if (!target) throw new BoardPostFieldsError(kind, 'requires a live pull request');
    try {
      const fields = decodeCosignProposalFields(value, target);
      if (!isPublicDevActivityText(fields.decision) || !fields.scope.every(isPublicRepoPath)
        || [fields.decision, ...fields.scope, ...fields.evidence].some(text => redactReviewInputText(text) !== text)) {
        throw new BoardPostFieldsError(kind, 'proposal contains private text');
      }
      return { kind, fields };
    } catch (error) {
      if (error instanceof CosignProposalError) throw new BoardPostFieldsError(kind, error.code);
      throw error;
    }
  }
  const specs = KINDS[kind];
  if (!isRecord(value)) throw new BoardPostFieldsError('fields', 'not a JSON object');
  for (const key of Object.keys(value)) if (specs[key] === undefined) throw new BoardPostFieldsError(key, 'not a field of this kind');
  switch (kind) {
    case 'plan': {
      const adopts = optional<string>(value, 'adopts', specs.adopts!);
      return { kind, fields: Object.freeze({
        coordinator: text(value, 'coordinator', specs.coordinator!), baseline: text(value, 'baseline', specs.baseline!),
        supersedes: optional<string>(value, 'supersedes', specs.supersedes!),
        ...(adopts === null ? {} : { adopts }),
        block: planBlock(value),
      }) };
    }
    case 'hold': {
      const rawIssues = optional<readonly unknown[]>(value, 'issues', specs.issues!);
      const issues = rawIssues === null
        ? null
        : Object.freeze(rawIssues.map(entry => Object.freeze(parseHoldIssueFieldEntry(entry)!)));
      const park = optional<AutopilotParkCategory>(value, 'park', specs.park!);
      const hasDefault = value.default_action !== undefined && value.default_action !== null;
      const hasAfter = value.after !== undefined && value.after !== null;
      const recommendation = optionalText(value, 'recommendation', specs.recommendation!);
      const rawDeadline = optionalText(value, 'deadline', specs.deadline!);
      let default_action: string | null = null;
      let after: string | null = null;
      if (hasDefault || hasAfter) {
        if (park !== 'owner_question') {
          throw new BoardPostFieldsError(hasDefault ? 'default_action' : 'after', 'allowed only with park=owner_question');
        }
        if (rawDeadline !== null && hasAfter) throw new BoardPostFieldsError('after', 'cannot combine deadline and after');
        if (!hasDefault) throw new BoardPostFieldsError('default_action', 'default_action and after must be provided together');
        if (!hasAfter) throw new BoardPostFieldsError('after', 'default_action and after must be provided together');
        default_action = text(value, 'default_action', {
          required: true,
          refuse: raw => (isOwnerQuestionDefaultAction(raw) ? null : `expected one of ${OWNER_QUESTION_DEFAULT_ACTIONS.join(', ')}`),
        });
        after = text(value, 'after', {
          required: true,
          refuse: raw => (parseHoldDurationMs(raw) === null ? 'not a duration such as 30m, 24h or 7d' : null),
        });
      }
      if (rawDeadline !== null && park !== 'owner_question') {
        throw new BoardPostFieldsError('deadline', 'allowed only with park=owner_question');
      }
      if (park !== null && issues !== null) throw new BoardPostFieldsError('issues', 'park one item by its target number');
      const deadline = rawDeadline === null ? null : parseIsoDeadline(rawDeadline);
      return {
        kind,
        fields: Object.freeze({
          issues,
          park,
          default_action,
          after,
          reason: text(value, 'reason', specs.reason!),
          ...(recommendation === null ? {} : { recommendation }),
          ...(deadline === null ? {} : { deadline }),
        }),
      };
    }
    case 'release': {
      const category = optional<AutopilotParkCategory>(value, 'category', specs.category!);
      const rawSubject = optional<string>(value, 'subject', specs.subject!);
      const subject = rawSubject === null ? null : rawSubject.toLowerCase();
      if ((category === null) !== (subject === null)) {
        const missing = category === null ? 'category' : 'subject';
        throw new BoardPostFieldsError(missing, 'category and subject must be provided together');
      }
      return { kind, fields: Object.freeze({ category, subject, reason: text(value, 'reason', specs.reason!) }) };
    }
    case 'disposition':
      return { kind, fields: Object.freeze({
        record: text(value, 'record', specs.record!), subject: text(value, 'subject', specs.subject!),
        findings: requiredList(value, 'findings', specs.findings!), decision: text(value, 'decision', specs.decision!),
      }) };
    case 'question':
      return { kind, fields: Object.freeze({
        to: text(value, 'to', specs.to!) as 'coordinator', claim: text(value, 'claim', specs.claim!),
        blocker: text(value, 'blocker', specs.blocker!), evidence: text(value, 'evidence', specs.evidence!),
        options: text(value, 'options', specs.options!), holding: text(value, 'holding', specs.holding!),
      }) };
    case 'decision': {
      const appliesTo = value.applies_to;
      if (appliesTo === undefined || appliesTo === null) throw new BoardPostFieldsError('applies_to', 'required');
      const refused = specs.applies_to!.refuse?.(appliesTo);
      if (refused !== null && refused !== undefined) throw new BoardPostFieldsError('applies_to', refused);
      return { kind, fields: Object.freeze({
        re: text(value, 're', specs.re!),
        decision: text(value, 'decision', specs.decision!),
        why: text(value, 'why', specs.why!),
        applies_to: Object.freeze([...(appliesTo as readonly number[])]),
      }) };
    }
    case 'advisor-plan': {
      const rawScopes = optional<readonly string[]>(value, 'unavailable_scopes', specs.unavailable_scopes!);
      const unavailableScopes = rawScopes === null ? [] : [...new Set(rawScopes.map(entry => entry.trim()).filter(Boolean))];
      return { kind, fields: Object.freeze({
        baseline: text(value, 'baseline', specs.baseline!),
        summary: text(value, 'summary', specs.summary!),
        bundle_audit: text(value, 'bundle_audit', specs.bundle_audit!),
        merge_strategy: text(value, 'merge_strategy', specs.merge_strategy!),
        source_verified: text(value, 'source_verified', specs.source_verified!),
        supersedes: optional<string>(value, 'supersedes', specs.supersedes!),
        ...(unavailableScopes.length === 0 ? {} : { unavailable_scopes: Object.freeze(unavailableScopes) }),
        block: advisorPlanBlock(value),
      }) };
    }
    case 'release-set-go': {
      const recommendation = optionalText(value, 'recommendation', specs.recommendation!);
      const rawDeadline = optionalText(value, 'deadline', specs.deadline!);
      const after = optionalText(value, 'after', specs.after!);
      if (rawDeadline !== null && after !== null) throw new BoardPostFieldsError('after', 'cannot combine deadline and after');
      const deadline = rawDeadline === null ? null : parseIsoDeadline(rawDeadline);
      return {
        kind,
        fields: Object.freeze({
          reason: text(value, 'reason', specs.reason!),
          ...(recommendation === null ? {} : { recommendation }),
          ...(deadline === null ? {} : { deadline }),
          ...(after === null ? {} : { after }),
        }),
      };
    }
  }
}

/** The comment text of one kind, from its validated fields. */
export function renderPostBody(post: BoardPostFieldsV1): string {
  switch (post.kind) {
    case 'plan': return renderPlanComment(post.fields);
    case 'hold': return renderMergeHoldComment(post.fields);
    case 'release': return renderMergeHoldReleaseComment(post.fields);
    case 'disposition': return renderAcceptanceDispositionComment(post.fields);
    case 'question': return renderBoundaryQuestionComment(post.fields);
    case 'decision': return renderDecisionComment(post.fields);
    case 'cosign-proposal': return serializeCosignProposal(post.fields);
    case 'advisor-plan': return renderAdvisorPlanComment(post.fields);
    case 'release-set-go': return renderReleaseSetGoComment(post.fields);
  }
}

/** One comment as a reader sees it, for the parsers that take a page. */
const posted = (body: string, at: string): BoardCommentV1 => Object.freeze({ url: 'https://github.com/o/r/issues/1#issuecomment-1', created_at: at, author_association: 'OWNER', body });
const page = (comments: readonly BoardCommentV1[]): BoardCommentPageV1 => Object.freeze({ truncated: false, comments: Object.freeze(comments) });

/**
 * Decode the rendered comment with the parser of its kind, and compare the values that the parser returns with the fields. A comment
 * that its own parser refuses, or reads back with another value, throws `BoardPostRoundtripError`, so `rh board` cannot meet a plan or
 * a hold that this command wrote.
 */
export function checkPostBody(post: BoardPostFieldsV1, body: string): void {
  if (post.kind === 'cosign-proposal') {
    try {
      if (isDeepStrictEqual(parseCosignProposal(body), post.fields)) return;
    } catch (error) {
      if (!(error instanceof CosignProposalError)) throw error;
    }
    throw new BoardPostRoundtripError(post.kind, 'the proposal did not roundtrip');
  }
  const header = body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
  if (header !== POST_HEADERS[post.kind]) throw new BoardPostRoundtripError(post.kind, `the first line is ${JSON.stringify(header)}`);
  const disagree = (what: string): never => { throw new BoardPostRoundtripError(post.kind, `${what} reads back with another value`); };
  switch (post.kind) {
    case 'plan': {
      let block: PlanBlockV3;
      try { block = decodePlanBlock(body); } catch (error) { throw new BoardPostRoundtripError(post.kind, (error as Error).message); }
      if (JSON.stringify(block) !== JSON.stringify(post.fields.block)) disagree('the plan block');
      if (field(body, 'Adopts') !== (post.fields.adopts ?? null)) disagree('the `Adopts:` line');
      return;
    }
    case 'hold': {
      let hold: BoardMergeHoldV1;
      try {
        hold = readMergeHold(page([posted(body, '2026-01-01T00:00:00Z')]), post.fields.issues !== null);
      } catch (error) {
        if (error instanceof BoardSourceError) throw new BoardPostRoundtripError(post.kind, error.message);
        throw error;
      }
      if (hold.status !== 'held' || hold.holds.length !== 1) return disagree('the hold');
      const { issues, park } = hold.holds[0]!;
      if (post.fields.issues !== null && (issues === null
        || issues.length !== post.fields.issues.length
        || issues.some((ref, index) => formatIssueRef(ref) !== formatIssueRef(post.fields.issues![index]!)))) {
        return disagree('the `Issues:` line');
      }
      if ((park?.category ?? null) !== (post.fields.park ?? null)
        || (park !== undefined && park.reason !== post.fields.reason)
        || (park?.default_action ?? null) !== (post.fields.default_action ?? null)
        || (park?.after ?? null) !== (post.fields.after ?? null)) return disagree('the park');
      const inboxFields = parseOwnerInboxCommentFields(body, '2026-01-01T00:00:00Z');
      if (inboxFields.question !== post.fields.reason
        || inboxFields.recommendation !== (post.fields.recommendation ?? null)
        || inboxFields.default_action !== (post.fields.default_action ?? null)) return disagree('the owner inbox fields');
      if (post.fields.deadline != null && inboxFields.deadline !== post.fields.deadline) return disagree('the `Deadline:` line');
      if (post.fields.after != null && inboxFields.deadline === null) return disagree('the `After:` line');
      if (post.fields.deadline == null && post.fields.after == null && inboxFields.deadline !== null) return disagree('the deadline');
      return;
    }
    case 'release': {
      const parsed = parseMergeHoldRelease(body);
      if (parsed === null || parsed.reason !== post.fields.reason
        || parsed.category !== (post.fields.category ?? null)
        || parsed.subject !== (post.fields.subject?.toLowerCase() ?? null)) return disagree('the release');
      if (post.fields.category != null && post.fields.subject != null) {
        const priorPark = renderMergeHoldComment({ issues: null, park: post.fields.category, reason: 'earlier' });
        const parkThread = page([posted(priorPark, '2026-01-01T00:00:00Z'), posted(body, '2026-01-02T00:00:00Z')]);
        if (readMergeHold(parkThread, false, post.fields.subject).status !== 'none'
          || !isAutopilotParkReleased(parkThread, post.fields.category, post.fields.subject)) return disagree('the park release');
        const stopThread = page([posted('repo-harness merge hold\nReason: stop', '2026-01-01T00:00:00Z'), posted(body, '2026-01-02T00:00:00Z')]);
        if (readMergeHold(stopThread, false, post.fields.subject).status !== 'held') return disagree('the park release');
        return;
      }
      // A plain release ends every older hold on the same thread that it is strictly newer than.
      const released = readMergeHold(page([posted('repo-harness merge hold\nReason: earlier', '2026-01-01T00:00:00Z'), posted(body, '2026-01-02T00:00:00Z')]), true);
      if (released.status !== 'none') return disagree('the release');
      return;
    }
    case 'disposition': {
      const parsed = parseAcceptanceDisposition(posted(body, '2026-01-01T00:00:00Z'));
      if (parsed === null) return disagree('the disposition');
      if (parsed.subject_sha !== post.fields.subject || parsed.findings.join(',') !== post.fields.findings.join(',')
        || parsed.record !== commentId(post.fields.record)) return disagree('the disposition');
      return;
    }
    case 'question': {
      const questions = openQuestions(page([posted(body, '2026-01-01T00:00:00Z')]));
      if (questions.status !== 'observed' || questions.questions.length !== 1) return disagree('the question');
      return;
    }
    case 'decision': {
      const parsed = parseDecisionComment(posted(body, '2026-01-01T00:00:00Z'));
      const expectedRe = post.fields.re === 'parent' ? 'parent' : commentId(post.fields.re);
      if (parsed === null || parsed.re !== expectedRe || parsed.decision !== post.fields.decision
        || parsed.why !== post.fields.why || parsed.applies_to.join(',') !== post.fields.applies_to.join(',')) {
        return disagree('the decision');
      }
      return;
    }
    case 'advisor-plan': {
      const parsed = parseAdvisorPlanComment(posted(body, '2026-01-01T00:00:00Z'));
      const expectedSupersedes = post.fields.supersedes === null ? null : commentId(post.fields.supersedes);
      const expectedScopes = post.fields.unavailable_scopes ?? [];
      const actualScopes = parsed?.unavailable_scopes ?? [];
      if (parsed === null || parsed.baseline !== post.fields.baseline || parsed.summary !== post.fields.summary
        || parsed.bundle_audit !== post.fields.bundle_audit || parsed.merge_strategy !== post.fields.merge_strategy
        || parsed.source_verified !== post.fields.source_verified || parsed.supersedes !== expectedSupersedes
        || actualScopes.join(',') !== expectedScopes.join(',')
        || JSON.stringify(parsed.block) !== JSON.stringify(post.fields.block)) {
        return disagree('the advisor-plan');
      }
      return;
    }
    case 'release-set-go': {
      const parsed = parseReleaseSetGoComment(posted(body, '2026-01-01T00:00:00Z'));
      if (parsed === null || parsed.question !== post.fields.reason
        || parsed.recommendation !== (post.fields.recommendation ?? null)
        || parsed.default_action !== null) {
        return disagree('the release-set-go');
      }
      if (post.fields.deadline != null && parsed.deadline !== post.fields.deadline) return disagree('the `Deadline:` line');
      if (post.fields.after != null && parsed.deadline === null) return disagree('the `After:` line');
      if (post.fields.deadline == null && post.fields.after == null && parsed.deadline !== null) return disagree('the deadline');
      return;
    }
  }
}

/** The plan comments of a thread, oldest first: the URLs that a `supersedes` field may name. */
export function planCommentUrls(page: BoardCommentPageV1): readonly string[] {
  return protocolComments(page, POST_HEADERS.plan).map(comment => comment.url);
}

/** The advisor-plan comments of a thread, oldest first: the URLs that an `adopts` field may name. */
export function advisorPlanCommentUrls(page: BoardCommentPageV1): readonly string[] {
  return protocolComments(page, POST_HEADERS['advisor-plan']).map(comment => comment.url);
}

/** Validate `adopts`: when present, `thread` must not be truncated and must contain the named write-access `advisor-plan` comment URL. */
export function checkPlanAdopts(fields: PlanCommentFieldsV1, thread: BoardCommentPageV1): void {
  if (fields.adopts == null) return;
  if (thread.truncated) {
    throw new BoardPostFieldsError('adopts', 'the comment read was truncated, so advisor-plan comments on this thread are unknown');
  }
  const advisorPlans = advisorPlanCommentUrls(thread);
  if (!advisorPlans.includes(fields.adopts)) {
    throw new BoardPostFieldsError('adopts', `not an advisor-plan comment URL of this thread: ${advisorPlans.join(', ')}`);
  }
}

/**
 * The `supersedes` rule of `plan`: a thread that already holds a plan takes a new plan only with `Supersedes:`, and that URL must name
 * a plan comment of the same thread. The rule reads the plan with `planFromComments`, the same read that the board uses. `truncated`:
 * the read did not return every comment, so the rule fails closed.
 */
export function checkPlanSupersedes(fields: PlanCommentFieldsV1, thread: BoardCommentPageV1): void {
  const plan = planFromComments(thread);
  if (plan.status === 'absent') {
    // An absent plan under a truncated read can still be an older comment that the read did not return.
    if (thread.truncated) throw new BoardPostFieldsError('supersedes', 'the comment read was truncated, so an older plan comment is unknown');
    if (fields.supersedes === null) return;
    throw new BoardPostFieldsError('supersedes', 'the thread holds no plan comment to supersede');
  }
  if (fields.supersedes === null) {
    const of = plan.status === 'observed' ? `the plan ${plan.comment_url}` : `a plan at ${plan.comment_url} that does not decode`;
    throw new BoardPostSupersedesError(`the thread already holds ${of}; name it in supersedes${thread.truncated ? ' (the comment read was truncated, so older plan comments are unknown)' : ''}`);
  }
  const plans = planCommentUrls(thread);
  if (!plans.includes(fields.supersedes)) throw new BoardPostFieldsError('supersedes', `not a plan comment URL of this thread: ${plans.join(', ')}`);
  if (thread.truncated) throw new BoardPostFieldsError('supersedes', 'the comment read was truncated, so an older plan comment is unknown');
}
