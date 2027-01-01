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
  declareCommandEnvironment(operator.command('audit-activate'), 'local')
    .description('One-time offline SQLite audit activation; preserves legacy receipts')
    .requiredOption('--attest-all-old-writers-stopped', 'Owner verified every old RH CLI, Desktop and Supervisor writer has exited')
    .option('--attest-new-account-no-prior-audit', 'Only for a genuinely new account: owner verifies there were never prior audit effects')
    .action(async (raw:{attestAllOldWritersStopped?:boolean;attestNewAccountNoPriorAudit?:boolean}) => (await actions()).auditActivate(raw));
  const pm = operator.command('pm').description('Send to and read the durable project PM Bot');
  declareCommandEnvironment(pm.command('send'), 'local')
    .description('Accept one PM message from a file or stdin; print the durable request ID')
    .argument('<file>', 'Message file, or - for stdin')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .option('--request-id <uuid>', 'Reuse the exact request ID if retrying the same input')
    .action(async (file: string, raw: { project?: string; requestId?: string }) => (await actions()).pmSend(file, raw));
  declareCommandEnvironment(pm.command('status'), 'local')
    .description('Read the durable receipt of one exact PM request')
    .argument('<request-id>', 'Request UUID')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .action(async (id: string, raw: { project?: string }) => (await actions()).pmStatus(id, raw));
  declareCommandEnvironment(pm.command('stop'), 'local')
    .description('Request stop or cancellation of an exact observed PM input; read status for the outcome')
    .argument('<request-id>', 'Target input UUID from status/history')
    .requiredOption('--seq <sequence>', 'Exact observed input sequence')
    .requiredOption('--revision <revision>', 'Exact observed configuration revision')
    .option('--attempt-id <uuid>', 'Exact observed attempt UUID; omit only for an unclaimed input')
    .option('--operation-id <uuid>', 'Reuse the exact stop operation UUID for retry')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .action(async (id: string, raw: { project?: string; seq: string; revision: string; attemptId?: string; operationId?: string }) => (await actions()).pmStop(id, raw));
  declareCommandEnvironment(pm.command('history'), 'local')
    .description('Read one bounded page of the project Bot main Thread')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .option('--before-seq <sequence>', 'Read the page before a returned cursor')
    .action(async (raw: { project?: string; beforeSeq?: string }) => (await actions()).pmHistory(raw));
  declareCommandEnvironment(pm.command('cutover-preview'),'local')
    .description('Read whether one old PM binding is eligible for manual owner-attested cutover; no process probe or write')
    .option('--project <root>','Registered project checkout (defaults to the current checkout)')
    .action(async(raw:{project?:string})=>(await actions()).pmCutoverPreview(raw));
  declareCommandEnvironment(pm.command('cutover'),'local')
    .description('Owner attests the exact old PM has exited and all its input/processing is cleared; revoke its binding and activate logical PM')
    .requiredOption('--preview-sha256 <digest>','Exact ready preview digest')
    .requiredOption('--attest-exited-and-cleared','Owner independently verified old process exit and all old pending input/processing cleared')
    .option('--operation-id <uuid>','Reuse the exact cutover UUID to read back a lost result')
    .option('--project <root>','Registered project checkout (defaults to the current checkout)')
    .action(async(raw:{project?:string;previewSha256:string;operationId?:string;attestExitedAndCleared?:boolean})=>(await actions()).pmCutover(raw));
  const config = pm.command('config').description('Inspect and explicitly update the project PM Brain choices');
  declareCommandEnvironment(config.command('read'), 'local')
    .description('Read the stable project PM settings and exact edit token')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .action(async (raw: { project?: string }) => (await actions()).pmConfigRead(raw));
  declareCommandEnvironment(config.command('apply'), 'local')
    .description('Apply ordered Brain choices against an exact read token')
    .argument('<file>', 'Settings request JSON, or - for stdin')
    .option('--project <root>', 'Registered project checkout (defaults to the current checkout)')
    .action(async (file: string, raw: { project?: string }) => (await actions()).pmConfigApply(file, raw));
  return operator;
}
