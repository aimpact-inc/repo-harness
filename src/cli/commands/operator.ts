import { Command } from 'commander';
import { declareCommandEnvironment } from '../installer/command-environment';
import { OPERATOR_DEFAULT_HOST, OPERATOR_DEFAULT_MAX_CONCURRENCY, OPERATOR_DEFAULT_PORT, OPERATOR_DEFAULT_TIMEOUT_MS } from '../../core/review/operator-console-port';
import type { OperatorServeRawOptions } from './operator-actions';

const actions = () => import('./operator-actions');

export function buildOperatorCommand(): Command {
  const operator = new Command('operator').description('Serve the local read-only Human Control Board');
  declareCommandEnvironment(operator
    .command('serve'), 'local')
    .description('Serve the loopback-only read-only Human Control Board')
    .option('--host <host>', 'Loopback bind host (127.0.0.1 or ::1)', OPERATOR_DEFAULT_HOST)
    .option('--port <port>', 'TCP port (0 selects an ephemeral test port)', String(OPERATOR_DEFAULT_PORT))
    .option('--max-concurrency <count>', 'Bounded Fleet collection concurrency (1-16)', String(OPERATOR_DEFAULT_MAX_CONCURRENCY))
    .option('--timeout-ms <milliseconds>', 'Fleet collection deadline (1000-30000)', String(OPERATOR_DEFAULT_TIMEOUT_MS))
    .option('--runtime-status-config <path>', 'Optional read-only herdr-core runtime source configuration; uses default herdr-core source when absent')
    .option('--exit-on-stdin-close', 'Shut down when stdin reaches EOF, so a killed parent leaves no server behind')
    .action(async (raw: OperatorServeRawOptions) => (await actions()).serve(raw));
  declareCommandEnvironment(operator
    .command('diagram'), 'both')
    .description('Draw one eraser-diagram block and print its PNG path, or the errors (needs the optional render capability)')
    .argument('<file>', 'File with the block JSON, or - for stdin')
    .action(async (file: string) => (await actions()).diagram(file));
  return operator;
}
