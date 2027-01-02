import { isAbsolute } from 'node:path';
import type { RepositoryOnboardingToolAction } from '../../core/operator/repository-onboarding';
import { onboardingToolCommand } from '../setup/repository-onboarding';
import { mailboxThreadRef } from '../../core/board/mailbox';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { repository } from '../../core/board/bbs/contract';
import { ORCHESTRATOR_THREAD_ID, sameMailboxSeatBinding } from '../../core/board/mailbox';
import { canonicalize } from '../../core/evidence/canonical-json';
import { decodeReaders } from '../../core/evidence/decode-readers';
import { isRecord } from '../../core/evidence/is-record';
import {
  buildOperatorConversation, CONVERSATION_MAX_SHELLS, CONVERSATION_MAX_WORKERS, conversationBinding, conversationReport, conversationSeatRef,
  conversationShell, conversationThreadBytes, projectConversationMessages, type ConversationReportRecord, type ConversationThreadV1,
  type OperatorConversationV1,
} from '../../core/operator/conversation';
import { mailboxClientRequestAsync } from '../board/mailbox-client';
import type { MailboxAssignmentTarget } from '../board/mailbox-store';
import { ensureSupervisor, isSeatContext, readSupervisorKey } from '../board/supervisor-start';
import { requireHome } from '../repo-harness-home';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { decodeLocalTerminal, HerdrCoreError, hcGetAsync, hcKillAsync, hcRmAsync, hcListAsync, hcOpenShellAsync, invokeHerdrApp, type HcTerminal } from '../terminal/herdr-core';
import { codeShellLabels, codeToolShellLabels, isHcAddress } from '../terminal/herdr-labels';
import { CONVERSATION_SESSION_READS, isConversationCheckout, readConversationSession } from './conversation-session';
import { OperatorWriteRefusal } from './write-run';

const MAX_GRANT_MS = 5 * 60_000;
const MAX_READ_MS = 20_000;
const noAccess = () => new OperatorWriteRefusal(403, 'conversation_access_ended',
  'The conversation is no longer current.', 'Open the current conversation.');
const feedbackNotAllowed = () => new OperatorWriteRefusal(403, 'conversation_feedback_not_allowed',
  'Only the orchestrator accepts feedback.', 'Send feedback to the orchestrator.');
const workerPaneUnavailable = () => new OperatorWriteRefusal(409, 'conversation_pane_unavailable',
  'This worker window cannot be confirmed. It may have closed or belong to another task.',
  'Check the current worker threads.');
const shellUnavailable = () => new OperatorWriteRefusal(409, 'conversation_shell_unavailable',
  'This shell is not open in this project.', 'Check the open terminals.');
const unavailable = () => new OperatorWriteRefusal(503, 'conversation_unavailable',
  'The conversation is unavailable.', 'Check the local Supervisor and the registered repository.');
const d = decodeReaders(() => { throw unavailable(); });

interface Registration {
  readonly writable: boolean;
  readonly root: string;
  readonly generation: string;
}

function registration(env: NodeJS.ProcessEnv, id: string): Registration | null {
  const { repos, authorizationRevision } = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = repos.find(repo => repo.id === id);
  if (!entry || !registeredRootReadable(entry)) return null;
  return { root: entry.path, writable: entry.accessMode === 'read_write', generation: canonicalize([authorizationRevision, entry.registeredAt, entry.accessMode]) };
}

export interface ConversationPorts {
  readonly registration: typeof registration;
  readonly supervisorKey: typeof readSupervisorKey;
  readonly prepareSupervisor: (env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<void>;
  readonly request: typeof mailboxClientRequestAsync;
  readonly readSession: typeof readConversationSession;
  readonly terminal: typeof hcGetAsync;
  readonly app: typeof invokeHerdrApp;
  readonly listShells: typeof hcListAsync;
  readonly openShell: typeof hcOpenShellAsync;
  readonly endShell: typeof hcKillAsync;
  readonly dismissShell: typeof hcRmAsync;
}

const local: ConversationPorts = {
  registration, supervisorKey: readSupervisorKey, request: mailboxClientRequestAsync,
  prepareSupervisor: (env, signal) => ensureSupervisor(env, {
    cliArgv: [process.execPath, fileURLToPath(new URL('../../cli/index.ts', import.meta.url))], signal,
  }),
  readSession: readConversationSession, terminal: hcGetAsync, app: invokeHerdrApp,
  listShells: hcListAsync, openShell: hcOpenShellAsync, endShell: hcKillAsync, dismissShell: hcRmAsync,
};

interface Grant {
  readonly key: string;
  readonly expires_at: number;
  readonly repository_id: string;
}

export const CONVERSATION_READ_MODES = ['open', 'refresh'] as const;
type ReadMode = typeof CONVERSATION_READ_MODES[number];

interface DisplayedTarget {
  readonly binding: string;
  readonly target: Target;
}

interface View {
  readonly id: string;
  readonly registration: Registration;
  readonly nonce: string;
  readonly controller: AbortController;
  grant?: Grant;
  expiry?: ReturnType<typeof setTimeout>;
  reading: boolean;
  targets?: readonly Target[];
  pinnedLiterals?: readonly string[];
  displayed?: ReadonlyMap<string, Target>;
  observed?: Map<string, string>;
  /** The address of each shell on the page, by binding. */
  shells?: ReadonlyMap<string, ShellObservation>;
}

interface ShellObservation { readonly address: string; readonly finished: boolean; readonly tool: boolean }

type Target = MailboxAssignmentTarget & {
  readonly host: NonNullable<MailboxAssignmentTarget['host']>;
  readonly seat: { readonly role: 'orchestrator' | 'worker' };
};

const mailboxThread = (value: unknown) => d.match(value, /^[A-Za-z0-9._:-]{1,128}$/u, 'thread');

/** The public form of the worker reports of one repository. */
function decodeReports(value: unknown, operatorRepositoryId: string): ConversationReportRecord[] {
  const { reports } = d.obj(value, ['reports'], 'reports');
  return d.array(reports, 'reports').map(raw => {
    const row = d.obj(raw, ['message_id', 'thread_id', 'created_at'], 'report');
    return conversationReport(operatorRepositoryId, {
      message_id: d.match(row.message_id, /^\S+$/u, 'message'),
      thread_id: mailboxThread(row.thread_id),
      at: Date.parse(d.match(row.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u, 'created at')),
    });
  });
}

function decodeRoster(value: unknown, repositoryId: string): Target[] {
  const { targets } = d.obj(value, ['targets'], 'roster');
  const threads = new Set<string>();
  const assignments = new Set<string>();
  const terminals = new Set<string>();
  const rows = d.array(targets, 'targets');
  if (rows.length > CONVERSATION_MAX_WORKERS + 1) throw unavailable();
  return rows.map<Target>(raw => {
    const row = d.obj(raw, ['seat', 'host', 'native_session_id', 'hc_address'], 'target');
    const seat = d.obj(row.seat, ['repository_id', 'thread_id', 'role', 'assignment_id', 'session_id'], 'seat');
    const role = seat.role;
    if (role !== 'orchestrator' && role !== 'worker') throw noAccess();
    const thread_id = mailboxThread(seat.thread_id);
    const assignment_id = d.match(seat.assignment_id, /^\S+$/u, 'assignment');
    const session_id = d.match(seat.session_id, /^\S+$/u, 'session');
    const hc_address = d.nullable(row.hc_address, address => {
      if (typeof address !== 'string' || !isHcAddress(address) || terminals.has(address)) throw noAccess();
      terminals.add(address);
      return address;
    });
    if (seat.repository_id !== repositoryId || (role === 'orchestrator') !== (thread_id === ORCHESTRATOR_THREAD_ID)
      || threads.has(thread_id) || assignments.has(assignment_id)) throw noAccess();
    threads.add(thread_id);
    assignments.add(assignment_id);
    return {
      seat: { repository_id: repositoryId, role, thread_id, assignment_id, session_id },
      host: d.oneOf(row.host, ['claude', 'codex', 'pi', 'antigravity'] as const, 'host'),
      native_session_id: d.nullable(row.native_session_id, id => d.match(id, /^\S+$/u, 'native session')),
      hc_address,
    };
  }).sort((a, b) => a.seat.thread_id.localeCompare(b.seat.thread_id));
}

function bound(target: Target): boolean {
  return !target.seat.session_id.startsWith('launch:') && target.native_session_id !== null && target.hc_address !== null;
}

function sameTarget(left: Target, right: Target): boolean {
  return sameMailboxSeatBinding(left.seat, right.seat) && left.host === right.host
    && left.native_session_id === right.native_session_id && left.hc_address === right.hc_address;
}

function targetPrivateValues(targets: readonly Target[]): string[] {
  return targets
    .flatMap(t => [t.seat.assignment_id, t.seat.session_id, t.native_session_id, t.hc_address])
    .filter((value): value is string => !!value);
}

/** Share only an in-flight proof. No result may authorize a later check or the final publication. */
async function readConversationBatch(
  targets: readonly Target[],
  signal: AbortSignal,
  verify: () => Promise<void>,
  read: (target: Target, isCurrent: () => Promise<boolean>) => Promise<ConversationThreadV1>,
): Promise<ConversationThreadV1[]> {
  let checking: Promise<void> | undefined;
  const isCurrent = async () => {
    if (signal.aborted) return false;
    checking ??= verify().finally(() => { checking = undefined; });
    try { await checking; return !signal.aborted; }
    catch { return false; }
  };
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(noAccess());
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await Promise.race([Promise.all(targets.map(target => read(target, isCurrent))), stopped.promise]);
    await verify();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** The grant and the displayed recipient belong to one native view. Never cache the session or its projection. */
export function createOperatorConversation(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly ports?: ConversationPorts;
  readonly max_concurrency: number;
  readonly timeout_ms: number;
}) {
  const env = options.env ?? process.env;
  const ports = options.ports ?? local;
  const pending = new Set<Promise<unknown>>();
  let activeReads = 0;
  let current: View | undefined;
  let closed = false;

  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    const remove = () => pending.delete(work);
    void work.then(remove, remove);
    return work;
  }

  function herdr(view: View) {
    return { env: {
      HOME: env.HOME, USERPROFILE: env.USERPROFILE, PATH: env.PATH, HC_SESSION: env.HC_SESSION,
      HC_SOCKET: env.HC_SOCKET, TMPDIR: env.TMPDIR,
    }, timeoutMs: Math.min(options.timeout_ms, 3000), signal: view.controller.signal };
  }

  /** A seat of another checkout, or a pane without its bound host, is never an action target. */
  async function provenTerminal(view: View, target: Target): Promise<boolean> {
    if (!target.hc_address) return false;
    try { return isConversationCheckout(target, await ports.terminal(target.hc_address, herdr(view)), view.registration.root); }
    catch { return false; }
  }

  function revoke(key: string): Promise<void> {
    return track(Promise.resolve().then(() => ports.request(env, key, { op: 'revoke_conversation' })).then(() => {}, () => {}));
  }

  function retire(view: View): Promise<void> {
    if (current !== view) return Promise.resolve();
    current = undefined;
    clearTimeout(view.expiry);
    view.displayed = undefined;
    view.shells = undefined;
    view.targets = undefined;
    view.pinnedLiterals = undefined;
    view.controller.abort();
    const grant = view.grant;
    view.grant = undefined;
    return grant ? revoke(grant.key) : Promise.resolve();
  }

  function check(view: View): void {
    if (closed || current !== view || view.controller.signal.aborted || isSeatContext(env)
      || (view.grant && view.grant.expires_at <= Date.now())) throw noAccess();
    const entry = ports.registration(env, view.id);
    if (!entry || entry.root !== view.registration.root || entry.generation !== view.registration.generation || entry.writable !== view.registration.writable) throw noAccess();
  }

  async function acquire(view: View): Promise<Grant> {
    check(view);
    // Opening Code or Threads explicitly prepares the existing full Supervisor. The
    // Desktop facade cannot launch board supervisor; refreshes never acquire a grant.
    let supervisor: string | null;
    try {
      await ports.prepareSupervisor(env, view.controller.signal);
      check(view);
      supervisor = ports.supervisorKey(env);
    } catch {
      check(view);
      throw unavailable();
    }
    if (!supervisor) throw unavailable();
    const response = await ports.request(env, supervisor, { op: 'grant_conversation', operator_repository_id: view.id });
    if (!response.ok) throw noAccess();
    const key = isRecord(response.result) ? response.result.key : null;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/u.test(key) || key === supervisor) throw unavailable();
    try {
      check(view);
      const fields = d.obj(response.result, ['key', 'expires_at', 'repository_id'], 'grant');
      const expires_at = d.count(fields.expires_at, 'expiry');
      const now = Date.now();
      if (expires_at <= now || expires_at > now + MAX_GRANT_MS) throw noAccess();
      const grant = { key, expires_at, repository_id: repository(fields.repository_id) };
      view.grant = grant;
      view.expiry = setTimeout(() => { void retire(view); }, expires_at - now);
      view.expiry.unref();
      return grant;
    } catch (error) {
      await revoke(key);
      throw error;
    }
  }

  async function fetchRoster(view: View, grant: Grant): Promise<Target[]> {
    check(view);
    const response = await ports.request(env, grant.key, { op: 'conversation_roster' });
    check(view);
    if (!response.ok) throw noAccess();
    return decodeRoster(response.result, grant.repository_id);
  }

  async function roster(view: View, grant: Grant): Promise<Target[]> {
    const fresh = await fetchRoster(view, grant);
    // A view that opened on an empty roster pins the first non-empty one. Workers that leave the live list are
    // removed from the pinned list; a new, changed or returning target or a missing pinned orchestrator ends the view.
    const pinned = view.targets;
    if (pinned === undefined) {
      if (fresh.length > 0) {
        view.targets = fresh;
        view.pinnedLiterals = targetPrivateValues(fresh);
      }
      return fresh;
    }
    const allPinned = fresh.every(t => pinned.some(p => sameTarget(t, p)));
    const onlyWorkersMissing = pinned.every(p => p.seat.role === 'worker' || fresh.some(t => sameTarget(t, p)));
    if (!allPinned || !onlyWorkersMissing) throw noAccess();
    view.targets = fresh;
    return fresh;
  }

  /** The worker threads that reported to this orchestrator session. The service refuses a session that is not current. */
  async function workerReports(view: View, grant: Grant, { seat }: Target): Promise<ConversationReportRecord[]> {
    const response = await ports.request(env, grant.key, {
      op: 'conversation_reports', expected_assignment_id: seat.assignment_id, expected_session_id: seat.session_id,
    });
    check(view);
    if (!response.ok) throw noAccess();
    return decodeReports(response.result, view.id);
  }

  const shellRegistration = (view: View) => canonicalize([view.registration.generation, view.nonce]);

  /** Ordinary shells are live-only; fixed Connector actions also retain the native output after exit. */
  const shellRows = async (view: View): Promise<ShellObservation[]> => {
    const [ordinary, tools] = await Promise.all([
      ports.listShells(codeShellLabels(view.id), herdr(view)),
      ports.listShells(codeToolShellLabels(view.id), { ...herdr(view), all: true }),
    ]);
    return [
      ...ordinary.filter(row => row.state === 'live').map(row => ({ address: row.address, finished: false, tool: false })),
      ...tools.map(row => ({ address: row.address, finished: row.state === 'finished', tool: true })),
    ].sort((a, b) => a.address.length - b.address.length || a.address.localeCompare(b.address));
  };

  /** A failed read keeps the last list; each view of a shell proves its terminal again. */
  async function readShells(view: View): Promise<ReadonlyMap<string, ShellObservation>> {
    let rows: ShellObservation[];
    try { rows = await shellRows(view); }
    catch { return view.shells ?? new Map(); }
    return new Map(rows.slice(0, CONVERSATION_MAX_SHELLS)
      .map(row => [conversationShell(view.id, shellRegistration(view), row.address).binding, row]));
  }

  const shellOwned = (view: View, shell: ShellObservation, terminal: HcTerminal): boolean =>
    terminal.address === shell.address && Object.entries(shell.tool ? codeToolShellLabels(view.id) : codeShellLabels(view.id))
      .every(([label, value]) => terminal.labels[label] === value);
  const isShell = (view: View, shell: ShellObservation, terminal: HcTerminal): boolean =>
    shellOwned(view, shell, terminal) && (terminal.state === 'live' || shell.tool);

  async function project(view: View, signal: AbortSignal): Promise<OperatorConversationV1> {
    const grant = view.grant ?? await acquire(view);
    const targets = await roster(view, grant);
    const index = targets.findIndex(target => target.seat.role === 'orchestrator');
    const workers = targets.length - (index < 0 ? 0 : 1);
    if (workers > CONVERSATION_MAX_WORKERS) throw unavailable();
    const verify = async () => {
      try {
        await roster(view, grant);
      } catch {
        void retire(view);
        throw noAccess();
      }
    };
    const privateValues = [
      view.registration.root, requireHome(env), env.USER, env.USERNAME, env.HOSTNAME, env.COMPUTERNAME,
      ...(view.pinnedLiterals ?? []),
    ].filter((value): value is string => !!value);
    const threads: ConversationThreadV1[] = [];
    const readTarget = async (target: Target, isCurrent: () => Promise<boolean>): Promise<ConversationThreadV1> => {
      const { seat, host, hc_address } = target;
      const identity = {
        ...mailboxThreadRef(view.id, seat.thread_id),
        binding: conversationBinding({
          repository_id: view.id, registration: canonicalize([view.registration.generation, view.nonce, target]),
          assignment_id: seat.assignment_id, session_id: seat.session_id,
        }),
        seat_ref: hc_address === null ? null : conversationSeatRef(view.id, hc_address),
        host: host === 'antigravity' ? 'agy' as const : host,
      };
      const targetCurrent = async () => await isCurrent()
        && (view.targets ?? []).some(entry => sameTarget(entry, target));
      const session = bound(target) ? await ports.readSession({
        repositoryId: grant.repository_id, repoRoot: view.registration.root, target, signal, env, isCurrent: targetCurrent,
      }) : null;
      if (!session || session.source === 'unavailable') return {
        ...identity, availability: { state: 'unavailable', reason: session ? 'source_unavailable' : 'session_unbound' },
        messages: [], source_truncated: false, omitted_messages: 0, activity: [], plan: null,
      };
      check(view);
      signal.throwIfAborted();
      if (session.source === 'log' && session.log.host !== identity.host) throw noAccess();
      const reports = seat.role === 'orchestrator' && session.source === 'log' ? await workerReports(view, grant, target) : [];
      return { ...identity, availability: { state: 'available', source: session.source },
        ...projectConversationMessages(session, privateValues, conversationThreadBytes(seat.role, workers), reports) };
    };
    const batch = Math.min(options.max_concurrency, CONVERSATION_SESSION_READS);
    for (let i = 0; i < targets.length; i += batch) {
      threads.push(...await readConversationBatch(targets.slice(i, i + batch), signal, verify, readTarget));
    }
    const recipient = targets[index];
    const proven = recipient !== undefined && bound(recipient) && await provenTerminal(view, recipient);
    const live = view.targets ?? [];
    const isLive = (entry: Target) => live.some(currentTarget => sameTarget(currentTarget, entry));
    const liveWorkers = targets
      .map((entry, i) => ({ entry, thread: threads[i]! }))
      .filter(({ entry }, i) => i !== index && isLive(entry));
    const shells = await readShells(view);
    const result = buildOperatorConversation({
      repository_id: view.id,
      shells: [...shells.values()].map(shell => ({ ...conversationShell(view.id, shellRegistration(view), shell.address), ...(shell.finished ? { finished: true as const } : {}) })),
      orchestrator: proven && recipient !== undefined && isLive(recipient) ? threads[index]! : null,
      workers: liveWorkers.map(({ thread }) => thread),
    });
    const displayed = new Map<string, Target>();
    if (result.orchestrator && recipient) displayed.set(result.orchestrator.binding, recipient);
    for (const { entry, thread } of liveWorkers) displayed.set(thread.binding, entry);
    check(view);
    view.displayed = displayed;
    view.shells = shells;
    return result;
  }

  async function read(id: string, mode: ReadMode, signal: AbortSignal): Promise<OperatorConversationV1> {
    if (closed || signal.aborted || isSeatContext(env)) throw noAccess();
    // A timer cannot select a repository or acquire a replacement grant, even after an Operator restart.
    if (mode !== 'open' && (current?.id !== id || !current.grant)) throw noAccess();
    if (current && current.id !== id) void retire(current);
    if (current?.reading || activeReads >= options.max_concurrency) {
      throw new OperatorWriteRefusal(503, 'busy', 'A conversation read is running.', 'Wait for it to finish.');
    }
    if (!current) {
      let entry: Registration | null;
      try { entry = ports.registration(env, id); }
      catch { throw unavailable(); }
      if (!entry) throw noAccess();
      current = { id, registration: entry, nonce: randomUUID(), controller: new AbortController(), reading: false };
    }
    const view = current;
    view.reading = true;
    activeReads += 1;
    const abort = () => { void retire(view); };
    const timer = setTimeout(abort, Math.min(options.timeout_ms, MAX_READ_MS));
    signal.addEventListener('abort', abort, { once: true });
    try {
      const page = await project(view, view.controller.signal);
      check(view);
      return page;
    } catch (error) {
      void retire(view);
      throw error instanceof OperatorWriteRefusal ? error : unavailable();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      view.reading = false;
      activeReads -= 1;
    }
  }

  // The native observer resolves the address from this view, then returns only hc
  // identity facts. Never issue a new grant or use a previous roster on renewal.
  async function observe(id: string, thread: string, binding: string, interactive: boolean, proof: unknown, signal: AbortSignal) {
    const view = current;
    const grant = view?.grant;
    const shell = view?.shells?.get(binding);
    if (view && view.id === id && grant && shell !== undefined) return observeShell(view, grant, shell, thread, binding, interactive, proof, signal);
    const target = view?.displayed?.get(binding);
    if (!view || view.id !== id || !grant || !target || (interactive && !view.registration.writable)
      || mailboxThreadRef(id, target.seat.thread_id).thread_id !== thread) throw noAccess();
    if (!bound(target) || !target.hc_address) throw workerPaneUnavailable();
    check(view);
    if (proof === null) return { address: target.hc_address };
    const row = d.obj(proof, ['core', 'created_ms', 'terminal'], 'observation');
    const core = d.match(row.core, /^\S+$/u, 'core');
    const created = d.count(row.created_ms, 'created');
    const terminal = decodeLocalTerminal(row.terminal);
    if (!created || !terminal.pid || !terminal.foreground || !isConversationCheckout(target, terminal, view.registration.root)) {
      throw workerPaneUnavailable();
    }
    const response = await ports.request(env, grant.key, {
      op: 'conversation_observe', address: target.hc_address, pid: terminal.foreground.pid, role: target.seat.role,
    });
    check(view);
    const shown = view.displayed?.get(binding);
    if (signal.aborted || !response.ok || !shown || !sameTarget(shown, target)) throw noAccess();
    const live = decodeRoster(response.result, grant.repository_id);
    if (live.length !== 1 || !sameTarget(live[0]!, target)) throw noAccess();
    const identity = canonicalize([core, target.hc_address, created, terminal.pid, terminal.foreground.pid]);
    const pinned = view.observed?.get(binding);
    if (pinned && pinned !== identity) throw workerPaneUnavailable();
    check(view);
    (view.observed ??= new Map()).set(binding, identity);
    return { expires_at: grant.expires_at, interactive };
  }

  /** A shell has no seat. Its labels and its own process prove it: the foreground changes with each command. */
  function observeShell(view: View, grant: Grant, shell: ShellObservation, thread: string, binding: string, interactive: boolean, proof: unknown, signal: AbortSignal) {
    check(view);
    const { address } = shell;
    if ((interactive && (!view.registration.writable || shell.finished)) || conversationShell(view.id, shellRegistration(view), address).thread_id !== thread) throw noAccess();
    if (proof === null) return { address };
    const row = d.obj(proof, ['core', 'created_ms', 'terminal'], 'observation');
    const core = d.match(row.core, /^\S+$/u, 'core');
    const created = d.count(row.created_ms, 'created');
    const terminal = decodeLocalTerminal(row.terminal);
    if (!created || !isShell(view, shell, terminal) || (terminal.state === 'live' && !terminal.pid) || (interactive && terminal.state !== 'live')) throw shellUnavailable();
    // A retained tool's instance is unchanged when its process exits. Only native read-only observation can continue.
    const instance = [core, address, created];
    const identity = canonicalize([...instance, ...(terminal.state === 'live' ? [terminal.pid] : [])]);
    const pinned = view.observed?.get(binding);
    const sameFinishedInstance = shell.tool && terminal.state === 'finished' && pinned !== undefined
      && canonicalize((JSON.parse(pinned) as unknown[]).slice(0, 3)) === canonicalize(instance);
    if (signal.aborted || (pinned && pinned !== identity && !sameFinishedInstance)) throw shellUnavailable();
    (view.observed ??= new Map()).set(binding, identity);
    return { expires_at: grant.expires_at, interactive };
  }

  function writableView(id: string): View {
    const view = current;
    if (!view || view.id !== id || !view.grant) throw noAccess();
    check(view);
    if (!view.registration.writable) {
      throw new OperatorWriteRefusal(403, 'repository_read_only', 'This project is read only.', 'Allow writes for the project, then try again.');
    }
    return view;
  }

  /** Once submitted, the end of the view must not stop `hc`: a shell could then run that nobody was told about. */
  const submitted = (view: View) => ({ ...herdr(view), signal: undefined });

  function prepareShellOpen(id: string, action?:RepositoryOnboardingToolAction): () => Promise<{ readonly thread_id: string }> {
    const view = writableView(id);
    return () => track((async () => {
      check(view);
      // The page can be older than the last shell, and the write lock runs one request at a time. Ask hc.
      if ((await shellRows(view)).length >= CONVERSATION_MAX_SHELLS) {
        throw new OperatorWriteRefusal(409, 'conversation_shell_limit', `A project can have ${CONVERSATION_MAX_SHELLS} shells.`, 'End a shell, then try again.');
      }
      check(view);
      const argv=action===undefined?undefined:onboardingToolCommand(action,env);
      if(argv===null)throw new OperatorWriteRefusal(409,'onboarding_tool_unavailable','The official installer or CLI is unavailable on this machine.','Use the native installation guide.');
      // No arbitrary shell command. Native Herdr runs the selected fixed executable directly.
      const home=env.HOME??env.USERPROFILE;
      if(argv&&(!home||!isAbsolute(home)))throw new OperatorWriteRefusal(409,'onboarding_home_unavailable','The native home directory is unavailable.','Use the native installation guide.');
      const { address } = await ports.openShell({ labels: argv ? codeToolShellLabels(id) : codeShellLabels(id), cwd: argv?home!:view.registration.root, ...(argv?{argv}: {}) }, submitted(view));
      return { thread_id: conversationShell(id, shellRegistration(view), address).thread_id };
    })());
  }

  function prepareShellEnd(id: string, binding: string): () => Promise<void> {
    const view = writableView(id);
    const shell = view.shells?.get(binding);
    if (shell === undefined) throw shellUnavailable();
    const { address } = shell;
    return () => track((async () => {
      check(view);
      let terminal: HcTerminal;
      try { terminal = await ports.terminal(address, herdr(view)); }
      catch { throw shellUnavailable(); }
      if (!isShell(view, shell, terminal)) throw shellUnavailable();
      check(view);
      const sameScope = submitted(view);
      if (terminal.state === 'live') {
        try { await ports.endShell(address, sameScope); }
        catch { /* Reconcile the exact terminal after a lost write receipt. */ }
        try {
          terminal = await ports.terminal(address, sameScope);
          if (!shellOwned(view, shell, terminal) || terminal.state !== 'finished') throw new Error('conversation_shell_end_unverified');
        } catch (error) {
          if (error instanceof HerdrCoreError && error.kind === 'not_found') return;
          throw error;
        }
      }
      // Ordinary shells use --rm. A retained tool has no running process now.
      // Explicit dismissal removes just its completed native terminal (never kills again).
      if (!shell.tool) return;
      try { await ports.dismissShell(address, sameScope); }
      catch { /* Reconcile once; never repeat an uncertain removal. */ }
      try {
        await ports.terminal(address, sameScope);
        throw new Error('conversation_shell_dismiss_unverified');
      } catch (error) {
        if (!(error instanceof HerdrCoreError && error.kind === 'not_found')) throw error;
      }
    })());
  }

  function prepare(id: string, binding: string, body?: string): () => Promise<void> {
    const view = current;
    const grant = view?.grant;
    const target = view?.displayed?.get(binding);
    if (!view || view.id !== id || !grant || !target) throw noAccess();
    try { check(view); }
    catch { void retire(view); throw noAccess(); }
    if (body !== undefined && target.seat.role !== 'orchestrator') throw feedbackNotAllowed();
    return () => track(act(view, grant, { binding, target }, body));
  }

  async function act(view: View, grant: Grant, displayed: DisplayedTarget, body?: string): Promise<void> {
    const { target, binding } = displayed;
    const worker = target.seat.role === 'worker';
    const targetGone = () => (worker ? workerPaneUnavailable() : noAccess());
    const address = target.hc_address;
    const isDisplayed = () => {
      const shown = view.displayed?.get(binding);
      return shown !== undefined && sameTarget(shown, target);
    };
    const verify = async () => {
      const fresh = await fetchRoster(view, grant);
      if (!isDisplayed() || !fresh.some(entry => sameTarget(entry, target))) throw targetGone();
    };
    try {
      check(view);
      if (!bound(target) || !address) throw targetGone();
      await verify();
      if (!await provenTerminal(view, target)) {
        check(view);
        throw targetGone();
      }
      await verify();
      check(view);
    } catch (error) {
      if (worker && error instanceof OperatorWriteRefusal && error.status === 409) throw error;
      void retire(view);
      throw noAccess();
    }
    // After submission a transport error is an unknown outcome. Leave the audit intent open.
    if (body === undefined) {
      const result = ports.app(['do', 'pane.focus', JSON.stringify({ terminal: address })], herdr(view));
      if ('error' in result || result.ok === false || ('terminal' in result && result.terminal !== address)) {
        throw new Error('focus_unconfirmed');
      }
      return;
    }
    const message_id = randomUUID();
    const response = await ports.request(env, grant.key, {
      op: 'conversation_feedback', expected_assignment_id: target.seat.assignment_id,
      expected_session_id: target.seat.session_id, message_id, body,
    });
    if (!response.ok && response.error === 'mail_recipient_relaunching') {
      throw new OperatorWriteRefusal(409, response.error,
        'The orchestrator is restarting. Your feedback was not sent.', 'Check the current orchestrator after the restart.');
    }
    if (!response.ok && ['mail_scope_denied', 'mail_assignment_not_current', 'mail_caller_unbound'].includes(response.error)) {
      void retire(view);
      throw noAccess();
    }
    if (!response.ok || !isRecord(response.result) || response.result.message_id !== message_id
      || (response.result.state !== 'queued' && response.result.state !== 'acknowledged' && response.result.state !== 'processed')) {
      throw new Error('feedback_unconfirmed');
    }
    try {
      check(view);
      if (!isDisplayed()) throw noAccess();
    } catch {
      void retire(view);
      throw new Error('feedback_unconfirmed');
    }
  }

  return {
    read: (id: string, mode: ReadMode, signal: AbortSignal) => track(read(id, mode, signal)),
    prepare, prepareShellOpen, prepareShellEnd,
    observe: (...args: Parameters<typeof observe>) => track(observe(...args)),
    dismiss: async (id: string) => {
      if (current && current.id !== id) throw noAccess();
      if (current) await retire(current);
    },
    close: async () => {
      closed = true;
      if (current) void retire(current);
      await Promise.allSettled(pending);
    },
  };
}
