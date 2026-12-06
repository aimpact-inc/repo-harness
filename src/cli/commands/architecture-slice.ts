import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';

interface ArchitectureSliceCliOptions {
  capability: string[];
  domain: string[];
  exclude: string[];
  references: string;
  hide: string[];
  format: string;
  title?: string;
  audience?: string;
  ref?: string;
  worktree?: boolean;
  out?: string;
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function buildArchitectureSliceCommand(): Command {
  return declareCommandEnvironment(new Command('slice'), 'both')
    .description('Export an audience- or module-scoped architecture slice as llms, llms-full, html, or json')
    .option('--capability <id>', 'Include a capability node and its descendants (repeatable)', collectOption, [])
    .option('--domain <name>', 'Include all capabilities in a domain and their descendants (repeatable)', collectOption, [])
    .option('--exclude <id>', 'Hard-exclude a node and its descendants (repeatable)', collectOption, [])
    .option('--references <policy>', 'Boundary reference policy: omit, name-only, or include', 'name-only')
    .option('--hide <field>', 'Omit a field or section: source, notes, decisions, flows, section3, verification (repeatable)', collectOption, [])
    .option('--format <format>', 'Output format: llms, llms-full, html, or json', 'llms')
    .option('--title <text>', 'Custom title for the slice header')
    .option('--audience <text>', 'Target audience label for the slice header')
    .option('--ref <rev>', 'Read the architecture model from a Git commit or ref (default: HEAD)')
    .option('--worktree', 'Read the architecture model from the current working tree')
    .option('--out <path>', 'Write output atomically to a file instead of stdout')
    .action(async (options: ArchitectureSliceCliOptions) => {
      const { exportArchitectureSlice } = await import('../../effects/architecture/slice-export');
      const result = exportArchitectureSlice(process.cwd(), {
        capabilities: options.capability,
        domains: options.domain,
        exclude: options.exclude,
        references: options.references,
        hide: options.hide,
        format: options.format,
        title: options.title,
        audience: options.audience,
        ref: options.ref,
        worktree: options.worktree,
        out: options.out,
      });
      if (result.ok) {
        process.stdout.write(result.output);
      } else {
        process.stderr.write(`${result.error}\n`);
      }
      process.exitCode = result.exitCode;
    });
}
