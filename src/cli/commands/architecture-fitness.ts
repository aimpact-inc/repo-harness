import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';

interface SnapshotDiffCliOptions {
  base?: string;
  head?: string;
  worktree?: boolean;
  json?: boolean;
}

interface FitnessCliOptions {
  policy?: string;
  preset?: string;
  measure?: string;
  base?: string;
  ref?: string;
  worktree?: boolean;
  json?: boolean;
}

export function buildArchitectureSnapshotDiffCommand(): Command {
  return declareCommandEnvironment(new Command('snapshot-diff'), 'both')
    .description('Compute a semantic architecture model diff with baseline consumer impact analysis')
    .option('--base <ref>', 'Base Git commit or ref to compare against')
    .option('--head <ref>', 'Target Git commit or ref (defaults to HEAD)')
    .option('--worktree', 'Compare against the uncommitted worktree model instead of a commit ref')
    .option('--json', 'Output the snapshot diff report as JSON')
    .action(async (options: SnapshotDiffCliOptions) => {
      const { runSnapshotDiffEffect } = await import('../../effects/architecture/fitness-diff');
      const result = runSnapshotDiffEffect(process.cwd(), options);
      if (result.ok) process.stdout.write(result.document);
      else process.stderr.write(`${result.error}\n`);
      process.exitCode = result.exitCode;
    });
}

export function buildArchitectureFitnessCommand(): Command {
  return declareCommandEnvironment(new Command('fitness'), 'both')
    .description('Evaluate declarative architecture fitness rules against the architecture model')
    .option('--policy <file>', 'Path to a YAML or JSON fitness policy file (defaults to .ai/harness/fitness.yaml)')
    .option('--preset <name>', 'Built-in fitness policy preset (standard)')
    .option('--measure <file>', 'Path to an architecture-measure/v1 JSON report for measure-budget rules')
    .option('--base <ref>', 'Base Git commit or ref for diff-impact-guard rules')
    .option('--ref <rev>', 'Target Git commit or ref to evaluate (defaults to HEAD)')
    .option('--worktree', 'Evaluate the uncommitted worktree model instead of a commit ref')
    .option('--json', 'Output the fitness report as JSON')
    .action(async (options: FitnessCliOptions) => {
      const { runFitnessCheckEffect } = await import('../../effects/architecture/fitness-diff');
      const result = runFitnessCheckEffect(process.cwd(), options);
      if (result.ok) process.stdout.write(result.document);
      else process.stderr.write(`${result.error}\n`);
      process.exitCode = result.exitCode;
    });
}
