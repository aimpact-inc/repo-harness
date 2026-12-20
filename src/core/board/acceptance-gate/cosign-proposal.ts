import { decodeReaders } from '../../evidence/decode-readers';
import { cosignBodyDigest, validateCosignSubject, type CosignKind, type CosignSubjectV1 } from '../../review/cosign';
import { commentId, isCloudOrigin, WRITE_ACCESS, type BoardCommentPageV1, type BoardCommentV1 } from '../protocol-comments';

const HEADER = 'repo-harness cosign proposal\n';
const FIELDS = ['head_sha', 'kind', 'decision', 'scope', 'evidence'] as const;
const DECISION = /^(?:[^\p{Cc}\p{Cs}]|[\n\t]){1,4096}$/u;

export type CosignProposalErrorCode =
  | 'page_truncated' | 'comment_reference_invalid' | 'comment_missing' | 'comment_ambiguous'
  | 'comment_write_access' | 'comment_provenance_unobserved' | 'comment_cloud_origin'
  | 'proposal_malformed' | 'proposal_ambiguous' | 'head_drift' | 'subject_invalid';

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
}

export type CosignProposalTargetV1 = Omit<CosignProposalSourceV1, 'decision_url'>;

export interface ResolvedCosignProposalV1 {
  readonly subject: CosignSubjectV1;
  readonly decision_text: string;
  readonly evidence_text: readonly { readonly url: string; readonly body: string }[];
}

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

function liveComment({ repository, pr, page }: Pick<CosignProposalSourceV1, 'repository' | 'pr' | 'page'>, url: unknown): BoardCommentV1 {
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
  if (!WRITE_ACCESS.has(comment.author_association)) refuse('comment_write_access');
  // The GraphQL read omits the app field, and isCloudOrigin reads an absent field as local.
  if (comment.performed_via_github_app === undefined) refuse('comment_provenance_unobserved');
  if (isCloudOrigin(comment)) refuse('comment_cloud_origin');
  return comment;
}

/** Only a local write-access author can compete: any account can comment on a public pull request. */
function isCurrentProposal(comment: BoardCommentV1, head: string): boolean {
  if (!WRITE_ACCESS.has(comment.author_association) || isCloudOrigin(comment)) return false;
  try { return parseCosignProposal(comment.body).head_sha === head; } catch { return false; }
}

/** Locate the one proposal on the live head. The URL grants nothing: `resolveCosignProposal` still checks the proposal and its evidence. */
export function findCosignDecisionUrl(source: Omit<CosignProposalSourceV1, 'repository_id' | 'decision_url'>): string {
  if (source.page.truncated !== false) refuse('page_truncated');
  const [proposal, ...others] = source.page.comments.filter(comment => isCurrentProposal(comment, source.head_sha));
  if (proposal === undefined) refuse('comment_missing');
  if (others.length > 0) refuse('proposal_ambiguous');
  return liveComment(source, proposal.url).url;
}

function checkProposal(
  source: CosignProposalTargetV1, proposal: ReturnType<typeof proposalFields>, selected: Pick<BoardCommentV1, 'url' | 'body'>,
) {
  if (proposal.head_sha !== source.head_sha) refuse('head_drift');
  if (source.page.comments.some(comment => comment !== selected && isCurrentProposal(comment, source.head_sha))) refuse('proposal_ambiguous');
  const cited = proposal.evidence.map(url => liveComment(source, url));
  const reference = ({ url, body }: Pick<BoardCommentV1, 'url' | 'body'>) => ({ url, body_sha256: cosignBodyDigest(body) });
  try {
    const subject = validateCosignSubject({
      repository_id: source.repository_id, pr: source.pr, head_sha: source.head_sha,
      kind: proposal.kind, decision: reference(selected), scope: proposal.scope, evidence: cited.map(reference),
    });
    return { subject, cited };
  } catch { refuse('subject_invalid'); }
}

/** Validate a fields file against the target before writing. Preserve array order in the comment that the signer will hash. */
export function decodeCosignProposalFields(value: unknown, source: CosignProposalTargetV1): CosignProposalV1 {
  if (source.page.truncated !== false) refuse('page_truncated');
  const proposal = proposalFields(value);
  // GitHub assigns the id at write time. Use an unused id for validation only. No draft reference leaves this function.
  const used = new Set(source.page.comments.map(comment => commentId(comment.url)));
  let id = 1;
  while (used.has(String(id))) id++;
  const { subject, cited } = checkProposal(source, proposal, {
    url: `https://github.com/${source.repository}/pull/${source.pr}#issuecomment-${id}`, body: proposal.decision,
  });
  return Object.freeze({
    head_sha: subject.head_sha, kind: subject.kind, decision: proposal.decision,
    scope: Object.freeze([...(proposal.scope as string[])]), evidence: Object.freeze(cited.map(comment => comment.url)),
  });
}

/** Bind one live proposal and its cited evidence. The returned text is untrusted signer input and grants nothing. */
export function resolveCosignProposal(source: CosignProposalSourceV1): ResolvedCosignProposalV1 {
  if (source.page.truncated !== false) refuse('page_truncated');
  const selected = liveComment(source, source.decision_url);
  const proposal = parseCosignProposal(selected.body);
  const { subject, cited } = checkProposal(source, proposal, selected);
  const bodies = new Map(cited.map(({ url, body }) => [url, body]));
  return Object.freeze({
    subject, decision_text: proposal.decision,
    evidence_text: Object.freeze(subject.evidence.map(({ url }) => Object.freeze({ url, body: bodies.get(url)! }))),
  });
}
