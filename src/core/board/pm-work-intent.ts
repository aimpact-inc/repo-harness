/** Observed issue-thread contracts; source text is evidence, never permission to act. */
import { commentId, field, WRITE_ACCESS, type BoardCommentV1 } from './source';

export const PM_INSTRUCTION_HEADER = '**Instruction from the PM**';
export const SCOPE_CHANGE_HEADER = 'repo-harness scope change';

/** One intent per assignment: it describes the outcome and evidence, not routing or risk. */
export const WORK_INTENT_GUIDANCE = {
  feature: 'Deliver the intended user outcome and verify the named scenarios at the actual user or system boundary.',
  fix: 'Reproduce the observed failure before fixing when feasible, verify the corrected behavior, and preserve unrelated contracts.',
  performance: 'Preserve the public contract unless the owner explicitly changes it. Compare before and after under the same relevant conditions and verify the behavior still holds.',
  simplification: 'Preserve the active public contract. Remove redundant logic, docs and obsolete tests; verify the remaining consumers and behavior. Removing a public API or flag is refactor, not simplification.',
  refactor: 'State the approved target rather than patching the old design. Replace the old path, update canonical docs, and remove replaced code, APIs and tests; no compatibility layer by default. Name a real current consumer and why a clean replacement cannot meet it if an exception is necessary. Verify the new path and negative retirement evidence: no remaining consumers, dual reads or obsolete paths; or an exact obsolete-request refusal at the owning boundary, not a second implementation.',
} as const;
export type WorkIntent = keyof typeof WORK_INTENT_GUIDANCE;
export const WORK_INTENTS = Object.freeze(Object.keys(WORK_INTENT_GUIDANCE) as WorkIntent[]);

const ISSUE_REF_LIST = /^#[1-9][0-9]*(?:,\s*#[1-9][0-9]*)*$/u;

export function parseScopeChangeComment(comment: BoardCommentV1): { readonly affects: readonly number[] } | null {
  if (comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim() !== SCOPE_CHANGE_HEADER) return null;
  const rawRe = field(comment.body, 'Re');
  const changed = field(comment.body, 'Changed');
  const why = field(comment.body, 'Why');
  const rawAffects = field(comment.body, 'Affects');
  if (!rawRe || !changed || !why || !rawAffects) return null;
  if (rawRe !== 'coordinator decision' && commentId(rawRe) === null) return null;
  if (!ISSUE_REF_LIST.test(rawAffects)) return null;
  const affects = rawAffects.split(/,\s*/u).map(entry => Number(entry.slice(1)));
  return affects.some(n => !Number.isSafeInteger(n) || n <= 0) || new Set(affects).size !== affects.length
    ? null
    : { affects: Object.freeze(affects) };
}

const firstLine = (body: string): string => body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
const recognized = (comment: BoardCommentV1): boolean => WRITE_ACCESS.has(comment.author_association);
const knownIntent = (value: string | null): WorkIntent | null => WORK_INTENTS.find(each => each === value) ?? null;
const intentLine = (lines: readonly string[]): WorkIntent | null => {
  const fields = lines.filter(line => line.startsWith('Work intent: '));
  return fields.length === 1 ? knownIntent(fields[0]!.slice('Work intent: '.length).trim()) : null;
};
function briefIntent(body: string): WorkIntent | null {
  const lines = body.replace(/\r\n/gu, '\n').split('\n').slice(1);
  // Only the explicit first field belongs to the brief. Quoted goal/limits cannot classify it.
  const first = lines.find(line => line.trim() !== '');
  return first === undefined ? null : intentLine([first]);
}
function changeIntent(body: string): WorkIntent | null {
  const lines = body.replace(/\r\n/gu, '\n').split('\n').slice(1);
  const boundary = lines.findIndex(line => line.trim() === '');
  return intentLine(boundary < 0 ? lines : lines.slice(0, boundary));
}
export interface PmWorkContract {
  readonly instruction: BoardCommentV1 | null;
  readonly scope_changes: readonly BoardCommentV1[];
  readonly work_intent: WorkIntent | null;
}

/** Select observed facts by actual chronological source order. A start/launch marker or an App
 * identity is not PM authority; explicit recognized records from write-access accounts are only evidence.
 * Callers report truncated/unavailable reads separately; a missing brief is never a gate. */
export function readPmWorkContract(comments: readonly BoardCommentV1[], issue: number): PmWorkContract {
  const ordered = comments.filter(recognized).filter(each => commentId(each.url) !== null)
    .sort((left, right) => left.created_at.localeCompare(right.created_at) ||
      (BigInt(commentId(left.url)!) < BigInt(commentId(right.url)!) ? -1 : BigInt(commentId(left.url)!) > BigInt(commentId(right.url)!) ? 1 : 0));
  // A caller may include exposed parent/sibling scope comments. Only the named issue's own brief can be current.
  const instructionIndex = ordered.map(each => firstLine(each.body) === PM_INSTRUCTION_HEADER
    && each.url.includes(`/issues/${issue}#issuecomment-`)).lastIndexOf(true);
  const instruction = instructionIndex < 0 ? null : ordered[instructionIndex]!;
  const later = ordered.slice(instructionIndex + 1);
  const scope_changes = later.filter((each, index) =>
    parseScopeChangeComment(each)?.affects.includes(issue) === true && !later.slice(index + 1).some(after =>
      after.body.trim() === `The change in ${each.url} did not go into the issue.`));
  let work_intent = instruction === null ? null : briefIntent(instruction.body);
  for (const change of scope_changes) work_intent = changeIntent(change.body) ?? work_intent;
  return { instruction, scope_changes, work_intent };
}
