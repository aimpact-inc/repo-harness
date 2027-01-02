import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { backfillRepoHarnessRegistry, pruneRepoHarnessRegistry, setRepoHarnessAccessMode } from '../../effects/repo-registry';

function outputRegistryError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ ok: false, error: 'invalid_argument', message })}\n`);
  process.exitCode = 2;
}

export function buildFleetCommand(): Command {
  const fleet = declareCommandEnvironment(new Command('fleet'), 'both').description('Manage registered repositories');
  fleet.command('register')
    .description('Register explicit adopted primary checkouts with source manual; never scans directories')
    .argument('<paths...>', 'Repository roots to register; each is checked and reported on its own')
    .option('--write', 'Also allow rh to write in them: a project PM and a dispatch from another machine need it. Without it a new row is read only, and a known row keeps its access')
    .action((paths: string[], options: { write?: boolean }) => {
      try {
        const result = backfillRepoHarnessRegistry(paths);
        if (options.write) for (const { path } of [...result.registered, ...result.already_registered]) setRepoHarnessAccessMode(path, 'read_write');
        const ok = result.rejected.length === 0;
        process.stdout.write(`${JSON.stringify({ ok, ...result }, null, 2)}\n`);
        if (!ok) process.exitCode = 1;
      } catch (error) { outputRegistryError(error); }
    });
  fleet.command('prune')
    .description('Preview missing and linked-worktree repository registrations; --apply removes registry rows only, without backup')
    .option('--apply', 'Remove confirmed absent paths and linked-worktree rows under the registry mutation lock')
    .option('--expected-revision <digest>', 'Exact registry_revision from the preview; required with --apply')
    .option('--repo-id <id...>', 'Limit inspection/removal to these registered repository IDs')
    .action(options => {
      try {
        const result = pruneRepoHarnessRegistry({ apply: options.apply,
          expectedRevision: options.expectedRevision, repoIds: options.repoId });
        process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } catch (error) { outputRegistryError(error); }
    });
  fleet.command('remove')
    .description('Preview the registry rows of the named repository IDs, also when their paths are present; --apply removes those rows only, without backup')
    .argument('<repo-ids...>', 'Registered repository IDs to remove; an unknown ID refuses the whole command')
    .option('--apply', 'Remove the named rows under the registry mutation lock; never touches the directories')
    .option('--expected-revision <digest>', 'Exact registry_revision from the preview; required with --apply')
    .action((repoIds: string[], options) => {
      try {
        const result = pruneRepoHarnessRegistry({ apply: options.apply,
          expectedRevision: options.expectedRevision, repoIds, named: true });
        process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } catch (error) { outputRegistryError(error); }
    });

  return fleet;
}
