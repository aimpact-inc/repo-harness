import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import {
  CapacityError,
  formatCapacityPublishResult,
  formatCapacityReadResult,
} from '../../core/board/seats-dispatch/capacity';
import {
  publishCapacitySnapshot,
  readCapacitySnapshot,
  type CapacityCollectPorts,
  type CapacityGhInput,
} from '../../effects/board/seats-dispatch/capacity';
import { assertBoardWriteSeat, BoardWriteSeatError } from './board';

export interface CapacityCommandPorts extends CapacityGhInput, CapacityCollectPorts {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

function parseIssueOption(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/u.test(trimmed)) {
    throw new CapacityError('capacity_config_invalid', '--issue must be a positive integer.');
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CapacityError('capacity_config_invalid', '--issue must be a positive integer.');
  }
  return parsed;
}

function handleCapacityError(error: unknown, writeStderr: (text: string) => void): void {
  if (!(error instanceof CapacityError || error instanceof BoardWriteSeatError)) throw error;
  writeStderr(`${JSON.stringify({ ok: false, error: error.code, message: error.message })}\n`);
  process.exitCode = error.code === 'capacity_config_invalid' ? 2 : 1;
}

/**
 * Private-repository capacity snapshot CLI (`rh capacity show|publish`, #3976).
 * `capacity show` runs on local and cloud profiles; `capacity publish` is local-only.
 */
export function buildCapacityCommand(ports: CapacityCommandPorts = {}): Command {
  const writeStdout = ports.stdout ?? (text => { process.stdout.write(text); });
  const writeStderr = ports.stderr ?? (text => { process.stderr.write(text); });

  const capacity = new Command('capacity')
    .description('Read and publish hourly capacity snapshots to a private control repository');

  // Mixed group: the parent declares nothing, so a new subcommand fails the declaration check until it declares.
  declareCommandEnvironment(capacity.command('show'), 'both')
    .description('Read the latest repo-harness.capacity.v1 snapshot over GitHub REST (older than 2 hours is unknown)')
    .option('--repo <owner/repo>', 'Override capacity.repository from ~/.repo-harness/config.json')
    .option('--issue <number>', 'Override capacity.issue from ~/.repo-harness/config.json')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (opts: { repo?: string; issue?: string; json?: boolean }) => {
      try {
        const result = await readCapacitySnapshot({
          env: ports.env,
          gh_bin: ports.gh_bin,
          timeout_ms: ports.timeout_ms,
          gh_runner: ports.gh_runner,
          now: ports.now,
          repository: opts.repo,
          issue: parseIssueOption(opts.issue),
        });
        writeStdout(`${opts.json === true ? JSON.stringify(result, null, 2) : formatCapacityReadResult(result)}\n`);
      } catch (error) {
        handleCapacityError(error, writeStderr);
      }
    });

  declareCommandEnvironment(capacity.command('publish'), 'local')
    .description('Collect local capacity via the shared quota cache and PATCH the private snapshot issue when changed')
    .option('--dry-run', 'Verify private visibility and build the snapshot without calling PATCH')
    .option('--force', 'PATCH even when snapshot content is unchanged')
    .option('--json', 'Output JSON instead of human-readable text')
    .action(async (opts: { dryRun?: boolean; force?: boolean; json?: boolean }) => {
      try {
        assertBoardWriteSeat(ports.env, 'capacity publish');
        const result = await publishCapacitySnapshot({
          ...ports,
          dry_run: opts.dryRun === true,
          force: opts.force === true,
        });
        writeStdout(`${opts.json === true ? JSON.stringify(result, null, 2) : formatCapacityPublishResult(result)}\n`);
      } catch (error) {
        handleCapacityError(error, writeStderr);
      }
    });

  return capacity;
}
