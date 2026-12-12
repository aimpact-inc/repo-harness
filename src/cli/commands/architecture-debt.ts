import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';

interface ArchitectureDebtCommandOptions { json?: boolean; base?: string; delta?: boolean }

export function buildArchitectureDebtCommand(): Command {
  // A signal, not a gate: measured debt keeps exit 0. Only an operational failure exits 1.
  return declareCommandEnvironment(new Command('debt'), 'both')
    .description('Report ArchContext architecture debt at HEAD, and the debt that is new since a base ref')
    .option('--json', 'Output the debt report JSON')
    .option('--delta', 'Output the incremental ContractDriftPacketV1 report from singleton archctxd')
    .option('--base <ref>', 'Compare with this Git ref')
    .addHelpText('after', '\nWith --base, a valid report exits 0 even when code facts are unavailable.\nJSON lists coverage gaps for HEAD and base. A failed comparison exits 1.')
    .action(async (options: ArchitectureDebtCommandOptions) => {
      const { runArchitectureDebtCommand } = await import('./architecture-debt-report');
      runArchitectureDebtCommand(options);
    });
}
