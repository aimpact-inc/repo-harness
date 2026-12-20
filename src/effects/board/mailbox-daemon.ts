import { observeMailboxQuestions } from './attention-inbox/ask-recovery';
import type { ExecutionSlotReader } from '../../core/board/seats-dispatch/execution-slots';
import { startMailboxService, type MailboxServiceOptions, type StartedMailboxService } from './mailbox-service';
import type { MailboxWakeDispatcherOptions } from './mailbox-wake-dispatcher';
import { createBoardSupervisor, type SupervisorWatch, type SupervisorWindow } from './supervisor';
import { assertSupervisorLauncher } from './supervisor-start';
import { admitAttentionWatch, selectSupervisorWatch, supervisorEnvironment, type WatchSelection } from './supervisor-watch';

type WakeDelay = 'mailDebounceMs' | 'heldBackupMs' | 'submittedBackupMs' | 'streamReconnectBaseMs' | 'streamReconnectCapMs';
const WAKE_DELAYS: ReadonlySet<string> = new Set<WakeDelay>([
  'mailDebounceMs', 'heldBackupMs', 'submittedBackupMs', 'streamReconnectBaseMs', 'streamReconnectCapMs',
]);

function daemonOptions(argv: readonly string[]): MailboxServiceOptions {
  const index = argv.indexOf('--wake-options');
  if (index < 0) return {};
  const raw = argv[index + 1];
  if (raw === undefined) throw new Error('mailbox_wake_options_missing');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('mailbox_wake_options_invalid');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('mailbox_wake_options_invalid');
  for (const [name, delay] of Object.entries(value)) {
    if (!WAKE_DELAYS.has(name) || !Number.isSafeInteger(delay) || delay < 1) throw new Error('mailbox_wake_options_invalid');
  }
  return { wake: value as Pick<MailboxWakeDispatcherOptions, WakeDelay> };
}

export interface SupervisorBoardOptions {
  readonly initial?: WatchSelection;
  readonly compose: (watch: SupervisorWatch, service: StartedMailboxService, env: NodeJS.ProcessEnv,
    signal: AbortSignal, slots: ExecutionSlotReader) => SupervisorWindow;
}

/** The mailbox owns admission. Stop all windows before closing their delivery service. */
export async function startSupervisor(env: NodeJS.ProcessEnv, options: MailboxServiceOptions, board?: SupervisorBoardOptions) {
  assertSupervisorLauncher(env);
  const local = supervisorEnvironment(env);
  const shutdown = new AbortController();
  const initial = board?.initial === undefined ? undefined : await selectSupervisorWatch(board.initial, local, shutdown.signal);
  const scheduler = board === undefined ? undefined : createBoardSupervisor(
    (scope, signal, slots) => board.compose(scope, service, { ...local }, signal, slots),
  );
  const service: StartedMailboxService = await startMailboxService(env, {
    ...options,
    reconcileDelivery: (delivery, supersede) => observeMailboxQuestions(env, delivery, supersede),
    watchAttention: scheduler === undefined ? undefined : async (request: Readonly<Record<string, unknown>>, client: AbortSignal, slots: ExecutionSlotReader) => {
      const signal = AbortSignal.any([shutdown.signal, client]);
      const scope = await admitAttentionWatch(request, local, signal);
      await scheduler.watch(scope, signal, slots);
    },
  });
  try {
    if (initial !== undefined && scheduler !== undefined) {
      void scheduler.watch(initial, shutdown.signal, service.readExecutionSlots).catch(error => {
        process.stderr.write(`${JSON.stringify({ ok: false, error: 'attention_watch_failed', parent: initial.parent,
          message: error instanceof Error ? error.message : String(error) })}\n`);
      });
    }
  } catch (error) {
    await service.close();
    throw error;
  }
  return {
    paths: service.paths,
    latest: (repositoryId: number, parent: number) => scheduler?.latest(repositoryId, parent) ?? null,
    async close() {
      shutdown.abort();
      await scheduler?.close();
      await service.close();
    },
  };
}

/** Run the one Supervisor of this home in the foreground until SIGINT or SIGTERM. */
export async function runMailboxDaemon(env: NodeJS.ProcessEnv, options: MailboxServiceOptions = {}, board?: SupervisorBoardOptions): Promise<void> {
  try {
    const service = await startSupervisor(env, options, board);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void service.close().finally(() => process.exit(0));
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    process.stdout.write(`mailbox service ready: ${service.paths.socketPath}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'mailbox_daemon_failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await runMailboxDaemon(process.env, daemonOptions(process.argv.slice(2)));
}
