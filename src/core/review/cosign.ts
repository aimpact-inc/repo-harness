import { isDeepStrictEqual } from 'node:util';
import { byteCompare } from '../evidence/byte-compare';
import { canonicalize } from '../evidence/canonical-json';
import { decodeReaders } from '../evidence/decode-readers';
import { isNonNullGitOid } from '../evidence/git-oid';
import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';
import { SHA256_PREFIXED_PATTERN } from '../evidence/sha256-pattern';
import { modelFamily } from './model-family';
import { SESSION_LOG_HOSTS, type SessionLogHost } from './session-log';

const KINDS = ['scope_growth', 'review_row_skip', 'invariant_residual'] as const;
export type CosignKind = (typeof KINDS)[number];

export interface CosignRefV1 {
  readonly url: string;
  readonly body_sha256: string;
}

export interface CosignSubjectV1 {
  readonly repository_id: string;
  readonly pr: number;
  readonly head_sha: string;
  readonly kind: CosignKind;
  readonly decision: CosignRefV1;
  readonly scope: readonly string[];
  readonly evidence: readonly CosignRefV1[];
}

export interface CosignActorV1 {
  readonly session_id: string;
  readonly harness: SessionLogHost;
  readonly actual_model: string;
}

export type CosignReviewV1 =
  | { readonly mode: 'standalone' }
  | { readonly mode: 'combined'; readonly review_started: boolean; readonly writer_model: string };

export interface CosignRequestV1 {
  readonly protocol: 1;
  readonly kind: 'repo-harness-cosign-request';
  readonly request_id: string;
  readonly subject: CosignSubjectV1;
  readonly subject_sha256: string;
  readonly initiator: CosignActorV1;
  readonly review: CosignReviewV1;
}

export interface CosignAnswerV1 {
  readonly protocol: 1;
  readonly kind: 'repo-harness-cosign-answer';
  readonly request_id: string;
  readonly subject_sha256: string;
  readonly verdict: 'COSIGNED' | 'REJECTED';
  readonly reason: string;
}

/** The collector supplies one bound session, its exact launch matches and its final assistant answer. */
export interface CosignObservationV1 {
  readonly signer: CosignActorV1;
  readonly matching_prompts: number;
  readonly answer: unknown;
}

export interface CosignReceiptV1 {
  readonly protocol: 1;
  readonly kind: 'repo-harness-cosign-receipt';
  readonly request: CosignRequestV1;
  readonly signer: CosignActorV1;
  readonly answer: CosignAnswerV1;
}

function refuse(reason: string): never {
  throw new Error('cosign refused: ' + reason);
}

const d = decodeReaders(field => refuse('invalid ' + field));
const SUBJECT_FIELDS = ['repository_id', 'pr', 'head_sha', 'kind', 'decision', 'scope', 'evidence'] as const;
const ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const COMMENT = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/(?!\.{1,2}\/)[A-Za-z0-9._-]{1,100})\/(?:pull|issues)\/([1-9][0-9]{0,15})#issuecomment-([1-9][0-9]{0,19})$/u;

function line(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max || value !== value.trim()
    || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) refuse('invalid ' + field);
  return value;
}

export function cosignBodyDigest(body: string): string {
  if (typeof body !== 'string' || !body.trim() || /[\0\p{Cs}]/u.test(body)) refuse('invalid comment body');
  return sha256Prefixed(body.replace(/\r\n/gu, '\n'));
}

/** The live reader resolves the repository ID, checks origin and access, and selects existing comments. */
export function validateCosignSubject(value: unknown): CosignSubjectV1 {
  const v = d.obj(value, SUBJECT_FIELDS, 'subject');
  const repository_id = d.match(v.repository_id, /^[1-9][0-9]{0,19}$/u, 'repository_id');
  const pr = d.count(v.pr, 'pr');
  if (!pr) refuse('invalid pr');
  if (!isNonNullGitOid(v.head_sha)) refuse('invalid head_sha');
  const kind = d.oneOf(v.kind, KINDS, 'decision kind');
  const entries = d.array(v.scope, 'scope');
  if (entries.length < 1 || entries.length > 64) refuse('scope requires 1 to 64 entries');
  const scope = Array.from(entries, entry => line(entry, 'scope entry', 512)).sort(byteCompare);
  if (new Set(scope).size !== scope.length) refuse('duplicate scope entry');

  const comments = new Set<string>();
  let repository: string | undefined;
  function reference(raw: unknown, label: string): CosignRefV1 {
    const ref = d.obj(raw, ['url', 'body_sha256'], label);
    const url = line(ref.url, label + ' URL', 256);
    const match = COMMENT.exec(url);
    if (!match) refuse('invalid ' + label + ' comment URL');
    const [, repo, number, id] = match;
    repository ??= repo;
    if (number !== String(pr) || repository !== repo) refuse(label + ' must reference the same PR');
    if (comments.has(id)) refuse('duplicate comment reference');
    comments.add(id);
    return Object.freeze({ url, body_sha256: d.match(ref.body_sha256, SHA256_PREFIXED_PATTERN, label + ' body_sha256') });
  }
  const decision = reference(v.decision, 'decision');
  const refs = d.array(v.evidence, 'evidence');
  if (refs.length < 1 || refs.length > 16) refuse('evidence requires 1 to 16 comments');
  const evidence = Array.from(refs, entry => reference(entry, 'evidence')).sort((a, b) => byteCompare(a.url, b.url));
  return Object.freeze({ repository_id, pr, head_sha: v.head_sha, kind, decision,
    scope: Object.freeze(scope), evidence: Object.freeze(evidence) });
}

function bindSubject(value: unknown) {
  const subject = validateCosignSubject(value);
  return { subject, subject_sha256: sha256Prefixed(canonicalize(subject)) };
}

export function cosignSubjectDigest(subject: CosignSubjectV1): string {
  return bindSubject(subject).subject_sha256;
}

export function validateCosignAnswer(value: unknown): CosignAnswerV1 {
  const v = d.obj(value, ['protocol', 'kind', 'request_id', 'subject_sha256', 'verdict', 'reason'], 'answer');
  if (v.protocol !== 1 || v.kind !== 'repo-harness-cosign-answer') refuse('invalid answer protocol or kind');
  return Object.freeze({
    protocol: v.protocol, kind: v.kind,
    request_id: d.match(v.request_id, ID, 'answer request_id'),
    subject_sha256: d.match(v.subject_sha256, SHA256_PREFIXED_PATTERN, 'answer subject_sha256'),
    verdict: d.oneOf(v.verdict, ['COSIGNED', 'REJECTED'] as const, 'answer verdict'),
    reason: line(v.reason, 'answer reason', 2048),
  });
}

function actor(value: unknown, role: string): CosignActorV1 {
  const v = d.obj(value, ['session_id', 'harness', 'actual_model'], role);
  const session_id = d.match(v.session_id, ID, role + ' session_id');
  const harness = d.oneOf(v.harness, SESSION_LOG_HOSTS, role + ' harness');
  const actual_model = line(v.actual_model, role + ' actual_model', 512);
  if (!modelFamily(actual_model)) refuse('unknown ' + role + ' model family');
  return Object.freeze({ session_id, harness, actual_model });
}

function reviewAtLaunch(value: unknown): CosignReviewV1 {
  if (isRecord(value) && value.mode === 'standalone') {
    d.obj(value, ['mode'], 'standalone review');
    return Object.freeze({ mode: 'standalone' });
  }
  const v = d.obj(value, ['mode', 'review_started', 'writer_model'], 'combined review');
  if (v.mode !== 'combined') refuse('invalid review mode');
  if (v.review_started !== false) refuse('combined review must be confirmed unstarted');
  const writer_model = line(v.writer_model, 'writer_model', 512);
  if (!modelFamily(writer_model)) refuse('unknown writer model family');
  return Object.freeze({ mode: 'combined', review_started: false, writer_model });
}

/** Planning has only a proposed signer model. Attestation checks the observed model and session. */
export function cosignFamilyBlock(initiator: CosignActorV1, signerModel: string | null, review: CosignReviewV1): string | null {
  const family = signerModel === null ? null : modelFamily(signerModel);
  if (family === null) return 'unknown signer model family';
  const initiatorFamily = modelFamily(initiator.actual_model);
  if (initiatorFamily === null) return 'unknown initiator model family';
  if (family === initiatorFamily) return 'signer shares the initiator model family';
  if (review.mode === 'combined') {
    const writerFamily = modelFamily(review.writer_model);
    if (writerFamily === null) return 'unknown writer model family';
    if (family === writerFamily) return 'signer shares the writer model family';
  }
  return null;
}

function independent(initiator: CosignActorV1, signer: CosignActorV1, review: CosignReviewV1): void {
  if (signer.session_id === initiator.session_id) refuse('signer and initiator share a session');
  const block = cosignFamilyBlock(initiator, signer.actual_model, review);
  if (block !== null) refuse(block);
}

export function assertCosignEligible(initiator: CosignActorV1, signer: CosignActorV1, review: CosignReviewV1): void {
  independent(actor(initiator, 'initiator'), actor(signer, 'signer'), reviewAtLaunch(review));
}

const REQUEST_FIELDS = ['request_id', 'subject', 'initiator', 'review'] as const;

function bindRequest(input: Record<string, unknown>): CosignRequestV1 {
  return Object.freeze({
    protocol: 1, kind: 'repo-harness-cosign-request',
    request_id: d.match(input.request_id, ID, 'request_id'),
    ...bindSubject(input.subject),
    initiator: actor(input.initiator, 'initiator'), review: reviewAtLaunch(input.review),
  });
}

export function createCosignRequest(input: Pick<CosignRequestV1, (typeof REQUEST_FIELDS)[number]>): CosignRequestV1 {
  return bindRequest(d.obj(input, REQUEST_FIELDS, 'request input'));
}

export function validateCosignRequest(value: unknown): CosignRequestV1 {
  const v = d.obj(value, ['protocol', 'kind', 'subject_sha256', ...REQUEST_FIELDS], 'request');
  if (v.protocol !== 1 || v.kind !== 'repo-harness-cosign-request') refuse('invalid request protocol or kind');
  const request = bindRequest(v);
  if (v.subject_sha256 !== request.subject_sha256) refuse('request subject digest mismatch');
  return request;
}

export function attestCosign(
  request: CosignRequestV1, liveSubject: CosignSubjectV1, observed: CosignObservationV1,
): CosignReceiptV1 {
  const bound = validateCosignRequest(request);
  const live = validateCosignSubject(liveSubject);
  for (const field of SUBJECT_FIELDS) {
    if (!isDeepStrictEqual(live[field], bound.subject[field])) refuse('live subject changed at ' + field);
  }
  const observation = d.obj(observed, ['matching_prompts', 'signer', 'answer'], 'session observation');
  if (observation.matching_prompts !== 1) refuse('expected exactly one matching launch prompt');
  const signer = actor(observation.signer, 'signer');
  independent(bound.initiator, signer, bound.review);
  const answer = validateCosignAnswer(observation.answer);
  if (answer.request_id !== bound.request_id) refuse('answer request_id mismatch');
  if (answer.subject_sha256 !== bound.subject_sha256) refuse('answer subject digest mismatch');
  return Object.freeze({ protocol: 1, kind: 'repo-harness-cosign-receipt', request: bound, signer, answer });
}

/** A stored result cannot witness its own launch, identity or verdict. Replay the independent observation. */
export function verifyCosignReceipt(
  value: unknown, request: CosignRequestV1, liveSubject: CosignSubjectV1, observed: CosignObservationV1,
): CosignReceiptV1 {
  const v = d.obj(value, ['protocol', 'kind', 'request', 'signer', 'answer'], 'receipt');
  if (v.protocol !== 1 || v.kind !== 'repo-harness-cosign-receipt') refuse('invalid receipt protocol or kind');
  const expected = attestCosign(request, liveSubject, observed);
  if (!isDeepStrictEqual(v.request, expected.request)) refuse('stored request differs from the bound launch');
  if (!isDeepStrictEqual(v.signer, expected.signer)) refuse('stored signer differs from the observed signer');
  if (!isDeepStrictEqual(v.answer, expected.answer)) refuse('stored answer differs from the observed answer');
  return expected;
}
