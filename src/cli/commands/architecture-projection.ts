import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';

const actions = () => import('./architecture-projection-actions');

export function buildArchitectureProjectionCommand(): Command {
  const command = declareCommandEnvironment(new Command('projection'), 'both').description('Read architecture provider status and machine evidence');
  command.command('policy').requiredOption('--json', 'Output the global execution policy without invoking the provider').action(async () => (await actions()).policy());
  command.command('status').requiredOption('--json', 'Output readiness JSON').action(async () => (await actions()).status());
  // A signal, not a gate: canonical node citations remain readable.
  command.command('anchors').requiredOption('--json', 'Output the read-only archctx anchors report').action(async () => (await actions()).anchors());
  // Set after the subcommands so that they keep strict option parsing. A registered subcommand wins;
  // another archctx projection subcommand goes through the `rh arch` disposition check.
  command.argument('[subcommand]', 'archctx projection subcommand').argument('[args...]', 'arguments passed to archctx unchanged')
    .allowUnknownOption()
    .action(async (subcommand: string | undefined) => {
      if (subcommand === undefined) command.help({ error: true });
      (await import('./arch-actions')).runArch(process.argv.slice(process.argv.indexOf('arch') + 1));
    });
  return command;
}
