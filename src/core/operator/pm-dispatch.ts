/** Canonical issue instruction and scope-change report formatting for the project PM. */
import { PM_INSTRUCTION_HEADER, SCOPE_CHANGE_HEADER, WORK_INTENT_GUIDANCE, type WorkIntent } from '../board/pm-work-intent';

/** A statement of an instruction, with the page that it comes from. */
export interface PmStatement {
  readonly text: string;
  readonly source: string;
}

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
  [PM_INSTRUCTION_HEADER, '', `Work intent: ${work_intent}`, `Evidence focus: ${WORK_INTENT_GUIDANCE[work_intent]}`, '', `Goal: ${statement(goal)}`, ...list('Limits', limits.map(statement)), ...list('Done when', done.map(statement)), ...list('Modules', modules)].join('\n');

const quote = (text: string) => text.split('\n').map(line => `> ${line}`.trimEnd());

/** The report of a change of an issue, in the form that rh reads for a scope change. It keeps the old words. */
export function renderIssueChange(input: { readonly edits: readonly { readonly old_text: string; readonly new_text: string }[]; readonly why: string; readonly affects: readonly number[]; readonly work_intent?: WorkIntent; readonly modules?: readonly string[] }): string {
  return [
    SCOPE_CHANGE_HEADER, 'Re: coordinator decision', input.edits.length > 0 ? 'Changed: the body of this issue; the old and the new words are below' : 'Changed: work intent, modules or evidence focus',
    ...(input.work_intent === undefined ? [] : [`Work intent: ${input.work_intent}`, `Evidence focus: ${WORK_INTENT_GUIDANCE[input.work_intent]}`]),
    ...(input.modules === undefined ? [] : [`Modules: ${input.modules.length === 0 ? '[]' : input.modules.join(', ')}`]),
    `Why: ${input.why}`, `Affects: ${input.affects.map(number => `#${number}`).join(', ')}`,
    ...input.edits.flatMap(edit => ['', 'Old:', ...quote(edit.old_text), '', 'New:', ...quote(edit.new_text)]),
  ].join('\n');
}
