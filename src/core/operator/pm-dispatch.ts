/** Canonical issue instruction and scope-change report formatting for the project PM. */
import { SCOPE_CHANGE_HEADER } from '../board/seats-dispatch/dispatch-input';

/** A statement of an instruction, with the page that it comes from. */
export interface PmStatement {
  readonly text: string;
  readonly source: string;
}

/** One intent per assignment: it describes the outcome and evidence, not routing or risk. */
export const WORK_INTENT_GUIDANCE = {
  feature: 'Deliver the intended user outcome and verify the named scenarios at the actual user or system boundary.',
  fix: 'Reproduce the observed failure before fixing when feasible, verify the corrected behavior, and preserve unrelated contracts.',
  performance: 'Preserve the public contract unless the owner explicitly changes it. Compare before and after under the same relevant conditions and verify the behavior still holds.',
  simplification: 'Preserve the public contract unless the owner explicitly changes it. Remove redundant logic, docs and obsolete tests; verify the remaining consumers and behavior.',
  refactor: 'State the approved target rather than patching the old design. Replace the old path, update canonical docs, and remove replaced code, APIs and tests; no compatibility layer by default. Name a real current consumer and why a clean replacement cannot meet it if an exception is necessary. Verify the new path and retirement of the old one.',
} as const;
export type WorkIntent = keyof typeof WORK_INTENT_GUIDANCE;
export const WORK_INTENTS = Object.keys(WORK_INTENT_GUIDANCE) as WorkIntent[];

export interface PmInstruction {
  readonly work_intent: WorkIntent;
  readonly goal: PmStatement;
  readonly limits: readonly PmStatement[];
  readonly done_when: readonly PmStatement[];
  readonly modules: readonly string[];
}

const statement = ({ text, source }: PmStatement) => `${text} ([source](${source}))`;
const list = (title: string, rows: readonly string[]) => (rows.length === 0 ? [] : ['', `${title}:`, ...rows.map(row => `- ${row}`)]);

/** The comment on the issue. The dispatch gives the worker the comments of its issue, so it reads this one first. */
export const renderInstruction = ({ work_intent, goal, limits, done_when: done, modules }: PmInstruction): string =>
  ['**Instruction from the PM**', '', `Work intent: ${work_intent}`, `Evidence focus: ${WORK_INTENT_GUIDANCE[work_intent]}`, '', `Goal: ${statement(goal)}`, ...list('Limits', limits.map(statement)), ...list('Done when', done.map(statement)), ...list('Modules', modules)].join('\n');

const quote = (text: string) => text.split('\n').map(line => `> ${line}`.trimEnd());

/** The report of a change of an issue, in the form that rh reads for a scope change. It keeps the old words. */
export function renderIssueChange(input: { readonly edits: readonly { readonly old_text: string; readonly new_text: string }[]; readonly why: string; readonly affects: readonly number[] }): string {
  return [
    SCOPE_CHANGE_HEADER, 'Re: coordinator decision', 'Changed: the body of this issue; the old and the new words are below',
    `Why: ${input.why}`, `Affects: ${input.affects.map(number => `#${number}`).join(', ')}`,
    ...input.edits.flatMap(edit => ['', 'Old:', ...quote(edit.old_text), '', 'New:', ...quote(edit.new_text)]),
  ].join('\n');
}
