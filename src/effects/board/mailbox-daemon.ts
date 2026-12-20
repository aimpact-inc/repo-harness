import { observeMailboxQuestions } from './attention-inbox/ask-recovery';
import { startMailboxService, type MailboxServiceOptions } from './mailbox-service';
import type { MailboxWakeDispatcherOptions } from './mailbox-wake-dispatcher';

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

/** Run the one mailbox service of this home in the foreground until SIGINT or SIGTERM. */
export async function runMailboxDaemon(env: NodeJS.ProcessEnv, options: MailboxServiceOptions = {}): Promise<void> {
  try {
    const service = await startMailboxService(env, {
      ...options,
      reconcileDelivery: (delivery, supersede) => observeMailboxQuestions(env, delivery, supersede),
    });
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
