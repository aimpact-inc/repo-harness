import { Command } from 'commander';
import { declareCommandEnvironment, type CommandEnvironment } from '../installer/command-environment';
import { runInternalHelper } from '../../effects/runtime/helper-runner';
import type { WorktreeCleanOptions, WorktreePathOptions } from './worktrees-actions';

const actions = () => import('./worktrees-actions');

/** Each lifecycle subcommand runs one internal helper with these leading arguments. */
const LIFECYCLE_COMMANDS: readonly {
  readonly name: string;
  readonly helper: string;
  readonly leading: readonly string[];
  readonly environment: CommandEnvironment;
  readonly description: string;
}[] = [
  { name: 'start', helper: 'contract-worktree', leading: ['start'], environment: 'both', description: 'Start an isolated worktree for an open issue' },
  { name: 'cleanup', helper: 'contract-worktree', leading: ['cleanup'], environment: 'both', description: 'Remove a merged contract worktree, its branch and its metadata' },
  { name: 'notify-merged', helper: 'contract-worktree', leading: ['notify-merged'], environment: 'local', description: 'Tell the owner terminal that its worktree branch merged' },
  { name: 'sweep', helper: 'contract-worktree', leading: ['sweep'], environment: 'both', description: 'Remove the merged, clean and unowned managed worktrees' },
  { name: 'status', helper: 'contract-worktree', leading: ['status'], environment: 'both', description: 'Print whether this checkout is a linked worktree, with its branch and root' },
  { name: 'runtime', helper: 'contract-worktree-runtime', leading: [], environment: 'local', description: 'Bind task worktrees to Herdr and close recorded runtime before checkout cleanup' },
  { name: 'ship', helper: 'ship-worktrees', leading: [], environment: 'both', description: 'Commit, push, and open draft PRs for finished contract worktrees' },
];

export function buildWorktreesCommand(): Command {
  const worktrees = new Command('worktrees').description('Start, inspect, ship and clean up worktrees');
  for (const entry of LIFECYCLE_COMMANDS) {
    declareCommandEnvironment(worktrees.command(entry.name), entry.environment)
      .description(entry.description)
      .helpOption(false)
      .allowUnknownOption(true)
      .argument('[args...]', 'Arguments passed to the helper unchanged')
      .action((args: string[]) => {
        const result = runInternalHelper({ helper: entry.helper, args: [...entry.leading, ...args] });
        if (result.stderr && result.reason !== 'ok') console.error(result.stderr);
        process.exit(result.exitCode);
      });
  }
  declareCommandEnvironment(worktrees.command('list'), 'both')
    .description('Collect every worktree with its judgment, reasons and the selection digest')
    .option('--json', 'Output JSON')
    .action(async (options: { readonly json?: boolean }) => (await actions()).list(options));
  declareCommandEnvironment(worktrees.command('clean'), 'both')
    .description('Remove green worktrees by stable id; a non-green or changed selection removes nothing')
    .requiredOption('--ids <ids>', 'Comma-separated worktree ids from `worktrees list`')
    .requiredOption('--expected-digest <digest>', 'Selection digest from `worktrees list`')
    .option('--request-id <uuid>', 'Lower-case UUID; reuse it to replay the recorded result')
    .option('--json', 'Output JSON')
    .action(async (options: WorktreeCleanOptions) => (await actions()).clean(options));
  declareCommandEnvironment(worktrees.command('path'), 'both')
    .description('Print the absolute path of one registered worktree as JSON, for the desktop shell')
    // `[id]`: a flag without a value reaches the action, which refuses it with the JSON error instead of Commander's text.
    .option('--repository [id]', 'Repository id from `worktrees list --json`')
    .option('--worktree [id]', 'Worktree id from `worktrees list --json`')
    .action(async (options: WorktreePathOptions) => (await actions()).path(options));
  return worktrees;
}
