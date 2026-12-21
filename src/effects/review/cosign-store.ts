import { lstatSync } from 'node:fs';
import { dirname, join, parse, relative, sep } from 'node:path';
import * as boardReview from '../../core/board/acceptance-gate/review';
import { GITHUB_REPOSITORY } from '../../core/board/github-repository';
import { decodeReaders } from '../../core/evidence/decode-readers';
import { isRecord } from '../../core/evidence/is-record';
import { SHA256_PREFIXED_PATTERN } from '../../core/evidence/sha256-pattern';
import {
  attestCosign, cosignSubjectDigest, validateCosignRequest, validateCosignSubject, verifyCosignReceipt,
  type CosignObservationV1, type CosignReceiptV1, type CosignRequestV1, type CosignSubjectV1,
} from '../../core/review/cosign';
import { isStoredCosignLaunch } from '../../core/review/cosign-packet';
import { REVIEW_RUNTIME_IDS, type ReviewRuntimeId } from '../../core/review/review-runtimes';
import { createFileExclusiveDurably, syncDirectoryDurably } from '../atomic-append';
import { assertNoSymlinkInPath } from '../checkout-filesystem';
import { acquireExclusiveDirectoryLock } from '../locking/exclusive-directory-lock';
import { repoHarnessHome } from '../repo-harness-home';
import { readPrivateFile } from '../terminal/notify-read';

const SEATS = ['gatekeeper', 'gatekeeper-light', 'reviewer'] as const;
const MAX_PROMPT_BYTES = 32 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const PROMPT_TEXT = /^(?:[^\p{Cc}\p{Cs}]|[\n\t])+$/u;

/** The issue whose board holds the pull request. A terminal label holds only its number, so the store pins the repository too. */
export interface CosignParentV1 {
  readonly parent: number;
  /** `owner/name`, also for a parent in the repository of the pull request. */
  readonly parent_repository: string;
}

export function sameCosignParent(a: CosignParentV1, b: CosignParentV1): boolean {
  return a.parent === b.parent && a.parent_repository.toLowerCase() === b.parent_repository.toLowerCase();
}

export interface CosignLaunchV1 extends CosignParentV1 {
  readonly request: CosignRequestV1;
  readonly seat: (typeof SEATS)[number];
  readonly host: ReviewRuntimeId;
  readonly launch: string;
  /** Required only for combined launches. Covers the original Board packet before the cosign task. */
  readonly review_packet_sha256?: string;
}

/** Collect fresh native evidence for this exact validated launch. */
export type ObserveCosign = (launch: CosignLaunchV1) => CosignObservationV1;
/** The stored session id is an untrusted selector. The host log must supply the complete observation. */
export type ReplayCosign = (launch: CosignLaunchV1, claimedSessionId: string) => CosignObservationV1;
export type CosignResultState =
  | { readonly status: 'missing' }
  | { readonly status: 'in_progress' }
  | { readonly status: 'completed'; readonly receipt: CosignReceiptV1 };

type Refusal = 'invalid_launch' | 'unsafe_path' | 'invalid_record' | 'launch_missing' | 'stale_launch'
  | 'duplicate_launch' | 'duplicate_result' | 'host_mismatch';

export class CosignStoreError extends Error {
  constructor(readonly code: Refusal) {
    super('cosign store refused: ' + code);
    this.name = 'CosignStoreError';
  }
}

function refuse(code: Refusal): never { throw new CosignStoreError(code); }
const d = decodeReaders(() => refuse('invalid_launch'));

function validateLaunch(value: unknown): CosignLaunchV1 {
  if (!isRecord(value)) refuse('invalid_launch');
  const request = validateCosignRequest(value.request);
  const pin = request.review.mode === 'combined'
    ? { review_packet_sha256: d.match(value.review_packet_sha256, SHA256_PREFIXED_PATTERN, 'review_packet_sha256') }
    : {};
  const v = d.obj(value, ['request', 'seat', 'host', 'parent', 'parent_repository', 'launch', ...Object.keys(pin)], 'launch');
  const parent = d.count(v.parent, 'parent');
  const launch = v.launch;
  if (!parent || typeof launch !== 'string' || Buffer.byteLength(launch) > MAX_PROMPT_BYTES
    || !PROMPT_TEXT.test(launch) || !isStoredCosignLaunch(request, launch, boardReview, pin.review_packet_sha256)) {
    refuse('invalid_launch');
  }
  return Object.freeze({
    request, seat: d.oneOf(v.seat, SEATS, 'seat'),
    host: d.oneOf(v.host, REVIEW_RUNTIME_IDS, 'host'), parent,
    parent_repository: d.match(v.parent_repository, GITHUB_REPOSITORY, 'parent_repository'), launch, ...pin,
  });
}

function files(env: NodeJS.ProcessEnv, binding: Pick<CosignRequestV1, 'subject' | 'subject_sha256'>) {
  const { subject, subject_sha256 } = binding;
  const directory = join(repoHarnessHome(env), 'board', 'cosign');
  const base = join(directory, subject.repository_id + '-' + subject.pr + '-' + subject_sha256.slice('sha256:'.length));
  const root = parse(directory).root;
  // The shared path check treats a backslash as a separator even on POSIX.
  if ((sep === '/' && directory.includes('\\')) || assertNoSymlinkInPath(root, relative(root, directory))) refuse('unsafe_path');
  return { root, subject, subject_sha256, launch: base + '.launch.json', result: base + '.result.json', lock: base + '.lock' };
}

type Files = ReturnType<typeof files>;

function liveFiles(env: NodeJS.ProcessEnv, live: CosignSubjectV1): Files {
  const subject = validateCosignSubject(live);
  return files(env, { subject, subject_sha256: cosignSubjectDigest(subject) });
}

function present(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isFile() || entry.nlink !== 1) refuse('unsafe_path');
  if (entry.size > MAX_RECORD_BYTES) refuse('invalid_record');
  return true;
}

function readRecord(path: string): unknown {
  const text = readPrivateFile(path, MAX_RECORD_BYTES);
  if (text === null) refuse('invalid_record');
  let record: unknown;
  try { record = JSON.parse(text); } catch { refuse('invalid_record'); }
  // Reject partial writes and duplicate keys, including a second verdict in an otherwise valid receipt.
  if (JSON.stringify(record) + '\n' !== text) refuse('invalid_record');
  return record;
}

function storedLaunch(paths: Files): CosignLaunchV1 | null {
  if (!present(paths.launch)) {
    if (present(paths.result)) refuse('invalid_record');
    return null;
  }
  const launch = validateLaunch(readRecord(paths.launch));
  if (launch.request.subject_sha256 !== paths.subject_sha256) refuse('stale_launch');
  return launch;
}

/**
 * Never remove a partial write. Even an unreadable reservation must block another start.
 * `authorize` checks the caller last, after any slow observation, so a caller that left or lost its grant creates nothing.
 */
function createOnce<T extends CosignLaunchV1 | CosignReceiptV1>(
  paths: Files, kind: 'launch' | 'result', build: () => T, authorize: () => void,
): T {
  const lock = acquireExclusiveDirectoryLock(paths.root, relative(paths.root, paths.lock));
  try {
    lock.assertOwned();
    const path = paths[kind];
    const duplicate = kind === 'launch' ? 'duplicate_launch' : 'duplicate_result';
    if (present(path)) refuse(duplicate);
    const value = build();
    authorize();
    lock.assertOwned();
    createFileExclusiveDurably(path, Buffer.from(JSON.stringify(value) + '\n'), 0o600,
      error => (error as NodeJS.ErrnoException).code === 'EEXIST' ? new CosignStoreError(duplicate) : error);
    syncDirectoryDurably(dirname(path));
    return value;
  } finally { lock.release(); }
}

/** Only a successful reservation permits one submission of the trusted generated prompt. */
export function createCosignLaunch(env: NodeJS.ProcessEnv, launch: CosignLaunchV1, authorize: () => void): CosignLaunchV1 {
  const bound = validateLaunch(launch);
  const paths = files(env, bound.request);
  return createOnce(paths, 'launch', () => {
    if (present(paths.result)) refuse('invalid_record');
    return bound;
  }, authorize);
}

export function readCosignLaunch(env: NodeJS.ProcessEnv, live: CosignSubjectV1): CosignLaunchV1 | null {
  return storedLaunch(liveFiles(env, live));
}

function observation(launch: CosignLaunchV1, observe: ObserveCosign): CosignObservationV1 {
  const observed = observe(launch);
  if (observed.signer.harness !== launch.host) refuse('host_mismatch');
  return observed;
}

export function recordCosignResult(
  env: NodeJS.ProcessEnv, live: CosignSubjectV1, observe: ObserveCosign, authorize: () => void,
): CosignReceiptV1 {
  const paths = liveFiles(env, live);
  return createOnce(paths, 'result', () => {
    const launch = storedLaunch(paths) ?? refuse('launch_missing');
    return attestCosign(launch.request, paths.subject, observation(launch, observe));
  }, authorize);
}

export function readCosignResult(env: NodeJS.ProcessEnv, live: CosignSubjectV1, replay: ReplayCosign): CosignResultState {
  const paths = liveFiles(env, live);
  const launch = storedLaunch(paths);
  if (!launch) return { status: 'missing' };
  if (!present(paths.result)) return { status: 'in_progress' };
  const stored = readRecord(paths.result);
  if (!isRecord(stored) || !isRecord(stored.signer) || typeof stored.signer.session_id !== 'string') refuse('invalid_record');
  const claimedSessionId = stored.signer.session_id;
  const observed = observation(launch, bound => replay(bound, claimedSessionId));
  const receipt = verifyCosignReceipt(stored, launch.request, paths.subject, observed);
  return { status: 'completed', receipt };
}
