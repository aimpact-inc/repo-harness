import { observeMailboxQuestions } from './attention-inbox/ask-recovery';
import type { ExecutionSlotReader } from '../../core/board/seats-dispatch/execution-slots';
import { BbsCacheError, openBbsCache, type BbsCache } from './bbs-cache';
import { activeScope } from './mailbox-bbs-access';
import { startPmProcessing, type SupervisorPmExecutor } from './pm-processing';
import { startMailboxService, type MailboxServiceOptions, type StartedMailboxService } from './mailbox-service';
import type { MailboxWakeDispatcherOptions } from './mailbox-wake-dispatcher';
import {
  createBoardSupervisor, type SupervisorParentObservation, type SupervisorCapacity, type SupervisorRestart, type SupervisorWatch, type SupervisorWindow,
} from './supervisor';
import type { SupervisorClock } from './supervisor-clock';
import { assertSupervisorLauncher } from './supervisor-start';
import { admitAttentionWatch, selectSupervisorWatch, supervisorEnvironment, type WatchSelection } from './supervisor-watch';

type WakeDelay = 'mailDebounceMs' | 'heldBackupMs' | 'submittedBackupMs' | 'streamReconnectBaseMs' | 'streamReconnectCapMs';
const WAKE_DELAYS: ReadonlySet<string> = new Set<WakeDelay>([
  'mailDebounceMs', 'heldBackupMs', 'submittedBackupMs', 'streamReconnectBaseMs', 'streamReconnectCapMs',
]);

function daemonOptions(argv: readonly string[]): MailboxServiceOptions<BbsCache> {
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
  readonly compose: {
    (watch: SupervisorWatch, service: StartedMailboxService, env: NodeJS.ProcessEnv, signal: AbortSignal,
      slots: ExecutionSlotReader, observe: (entry: SupervisorParentObservation) => void, checkRestart: () => void): SupervisorWindow;
    createRestart?(input: {
      env: NodeJS.ProcessEnv; service: StartedMailboxService; readContext: BbsCache['context'];
      verifyContext: (repositoryId: string) => Promise<boolean>;
    }): Promise<SupervisorRestart>;
    createCapacity?(input: { env: NodeJS.ProcessEnv; service: StartedMailboxService }): SupervisorCapacity;
    createClock?(input: { env: NodeJS.ProcessEnv }): SupervisorClock;
  };
}

/** The composition root supplies the actual optional PM executor, never a fake default. */
export type SupervisorPmFactory = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly readPmHistory: StartedMailboxService['readPmHistory'];
  readonly readExecutionSlots: StartedMailboxService['readExecutionSlots'];
  readonly holdPmApproval: StartedMailboxService['holdPmApproval'];
  readonly readPmMail: StartedMailboxService['readPmMail'];
  readonly verifyPmDispatchClaims: StartedMailboxService['verifyPmDispatchClaims'];
  readonly noticePmWorker: StartedMailboxService['noticePmWorker'];
  readonly answerPmQuestion: StartedMailboxService['answerPmQuestion'];
  readonly activatePmInbox: StartedMailboxService['activatePmInbox'];
}) => SupervisorPmExecutor | Promise<SupervisorPmExecutor>;

/** Background source observers may only admit to the one existing Supervisor queue. */
export type SupervisorPmBackgroundFactory = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly hasPmNote: StartedMailboxService['hasPmNote'];
  readonly prepareLegacyNoteSnapshot:StartedMailboxService['prepareLegacyNoteSnapshot'];
  readonly acceptPmNote: StartedMailboxService['acceptPmNote'];
  readonly activatePmInbox: StartedMailboxService['activatePmInbox'];
  readonly pmSources: StartedMailboxService['pmSources'];
}) => { readonly close: () => Promise<void>; readonly wake?:()=>void; readonly wakeBoard?:(registrationId:string,claims:readonly string[])=>void; readonly readLegacyPmNoteSnapshot?:MailboxServiceOptions['readLegacyPmNoteSnapshot'] } | Promise<{ readonly close: () => Promise<void>; readonly wake?:()=>void; readonly wakeBoard?:(registrationId:string,claims:readonly string[])=>void; readonly readLegacyPmNoteSnapshot?:MailboxServiceOptions['readLegacyPmNoteSnapshot'] }>;

/** The mailbox owns admission. Stop all windows before closing their delivery service. */
export async function startSupervisor(env: NodeJS.ProcessEnv, options: MailboxServiceOptions<BbsCache>, board?: SupervisorBoardOptions, createPm?: SupervisorPmFactory, createPmBackground?: SupervisorPmBackgroundFactory) {
  assertSupervisorLauncher(env);
  const local = supervisorEnvironment(env);
  const shutdown = new AbortController();
  const initial = board?.initial === undefined ? undefined : await selectSupervisorWatch(board.initial, local, shutdown.signal);
  let restartQuiescent: ((repositoryId:string)=>boolean)|undefined;
  let scheduler: ReturnType<typeof createBoardSupervisor> | undefined;
  let refreshing: Promise<void> | undefined;
  let processing: ReturnType<typeof startPmProcessing> | undefined;
  let pmBackground: { readonly close: () => Promise<void>; readonly wake?:()=>void; readonly wakeBoard?:(registrationId:string,claims:readonly string[])=>void; readonly readLegacyPmNoteSnapshot?:MailboxServiceOptions['readLegacyPmNoteSnapshot'] } | undefined;
  function refresh() {
    if (shutdown.signal.aborted || !service.bbsCache) return;
    return refreshing ??= service.bbsCache.refresh(shutdown.signal).catch(() => {
      if (!shutdown.signal.aborted) process.stderr.write('supervisor_bbs_refresh_failed\n');
    }).finally(() => { refreshing = undefined; });
  }
  const service: StartedMailboxService<BbsCache> = await startMailboxService(env, {
    ...options,
    legacyPmRestartQuiescent:id=>!shutdown.signal.aborted&&restartQuiescent?.(id)===true,
    readLegacyPmNoteSnapshot:(project,env)=>pmBackground?.readLegacyPmNoteSnapshot?.(project,env)??null,
    onPmInputChanged: id => { processing?.wake(id); options.onPmInputChanged?.(id); },
    onPmSourceChanged:()=>{pmBackground?.wake?.();options.onPmSourceChanged?.();},
    openBbsCache: options.bbs === undefined ? options.openBbsCache ?? openBbsCache : undefined,
    reconcileDelivery: (delivery, supersede) => {
      void refresh();
      observeMailboxQuestions(env, delivery, supersede);
      scheduler?.checkRestarts();
    },
    watchAttention: board === undefined ? undefined : async (request, client, slots) => {
      const signal = AbortSignal.any([shutdown.signal, client]);
      const scope = await admitAttentionWatch(request, local, signal);
      await ready;
      if (!scheduler) throw new Error('supervisor_unavailable');
      await scheduler.watch(scope, signal, slots);
    },
  });
  async function initialize() {
    if (!service.bbsCache && options.bbs === undefined) process.stderr.write('supervisor_bbs_unavailable\n');
    await refresh();
    if (createPm) processing = startPmProcessing(service, local, await createPm({ env: local, readExecutionSlots:service.readExecutionSlots, readPmHistory: service.readPmHistory, readPmMail: service.readPmMail, answerPmQuestion:service.answerPmQuestion,noticePmWorker:service.noticePmWorker,verifyPmDispatchClaims:service.verifyPmDispatchClaims, holdPmApproval: service.holdPmApproval, activatePmInbox: service.activatePmInbox }));
    if (createPm && createPmBackground) pmBackground = await createPmBackground({ env: local, hasPmNote: service.hasPmNote,prepareLegacyNoteSnapshot:service.prepareLegacyNoteSnapshot, acceptPmNote: service.acceptPmNote, activatePmInbox: service.activatePmInbox,pmSources:service.pmSources });
    if (!board) return;
    const cache = service.bbsCache;
    const restart = await board.compose.createRestart?.({
      env: local, service,
      verifyContext: repositoryId => service.verifyBbsContext(repositoryId, shutdown.signal),
      readContext(repositoryId, since) {
        if (shutdown.signal.aborted || !cache || !activeScope(cache.readScope([repositoryId])).repositories.has(repositoryId)) {
          throw new BbsCacheError('bbs_identity_unverified');
        }
        return cache.context(repositoryId, since);
      },
    });
    restartQuiescent=restart?.isQuiescent;
    scheduler = createBoardSupervisor(
      (scope, signal, slots, observe, check) => board.compose(scope, service, { ...local }, signal, slots, observe, check),
      {
        env: local, cache, readBbsCounts: id => service.readBbsCounts(id), restart,
        capacity: board.compose.createCapacity?.({ env: local, service }), clock: board.compose.createClock?.({ env: local }),
        observePmWork:pmBackground?.wakeBoard?async(...args)=>{const claims=await service.newPmWorkClaims(...args);if(claims.length)pmBackground?.wakeBoard?.(args[0],claims);}:undefined,
        legacyPmAutomationAllowed: service.legacyPmAutomationAllowed,
      },
    );
    if (initial !== undefined) {
      void scheduler.watch(initial, shutdown.signal, service.readExecutionSlots).catch(error => {
        process.stderr.write(`${JSON.stringify({ ok: false, error: 'attention_watch_failed', parent: initial.parent,
          message: error instanceof Error ? error.message : String(error) })}\n`);
      });
    }
  }
  async function stop() {
    shutdown.abort();
    try {
      const background = await Promise.allSettled([pmBackground?.close()]);
      const results = [...background, ...await Promise.allSettled([scheduler?.close(), refreshing, processing?.close()])];
      const rejected = results.find(result => result.status === 'rejected');
      if (rejected?.status === 'rejected') throw rejected.reason;
    } finally {
      await service.close();
    }
  }
  let closing: Promise<void> | undefined;
  const ready = initialize();
  try {
    await ready;
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    paths: service.paths,
    latest: (repositoryId: number, parent: number) => scheduler?.latest(repositoryId, parent) ?? null,
    close: () => closing ??= stop(),
  };
}

/** Run the one Supervisor of this home in the foreground until SIGINT or SIGTERM. */
export async function runMailboxDaemon(env: NodeJS.ProcessEnv, options: MailboxServiceOptions<BbsCache> = {}, board?: SupervisorBoardOptions, createPm?: SupervisorPmFactory, createPmBackground?: SupervisorPmBackgroundFactory): Promise<void> {
  try {
    const service = await startSupervisor(env, options, board, createPm, createPmBackground);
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
