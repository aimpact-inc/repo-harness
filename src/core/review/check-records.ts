import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';
import { stableJson } from './acceptance-receipt';
import {
  validateChangeAssessment,
  validateReviewSelectionPacketAgainstAssessment,
  type ChangeAssessment,
  type ReviewSelectionPacket,
} from './change-assessment';

export const CHANGE_ASSESSMENT_EVIDENCE_SCHEMA = 'repo-harness-change-assessment-evidence.v1' as const;
export const CHANGE_ASSESSMENT_EVIDENCE_PATH = '.ai/harness/checks/change-assessment.latest.json' as const;
/** Upper bound for a record read outside a surface policy; an assessment envelope is a few KiB. */
export const CHECK_RECORD_MAX_BYTES = 1024 * 1024;

/** The result of reading one record file at its fixed path. */
export type CheckRecordRead =
  | { readonly state: 'absent' }
  | { readonly state: 'read'; readonly content: string }
  | { readonly state: 'unreadable'; readonly message: string };

export type ChangeAssessmentEvidence =
  | {
    readonly status: 'pass';
    readonly evidence_sha256: string;
    readonly assessment: ChangeAssessment;
    readonly selection_packet: ReviewSelectionPacket;
  }
  | {
    readonly status: 'fail';
    readonly evidence_sha256: string;
    readonly message: string | null;
  };

export class CheckRecordError extends Error {
  readonly code = 'check_record_invalid' as const;
}

const PASS_KEYS = stableJson(['assessment', 'evidence_sha256', 'schema', 'selection_packet', 'status']);
const FAIL_MESSAGE_KEYS = stableJson(['evidence_sha256', 'message', 'schema', 'status']);

function invalid(message: string): never {
  throw new CheckRecordError(`Change Assessment evidence ${message}`);
}

/**
 * Decodes the envelope that `scripts/change-assessment.ts` writes. A failed
 * run writes either `message` or the blocked assessment and packet; the
 * failed variant keeps only the message, because no consumer reads the rest.
 */
export function decodeChangeAssessmentEvidence(content: string): ChangeAssessmentEvidence {
  let value: unknown;
  try { value = JSON.parse(content); } catch { invalid('is invalid JSON'); }
  if (!isRecord(value) || value.schema !== CHANGE_ASSESSMENT_EVIDENCE_SCHEMA) invalid('schema is unsupported');
  const { evidence_sha256: evidenceSha256, ...basis } = value;
  if (typeof evidenceSha256 !== 'string' || evidenceSha256 !== sha256Prefixed(stableJson(basis))) invalid('fingerprint is stale');
  const keys = stableJson(Object.keys(value).sort());
  if (value.status === 'pass') {
    if (keys !== PASS_KEYS) invalid('pass record fields are invalid');
    let assessment: ChangeAssessment;
    let packet: ReviewSelectionPacket;
    try {
      assessment = validateChangeAssessment(value.assessment);
      packet = validateReviewSelectionPacketAgainstAssessment(value.selection_packet, assessment);
    } catch (error) { invalid(`is invalid: ${(error as Error).message}`); }
    if (assessment.status !== 'ready' || packet.status !== 'ready') invalid('pass record carries a blocked assessment');
    return { status: 'pass', evidence_sha256: evidenceSha256, assessment, selection_packet: packet };
  }
  if (value.status === 'fail') {
    if (keys === FAIL_MESSAGE_KEYS) {
      if (typeof value.message !== 'string') invalid('fail message is invalid');
      return { status: 'fail', evidence_sha256: evidenceSha256, message: value.message };
    }
    if (keys !== PASS_KEYS) invalid('fail record fields are invalid');
    return { status: 'fail', evidence_sha256: evidenceSha256, message: null };
  }
  return invalid('status is invalid');
}
