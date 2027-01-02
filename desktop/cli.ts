// Desktop supplies the operator plugin on a fresh host. It never installs a global profile.
import { Command } from 'commander';
import { buildOperatorCommand } from '../src/cli/commands/operator';
import { buildWorktreesCommand } from '../src/cli/commands/worktrees';
import { takeSeatMailboxKey } from '../src/effects/seat-mailbox-key';

takeSeatMailboxKey(process.env);
const program = new Command('rh');
program.addCommand(buildOperatorCommand());
program.addCommand(buildWorktreesCommand());
program.hook('preAction', (_, action) => {
  const name = `${action.parent?.name()} ${action.name()}`;
  // The bundled host opens even with an obsolete install state. The read-only
  // path command resolves an exact worktree from the authorized registry and
  // Git topology. Neither needs a global installer selection to function.
  // The supported command boundary and operation-level checks still apply.
  if (name !== 'operator serve' && name !== 'worktrees path') throw new Error('Unsupported Desktop command');
});
try {
  await program.parseAsync();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
