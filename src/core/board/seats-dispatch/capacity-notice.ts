import type { BoardSeatTerminalReadV1 } from '../board-contract';
import { seatTurnState } from './desk';

/** Exactly one live orchestrator terminal for the repository, or null when absent or ambiguous. */
export function resolveLiveOrchestratorSeat(terminals: readonly BoardSeatTerminalReadV1[]): BoardSeatTerminalReadV1 | null {
  const orchestrators = terminals.filter(terminal => terminal.state === 'live' && terminal.labels.seat === 'orchestrator');
  return orchestrators.length === 1 ? orchestrators[0]! : null;
}

/** True when the terminal is a live orchestrator whose turn has ended (`idle` or `done`). */
export function isOrchestratorSettled(terminal: BoardSeatTerminalReadV1): boolean {
  return terminal.state === 'live' && terminal.labels.seat === 'orchestrator' && seatTurnState(terminal.status) === 'over';
}

/** Zero-token wakeup pointer sent to a settled orchestrator when worker slots free up on an active parent with ready units or intaken standalone issues. */
export function formatCapacityReadyNotice(input: {
  readonly repository_id: number;
  readonly parent: number | null;
  readonly busy: number;
  readonly target: number;
  readonly ready_units?: number;
  readonly standalone_issues?: readonly number[];
}): string {
  const free = Math.max(0, input.target - input.busy);
  const readyUnits = input.ready_units ?? 0;
  const standalone = [...new Set(input.standalone_issues ?? [])].sort((left, right) => left - right);
  if (standalone.length === 0) {
    if (input.parent === null) {
      throw new Error('formatCapacityReadyNotice requires parent or standalone_issues');
    }
    return `[rh-notice] capacity-ready #${input.parent} repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${readyUnits}: run \`rh board dispatch --parent ${input.parent}\`.`;
  }
  const standaloneRefs = standalone.map(issue => `#${issue}`).join(', ');
  if (input.parent !== null && readyUnits > 0) {
    return `[rh-notice] capacity-ready #${input.parent} repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${readyUnits} standalone=${standaloneRefs}: run \`rh board dispatch --parent ${input.parent}\` (intake standalone ${standaloneRefs} into the workshop batch after a council member from a different model family agrees: \`rh seats council --issue <n> --members <member>\`, then \`rh board post decision\` + \`rh board triage-apply\`, without holding for the owner).`;
  }
  return `[rh-notice] capacity-ready standalone repository=${input.repository_id} workers=${input.busy}/${input.target} free=${free} ready=${standalone.length} standalone=${standaloneRefs}: intake into the workshop batch after a council member from a different model family agrees (\`rh seats council --issue <n> --members <member>\`, then \`rh board post decision\` + \`rh board triage-apply\`) and dispatch without holding for the owner.`;
}
