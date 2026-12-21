import { decodeReaders } from '../../evidence/decode-readers';
import { cosignBodyDigest, validateCosignSubject, type CosignKind, type CosignSubjectV1 } from '../../review/cosign';
import { cosignInputRefusal, type CosignInputV1 } from '../../review/cosign-packet';
import { commentId, isCloudOrigin, JOINT_DECISION_MARKER, WRITE_ACCESS, type BoardCommentPageV1, type BoardCommentV1 } from '../protocol-comments';

const HEADER = 'repo-harness cosign proposal\n';
const FIELDS = ['head_sha', 'kind', 'decision', 'scope', 'evidence'] as const;
const DECISION = /^(?:[^\p{Cc}\p{Cs}]|[\n\t]){1,4096}$/u;

export type CosignProposalErrorCode =
  | 'page_truncated' | 'comment_reference_invalid' | 'comment_missing' | 'comment_ambiguous'
  | 'comment_write_access' | 'comment_provenance_unobserved' | 'comment_cloud_origin'
  | 'proposal_malformed' | 'proposal_ambiguous' | 'head_drift' | 'subject_invalid'
  | 'joint_decision_required' | 'proposal_private' | 'input_too_large';

/** Comment text and parser messages stay out of the error: callers may log it. */
export class CosignProposalError extends Error {
  constructor(readonly code: CosignProposalErrorCode) {
    super(`cosign proposal refused: ${code}`);
    this.name = 'CosignProposalError';
  }
}

export interface CosignProposalV1 {
  readonly head_sha: string;
  readonly kind: CosignKind;
  readonly decision: string;
  readonly scope: readonly string[];
  /** URLs of other comments on the same pull request. */
  readonly evidence: readonly string[];
}

export interface CosignProposalSourceV1 {
  readonly repository: string;
  readonly repository_id: string;
  readonly pr: number;
  readonly head_sha: string;
  readonly decision_url: string;
  readonly page: BoardCommentPageV1;
  /**
   * The effective repository write access of a comment author. Undefined when GitHub gave no usable answer.
   * The author association of an organization member or collaborator can hold read access only.
   */
  readonly writer: (login: string) => boolean | undefined;
}

export type CosignProposalTargetV1 = Omit<CosignProposalSourceV1, 'decision_url'>;

export type ResolvedCosignProposalV1 = CosignInputV1;

function refuse(code: CosignProposalErrorCode): never {
  throw new CosignProposalError(code);
}

const d = decodeReaders(() => refuse('proposal_malformed'));

export function parseCosignProposal(body: string) {
  const text = body.replace(/\r\n/gu, '\n');
  if (!text.startsWith(HEADER)) refuse('proposal_malformed');
  const json = text.slice(HEADER.length);
  let value: unknown;
  try {
    value = JSON.parse(json);
    // JSON.parse keeps only the last of repeated keys, so the text must be its own value written out.
    if (JSON.stringify(value) !== json) refuse('proposal_malformed');
  } catch { refuse('proposal_malformed'); }
  return proposalFields(value);
}

function proposalFields(value: unknown) {
  const v = d.obj(value, FIELDS, 'proposal');
  const decision = d.match(v.decision, DECISION, 'decision');
  if (decision !== decision.trim()) refuse('proposal_malformed');
  return { head_sha: v.head_sha, kind: v.kind, decision, scope: v.scope, evidence: d.array(v.evidence, 'evidence') };
}

/** The comment body to post. `resolveCosignProposal` checks it against the live pull request. */
export function serializeCosignProposal(proposal: CosignProposalV1): string {
  const { head_sha, kind, decision, scope, evidence } = proposal;
  const body = HEADER + JSON.stringify({ head_sha, kind, decision, scope, evidence });
  parseCosignProposal(body);
  return body;
}

function liveComment({ repository, pr, page, writer }: Pick<CosignProposalSourceV1, 'repository' | 'pr' | 'page' | 'writer'>, url: unknown): BoardCommentV1 {
  const id = typeof url === 'string' ? commentId(url) : null;
  if (id === null) refuse('comment_reference_invalid');
  // GitHub names are case-insensitive; the cited URL itself must equal the live URL.
  const canonical = `https://github.com/${repository}/pull/${pr}#issuecomment-${id}`;
  if ((url as string).toLowerCase() !== canonical.toLowerCase()) refuse('comment_reference_invalid');
  const matches = page.comments.filter(comment => commentId(comment.url) === id);
  if (matches.length === 0) refuse('comment_missing');
  if (matches.length > 1) refuse('comment_ambiguous');
  const comment = matches[0]!;
  if (comment.url !== url) refuse('comment_reference_invalid');
  if (!WRITE_ACCESS.has(comment.author_association) || !comment.author_login || writer(comment.author_login) !== true) {
    refuse('comment_write_access');
  }
  // The GraphQL read omits the app field, and isCloudOrigin reads an absent field as local.
  if (comment.performed_via_github_app === undefined) refuse('comment_provenance_unobserved');
  if (isCloudOrigin(comment)) refuse('comment_cloud_origin');
  return comment;
}

/** Only a local write-access author can compete: any account can comment on a public pull request. An unproven author still competes. */
function isCurrentProposal(comment: BoardCommentV1, head: string, writer: CosignProposalSourceV1['writer']): boolean {
  if (!WRITE_ACCESS.has(comment.author_association) || isCloudOrigin(comment)) return false;
  try { if (parseCosignProposal(comment.body).head_sha !== head) return false; } catch { return false; }
  // Only a proposal for this head costs a permission read.
  return !comment.author_login || writer(comment.author_login) !== false;
}

/** Locate the one proposal on the live head. The URL grants nothing: `resolveCosignProposal` still checks the proposal and its evidence. */
export function findCosignDecisionUrl(source: Omit<CosignProposalSourceV1, 'repository_id' | 'decision_url'>): string {
  if (source.page.truncated !== false) refuse('page_truncated');
  const [proposal, ...others] = source.page.comments.filter(comment => isCurrentProposal(comment, source.head_sha, source.writer));
  if (proposal === undefined) refuse('comment_missing');
  if (others.length > 0) refuse('proposal_ambiguous');
  return liveComment(source, proposal.url).url;
}

/** A mention in discussion or the optional seat footer alone cannot supply the record and reason. */
function hasJointDecision(body: string): boolean {
  const text = body.trimStart();
  const marker = JOINT_DECISION_MARKER.exec(text);
  if (marker?.index !== 0) return false;
  const tail = text.slice(marker[0].length);
  if (!/^[:\s]/u.test(tail)) return false;
  const reason = tail.trim().replace(/^:\s*/u, '').replace(/^Reason:\s*/iu, '');
  return !/^Seat:/iu.test(reason) && /[\p{L}\p{N}]/u.test(reason);
}

function checkProposal(
  source: CosignProposalTargetV1, proposal: ReturnType<typeof proposalFields>,
  selected: Pick<BoardCommentV1, 'url' | 'body'> & Partial<Pick<BoardCommentV1, 'created_at'>>,
) {
  if (proposal.head_sha !== source.head_sha) refuse('head_drift');
  if (source.page.comments.some(comment => comment !== selected && isCurrentProposal(comment, source.head_sha, source.writer))) refuse('proposal_ambiguous');
  const cited = proposal.evidence.map(url => liveComment(source, url));
  const reference = ({ url, body }: Pick<BoardCommentV1, 'url' | 'body'>) => ({ url, body_sha256: cosignBodyDigest(body) });
  let subject: CosignSubjectV1;
  try {
    subject = validateCosignSubject({
      repository_id: source.repository_id, pr: source.pr, head_sha: source.head_sha,
      kind: proposal.kind, decision: reference(selected), scope: proposal.scope, evidence: cited.map(reference),
    });
  } catch { refuse('subject_invalid'); }

  const bodies = new Map(cited.map(({ url, body }) => [url, body]));
  const resolved = Object.freeze({
    subject, decision_text: proposal.decision,
    evidence_text: Object.freeze(subject.evidence.map(({ url }) => Object.freeze({ url, body: bodies.get(url)! }))),
  });
  const failure = cosignInputRefusal(resolved);
  if (failure) refuse(failure);
  if (!cited.some(comment => hasJointDecision(comment.body)
    && (selected.created_at === undefined || Date.parse(comment.created_at) <= Date.parse(selected.created_at)))) {
    refuse('joint_decision_required');
  }
  return resolved;
}

/** Validate a fields file against the target before writing. Preserve array order in the comment that the signer will hash. */
export function decodeCosignProposalFields(value: unknown, source: CosignProposalTargetV1): CosignProposalV1 {
  if (source.page.truncated !== false) refuse('page_truncated');
  const proposal = proposalFields(value);
  // Budget the full 20 digits accepted by the subject validator. GitHub assigns the actual id after the post.
  const used = new Set(source.page.comments.map(comment => commentId(comment.url)));
  let id = 10n ** 19n;
  while (used.has(String(id))) id++;
  const { subject } = checkProposal(source, proposal, {
    url: `https://github.com/${source.repository}/pull/${source.pr}#issuecomment-${id}`, body: proposal.decision,
  });
  return Object.freeze({
    head_sha: subject.head_sha, kind: subject.kind, decision: proposal.decision,
    scope: Object.freeze([...(proposal.scope as string[])]), evidence: Object.freeze([...(proposal.evidence as string[])]),
  });
}

/** Bind one live proposal and its cited evidence. The returned text is untrusted signer input and grants nothing. */
export function resolveCosignProposal(source: CosignProposalSourceV1): ResolvedCosignProposalV1 {
  if (source.page.truncated !== false) refuse('page_truncated');
  const selected = liveComment(source, source.decision_url);
  const proposal = parseCosignProposal(selected.body);
  return checkProposal(source, proposal, selected);
}
