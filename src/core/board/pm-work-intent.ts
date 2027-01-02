/** Observed issue-thread contracts; source text is evidence, never permission to act. */
import { commentId, field, isObservedLocalWriteComment, PM_INSTRUCTION_HEADER, type BoardCommentV1 } from './protocol-comments';
export { PM_INSTRUCTION_HEADER } from './protocol-comments';
export const SCOPE_CHANGE_HEADER = 'repo-harness scope change';
export const SCOPE_CHANGE_CONFIRMED_HEADER = `${SCOPE_CHANGE_HEADER} confirmed`;
export const PM_MODULE_NAME = /^[A-Za-z0-9][\w.:-]{0,127}$/u;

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
  if (!isObservedLocalWriteComment(comment) || comment.body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim() !== SCOPE_CHANGE_HEADER) return null;
  const header = scopeHeader(comment.body).join('\n');
  const rawRe = field(header, 'Re');
  const changed = field(header, 'Changed');
  const why = field(header, 'Why');
  const rawAffects = field(header, 'Affects');
  if (!rawRe || !changed || !why || !rawAffects) return null;
  if (rawRe !== 'coordinator decision' && commentId(rawRe) === null) return null;
  if (!ISSUE_REF_LIST.test(rawAffects)) return null;
  const affects = rawAffects.split(/,\s*/u).map(entry => Number(entry.slice(1)));
  return affects.some(n => !Number.isSafeInteger(n) || n <= 0) || new Set(affects).size !== affects.length
    ? null
    : { affects: Object.freeze(affects) };
}

const firstLine = (body: string): string => body.replace(/\r\n/gu, '\n').split('\n', 1)[0]!.trim();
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
function scopeHeader(body: string): readonly string[] {
  const lines = body.replace(/\r\n/gu, '\n').split('\n').slice(1);
  const boundary = lines.findIndex(line => line.trim() === '');
  return boundary < 0 ? lines : lines.slice(0, boundary);
}
function changeIntent(body: string): WorkIntent | null { return intentLine(scopeHeader(body)); }
function validModules(names: readonly string[]): readonly string[] | null {
  return names.every(name => PM_MODULE_NAME.test(name)) ? [...new Set(names)] : null;
}
function briefModules(body: string): readonly string[] | null {
  // The producer renders a dedicated exact section. Ignore appended feature facts.
  const lines = body.replace(/\r\n/gu, '\n').split('\n');
  const boundary = lines.findIndex(line => line.startsWith('Feature tree (observed source;') || line.startsWith('Feature linkage:'));
  const brief = boundary < 0 ? lines : lines.slice(0, boundary);
  const headings = brief.map((line, index) => line === 'Modules:' ? index : -1).filter(index => index >= 0);
  if (headings.length === 0) return [];
  if (headings.length !== 1) return null;
  const names: string[] = [];
  for (const line of brief.slice(headings[0]! + 1)) {
    if (line.trim() === '') break;
    if (!line.startsWith('- ')) return null;
    names.push(line.slice(2));
  }
  return validModules(names);
}
function changeModules(body: string): readonly string[] | null | undefined {
  const headers = scopeHeader(body).filter(line => line.startsWith('Modules: '));
  if (headers.length === 0) return undefined;
  if (headers.length !== 1) return null;
  const value = headers[0]!.slice('Modules: '.length);
  return value === '[]' ? [] : validModules(value.split(', '));
}
export interface PmWorkContract {
  readonly instruction: BoardCommentV1 | null;
  readonly scope_changes: readonly BoardCommentV1[];
  readonly work_intent: WorkIntent | null;
  readonly modules: readonly string[] | null;
  /** Explicit observed confirmations, not inferred assignment/worker acknowledgments. */
  readonly scope_confirmations: readonly { readonly scope_url: string; readonly comment: BoardCommentV1 }[];
}

/** Select observed facts by actual chronological source order. A start/launch marker or an App
 * identity is not PM authority; explicit recognized records from write-access accounts are only evidence.
 * Callers report truncated/unavailable reads separately; a missing brief is never a gate. */
export function readPmWorkContract(comments: readonly BoardCommentV1[], issue: number): PmWorkContract {
  const ordered = comments.filter(isObservedLocalWriteComment).filter(each => commentId(each.url) !== null)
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
  let modules = instruction === null ? null : briefModules(instruction.body);
  for (const change of scope_changes) {
    work_intent = changeIntent(change.body) ?? work_intent;
    const nextModules = changeModules(change.body);
    if (nextModules !== undefined) modules = nextModules;
  }
  const scope_confirmations = later.flatMap((each, index) => {
    if (firstLine(each.body) !== SCOPE_CHANGE_CONFIRMED_HEADER || !each.url.includes(`/issues/${issue}#issuecomment-`)) return [];
    const target = field(scopeHeader(each.body).join('\n'), 'Re');
    return target !== null && scope_changes.some(change => change.url === target && later.indexOf(change) < index)
      ? [{ scope_url: target, comment: each }] : [];
  });
  return { instruction, scope_changes, work_intent, modules, scope_confirmations };
}
