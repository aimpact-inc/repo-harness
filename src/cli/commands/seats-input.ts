import { InvalidArgumentError, Option, type Command } from 'commander';
import {
  OrchestratorInputError, OWNER_CHECK_VALUES, confirmOrchestratorInput, type OwnerCheck,
} from '../../effects/board/seats-dispatch/orchestrator-input';

function inputSequence(value: string): number {
  const sequence = Number(value);
  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(sequence)) throw new InvalidArgumentError('Use the sequence from the prompt context.');
  return sequence;
}

/** `seats input-checked`: the orchestrator confirms the newest prompt submission after it checked its own pane. */
export function registerSeatsInputCommand(seats: Command): void {
  seats
    .command('input-checked')
    .description('Confirm, from the working orchestrator pane, that its newest input sequence is checked')
    .argument('<sequence>', 'Input sequence from the prompt context', inputSequence)
    .addOption(new Option('--pending-input <state>', 'Unsent owner text in the pane').choices(OWNER_CHECK_VALUES))
    .addOption(new Option('--open-interaction <state>', 'Open question or dialog in the pane').choices(OWNER_CHECK_VALUES))
    .option('--json', 'Print the confirmation as JSON')
    .action((sequence: number, options: { pendingInput?: OwnerCheck; openInteraction?: OwnerCheck; json?: boolean }) => {
      try {
        const record = confirmOrchestratorInput({ sequence, pendingOwnerInput: options.pendingInput, openInteraction: options.openInteraction });
        process.stdout.write(options.json === true
          ? `${JSON.stringify({ ok: true, ...record }, null, 2)}\n`
          : `INPUT-CHECKED ${record.sequence}\n`);
      } catch (error) {
        if (!(error instanceof OrchestratorInputError)) throw error;
        process.stderr.write(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
        process.exitCode = 1;
      }
    });
}
