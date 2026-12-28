import { randomUUID } from 'node:crypto';
import { repository } from '../../core/board/bbs/contract';
import { ORCHESTRATOR_THREAD_ID, sameMailboxSeatBinding } from '../../core/board/mailbox';
import { canonicalize } from '../../core/evidence/canonical-json';
import { decodeReaders } from '../../core/evidence/decode-readers';
import { isRecord } from '../../core/evidence/is-record';
import {
  buildOperatorConversation, CONVERSATION_ADVISORY_APPLICABILITIES, CONVERSATION_ADVISORY_DELIVERIES,
  CONVERSATION_ADVISORY_DISPOSITIONS, CONVERSATION_ADVISORY_KINDS, CONVERSATION_MAX_ADVISORIES, CONVERSATION_MAX_WORKERS,
  conversationBinding, conversationReport, conversationSeatRef, conversationThreadBytes, conversationThreadRef,
  isSafeAdvisoryPath, projectConversationAdvisoryPath, projectConversationAdvisoryText, projectConversationMessages,
  type ConversationAdvisoryItemV1, type ConversationAdvisoryMetricsV1, type ConversationReportRecord,
  type ConversationThreadV1, type OperatorConversationV1,
} from '../../core/operator/conversation';
import { mailboxClientRequestAsync } from '../board/mailbox-client';
import type { MailboxAssignmentTarget } from '../board/mailbox-store';
import { isSeatContext, readSupervisorKey } from '../board/supervisor-start';
import { requireHome } from '../repo-harness-home';
import { readRepoHarnessRegistryStrictSnapshot, registeredRootReadable } from '../repo-registry';
import { hcGetAsync, invokeHerdrApp } from '../terminal/herdr-core';
import { isHcAddress } from '../terminal/herdr-labels';
import { CONVERSATION_SESSION_READS, isConversationCheckout, readConversationSession } from './conversation-session';
import { OperatorWriteRefusal } from './write-run';

const MAX_GRANT_MS = 5 * 60_000;
const MAX_READ_MS = 20_000;
const noAccess = () => new OperatorWriteRefusal(403, 'conversation_access_ended',
  'The conversation is no longer current.', 'Open the current conversation.');
const unavailable = () => new OperatorWriteRefusal(503, 'conversation_unavailable',
  'The conversation is unavailable.', 'Check the local Supervisor and the registered repository.');
const d = decodeReaders(() => { throw unavailable(); });

interface Registration {
  readonly root: string;
  readonly generation: string;
}

function registration(env: NodeJS.ProcessEnv, id: string): Registration | null {
  const { repos, authorizationRevision } = readRepoHarnessRegistryStrictSnapshot({ env });
  const entry = repos.find(repo => repo.id === id);
  if (!entry || !registeredRootReadable(entry)) return null;
  return { root: entry.path, generation: canonicalize([authorizationRevision, entry.registeredAt, entry.accessMode]) };
}

export interface ConversationPorts {
  readonly registration: typeof registration;
  readonly supervisorKey: typeof readSupervisorKey;
  readonly request: typeof mailboxClientRequestAsync;
  readonly readSession: typeof readConversationSession;
  readonly terminal: typeof hcGetAsync;
  readonly app: typeof invokeHerdrApp;
}

const local: ConversationPorts = {
  registration, supervisorKey: readSupervisorKey, request: mailboxClientRequestAsync,
  readSession: readConversationSession, terminal: hcGetAsync, app: invokeHerdrApp,
};

interface Grant {
  readonly key: string;
  readonly expires_at: number;
  readonly repository_id: string;
}

export const CONVERSATION_READ_MODES = ['open', 'refresh'] as const;
type ReadMode = typeof CONVERSATION_READ_MODES[number];

interface View {
  readonly id: string;
  readonly registration: Registration;
  readonly nonce: string;
  readonly controller: AbortController;
  grant?: Grant;
  expiry?: ReturnType<typeof setTimeout>;
  reading: boolean;
  targets?: readonly Target[];
  displayed?: { readonly binding: string; readonly target: Target };
}

type Target = MailboxAssignmentTarget & {
  readonly host: NonNullable<MailboxAssignmentTarget['host']>;
  readonly seat: { readonly role: 'orchestrator' | 'worker' };
};

const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;
const ADVISORY_DIGEST = /^sha256:([0-9a-f]{64})$/u;
const ADVISORY_CONTROL = /[\x00-\x1f\x7f]/u;
const MAX_ADVISORY_MODEL_CHARS = 128;
const mailboxThread = (value: unknown) => d.match(value, /^[A-Za-z0-9._:-]{1,128}$/u, 'thread');
const requireString = (value: unknown): string => {
  if (typeof value !== 'string') throw unavailable();
  return value;
};

/** The public form of the worker reports of one repository. */
function decodeReports(value: unknown, operatorRepositoryId: string): ConversationReportRecord[] {
  const { reports } = d.obj(value, ['reports'], 'reports');
  return d.array(reports, 'reports').map(raw => {
    const row = d.obj(raw, ['message_id', 'thread_id', 'created_at'], 'report');
    return conversationReport(operatorRepositoryId, {
      message_id: d.match(row.message_id, /^\S+$/u, 'message'),
      thread_id: mailboxThread(row.thread_id),
      at: Date.parse(d.match(row.created_at, ISO_TIMESTAMP, 'created at')),
    });
  });
}

/** Strictly decode and sanitize the Supervisor `conversation_advisories` wire response. */
function decodeAdvisories(value: unknown, privateValues: readonly string[]): {
  readonly advisories: readonly ConversationAdvisoryItemV1[];
  readonly advisory_metrics: ConversationAdvisoryMetricsV1;
} {
  const payload = d.obj(value, ['advisories', 'metrics'], 'conversation advisories');
  const seenIds = new Set<string>();
  const parsedRows = d.array(payload.advisories, 'advisories').map<ConversationAdvisoryItemV1>(raw => {
    const row = d.obj(raw, [
      'advisory_id', 'observer_model', 'kind', 'path', 'content_digest',
      'invariant', 'trigger', 'observed', 'applicability', 'delivery', 'disposition', 'created_at',
    ], 'advisory');
    const advisory_id = d.match(row.advisory_id, /^[A-Za-z0-9._:-]{1,128}$/u, 'advisory id');
    if (seenIds.has(advisory_id)) throw unavailable();
    seenIds.add(advisory_id);
    const observerModel = requireString(row.observer_model);
    if (observerModel.trim() === '' || observerModel.length > MAX_ADVISORY_MODEL_CHARS || ADVISORY_CONTROL.test(observerModel)) {
      throw unavailable();
    }
    const path = requireString(row.path);
    if (!isSafeAdvisoryPath(path)) throw unavailable();
    const digest = d.match(row.content_digest, ADVISORY_DIGEST, 'content digest');
    const created_at = d.match(row.created_at, ISO_TIMESTAMP, 'created at');
    if (Number.isNaN(Date.parse(created_at))) throw unavailable();
    return {
      advisory_id,
      observer_model: projectConversationAdvisoryText(observerModel, MAX_ADVISORY_MODEL_CHARS, privateValues),
      kind: d.oneOf(row.kind, CONVERSATION_ADVISORY_KINDS, 'advisory kind'),
      path: projectConversationAdvisoryPath(path, privateValues),
      content_digest_short: digest.slice(7, 19),
      invariant: projectConversationAdvisoryText(requireString(row.invariant), 160, privateValues),
      trigger: projectConversationAdvisoryText(requireString(row.trigger), 200, privateValues),
      observed: projectConversationAdvisoryText(requireString(row.observed), 200, privateValues),
      applicability: d.oneOf(row.applicability, CONVERSATION_ADVISORY_APPLICABILITIES, 'advisory applicability'),
      delivery: d.oneOf(row.delivery, CONVERSATION_ADVISORY_DELIVERIES, 'advisory delivery'),
      disposition: d.oneOf(row.disposition, CONVERSATION_ADVISORY_DISPOSITIONS, 'advisory disposition'),
      created_at,
    };
  });
  // Keep the newest rows when the Supervisor returns more than the page cap, preserving original order and exact metrics.
  const advisories = parsedRows.length <= CONVERSATION_MAX_ADVISORIES
    ? parsedRows
    : parsedRows
      .map((item, index) => ({ item, index, at: Date.parse(item.created_at) }))
      .sort((a, b) => b.at - a.at || b.index - a.index)
      .slice(0, CONVERSATION_MAX_ADVISORIES)
      .sort((a, b) => a.index - b.index)
      .map(entry => entry.item);
  const metricsObj = d.obj(payload.metrics, [
    'total', 'emitted', 'acknowledged', 'accepted', 'superseded_before_delivery', 'expired_before_delivery',
  ], 'advisory metrics');
  const total = d.count(metricsObj.total, 'total');
  const advisory_metrics: ConversationAdvisoryMetricsV1 = {
    total,
    emitted: d.count(metricsObj.emitted, 'emitted'),
    acknowledged: d.count(metricsObj.acknowledged, 'acknowledged'),
    accepted: d.count(metricsObj.accepted, 'accepted'),
    superseded_before_delivery: d.count(metricsObj.superseded_before_delivery, 'superseded_before_delivery'),
    expired_before_delivery: d.count(metricsObj.expired_before_delivery, 'expired_before_delivery'),
  };
  return { advisories, advisory_metrics };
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
    view.targets = undefined;
    view.controller.abort();
    const grant = view.grant;
    view.grant = undefined;
    return grant ? revoke(grant.key) : Promise.resolve();
  }

  function check(view: View): void {
    if (closed || current !== view || view.controller.signal.aborted || isSeatContext(env)
      || (view.grant && view.grant.expires_at <= Date.now())) throw noAccess();
    const entry = ports.registration(env, view.id);
    if (!entry || entry.root !== view.registration.root || entry.generation !== view.registration.generation) throw noAccess();
  }

  async function acquire(view: View): Promise<Grant> {
    check(view);
    const supervisor = ports.supervisorKey(env);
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

  async function roster(view: View, grant: Grant): Promise<Target[]> {
    check(view);
    const response = await ports.request(env, grant.key, { op: 'conversation_roster' });
    check(view);
    if (!response.ok) throw noAccess();
    const fresh = decodeRoster(response.result, grant.repository_id);
    // A pane can disappear between polls while its assignment still exists in the Supervisor.
    // A view that opened on an empty roster pins the first non-empty one. Today a seat that registers or binds also
    // revokes the grant, so that view ends and a new open shows the seat.
    const pinned = view.targets;
    if (!pinned?.length) view.targets = fresh;
    else if (fresh.length !== pinned.length || fresh.some((t, i) => !sameTarget(t, pinned[i]!))) throw noAccess();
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

  /** The shadow advisory timeline and metrics of one worker assignment. */
  async function workerAdvisories(
    view: View,
    grant: Grant,
    { seat }: Target,
    privateValues: readonly string[],
  ): Promise<{
    readonly advisories: readonly ConversationAdvisoryItemV1[];
    readonly advisory_metrics: ConversationAdvisoryMetricsV1;
  }> {
    const response = await ports.request(env, grant.key, {
      op: 'conversation_advisories',
      repository_id: grant.repository_id,
      assignment_id: seat.assignment_id,
    });
    check(view);
    if (!response.ok) {
      if (['mail_scope_denied', 'mail_assignment_not_current', 'mail_caller_unbound'].includes(response.error)) {
        throw noAccess();
      }
      throw unavailable();
    }
    return decodeAdvisories(response.result, privateValues);
  }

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
      ...targets.flatMap(t => [t.seat.assignment_id, t.seat.session_id, t.native_session_id, t.hc_address]),
    ].filter((value): value is string => !!value);
    const threads: ConversationThreadV1[] = [];
    const readTarget = async (target: Target, isCurrent: () => Promise<boolean>): Promise<ConversationThreadV1> => {
      const { seat, host, hc_address } = target;
      const identity = {
        ...conversationThreadRef(view.id, seat.thread_id),
        binding: conversationBinding({
          repository_id: view.id, registration: canonicalize([view.registration.generation, view.nonce, target]),
          assignment_id: seat.assignment_id, session_id: seat.session_id,
        }),
        seat_ref: hc_address === null ? null : conversationSeatRef(view.id, hc_address),
        host: host === 'antigravity' ? 'agy' as const : host,
      };
      const session = bound(target) ? await ports.readSession({
        repositoryId: grant.repository_id, repoRoot: view.registration.root, target, signal, env, isCurrent,
      }) : null;
      const advisoryData = seat.role === 'worker'
        ? await workerAdvisories(view, grant, target, privateValues)
        : { advisories: [], advisory_metrics: null };
      if (!session || session.source === 'unavailable') return {
        ...identity, availability: { state: 'unavailable', reason: session ? 'source_unavailable' : 'session_unbound' },
        messages: [], source_truncated: false, omitted_messages: 0, activity: [], plan: null,
        ...advisoryData,
      };
      check(view);
      signal.throwIfAborted();
      if (session.source === 'log' && session.log.host !== identity.host) throw noAccess();
      const reports = seat.role === 'orchestrator' && session.source === 'log' ? await workerReports(view, grant, target) : [];
      return { ...identity, availability: { state: 'available', source: session.source },
        ...projectConversationMessages(session, privateValues, conversationThreadBytes(seat.role, workers), reports),
        ...advisoryData };
    };
    const batch = Math.min(options.max_concurrency, CONVERSATION_SESSION_READS);
    for (let i = 0; i < targets.length; i += batch) {
      threads.push(...await readConversationBatch(targets.slice(i, i + batch), signal, verify, readTarget));
    }
    const recipient = targets[index];
    const proven = recipient !== undefined && bound(recipient) && await provenTerminal(view, recipient);
    const result = buildOperatorConversation({
      repository_id: view.id, orchestrator: proven ? threads[index]! : null,
      workers: threads.filter((_, i) => i !== index),
    });
    check(view);
    view.displayed = result.orchestrator && recipient ? { binding: result.orchestrator.binding, target: recipient } : undefined;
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

  function prepare(id: string, binding: string, body?: string): () => Promise<void> {
    const view = current;
    const grant = view?.grant;
    const displayed = view?.displayed;
    if (!view || view.id !== id || !grant || !displayed || displayed.binding !== binding) throw noAccess();
    try { check(view); }
    catch { void retire(view); throw noAccess(); }
    return () => track(act(view, grant, displayed, body));
  }

  async function act(view: View, grant: Grant, displayed: NonNullable<View['displayed']>, body?: string): Promise<void> {
    const { target, binding } = displayed;
    const address = target.hc_address;
    if (!address) throw noAccess();
    const verify = async () => {
      await roster(view, grant);
      if (view.displayed?.binding !== binding) throw noAccess();
    };
    try {
      await verify();
      if (!await provenTerminal(view, target)) throw noAccess();
      await verify();
      check(view);
    } catch {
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
      if (view.displayed?.binding !== binding) throw noAccess();
    } catch {
      void retire(view);
      throw new Error('feedback_unconfirmed');
    }
  }

  return {
    read: (id: string, mode: ReadMode, signal: AbortSignal) => track(read(id, mode, signal)),
    prepare,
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
