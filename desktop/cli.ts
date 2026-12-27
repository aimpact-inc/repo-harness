// Desktop supplies the operator plugin on a fresh host. It never installs a global profile.
import { Command } from 'commander';
import { buildOperatorCommand } from '../src/cli/commands/operator';
import { buildWorktreesCommand } from '../src/cli/commands/worktrees';
import { assertPluginCommandSelected, readRecordedSelection, recordedProfile } from '../src/cli/installer/architecture-selection';
import { assertCommandRunsInEnvironment } from '../src/cli/installer/command-environment';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';

takeSeatMailboxKey(process.env);
const selection = readRecordedSelection();
const program = new Command('rh');
program.addCommand(buildOperatorCommand());
program.addCommand(buildWorktreesCommand());
program.hook('preAction', (_, action) => {
  const name = `${action.parent?.name()} ${action.name()}`;
  if (name !== 'operator serve' && name !== 'worktrees path') throw new Error('Unsupported Desktop command');
  assertCommandRunsInEnvironment(recordedProfile(selection), action);
  if (selection.status !== 'none') assertPluginCommandSelected(selection, 'operator', name);
});
try {
  await program.parseAsync();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
