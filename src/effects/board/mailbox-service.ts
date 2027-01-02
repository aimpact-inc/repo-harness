import { HC_MACHINE_NAME } from '../../core/terminal/herdr-machine-state';
import { projectFactoryHome, readFactoryPmCheckouts, readFactoryTerminals } from './factory-live';
import { previewLegacyPmCutover, attestLegacyPmCutover } from './pm-cutover';
import type { PmDispatchClaimProof } from '../../core/board/mailbox';
import { changeNotice, workerNoticeMessageId, workerNoticeMessagePrefix, type PmWorkerNotice, type PmWorkerNoticeReceipt } from '../../core/board/pm-worker-notice';
import { decodePmApprovalTarget, type PmApprovalOffer, type PmApprovalReceipt } from '../../core/board/pm-native-approval';
import { createPmApprovalRelay, type PmApprovalLive } from './pm-approval-relay';
import { decodePmUnknownDispositionTarget, decodePmStopTarget, type PmInputReceipt, type PmInputSettlement, type PmThreadView } from '../../core/board/pm-input-result';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { canonicalize } from '../../core/evidence/canonical-json';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { decodePmGoalInput, goalSourceMatchesProject } from '../../core/board/pm-goal-input';
import { LEGACY_PM_RECOVERY_PROMPT, decodePmChatMessage, decodePmNoteInput, type PmNoteInput, PM_CHAT_TEXT_MAX_CHARS } from '../../core/board/mailbox';
import { askQuestionMessageId, askQuestionSendActionId, isQuestionIdentifier, questionCard, questionFingerprint, questionAnswerMessageId, questionAnswerMessagePrefix, renderAskQuestionMailBody, renderLogicalQuestionAnswer,
  AskQuestionError, type AskQuestionV1, type LogicalQuestionAnswerReceipt, type LogicalQuestionDecision } from '../../core/board/attention-inbox/ask-question';
import { readAskQuestionStore, settleLogicalQuestion } from './attention-inbox/ask-question';
import { holdsSecret } from '../../core/security/secret-patterns';
import { observedPmWork } from '../../core/board/pm-work-observation';
import type { BoardV1 } from '../../core/board/board-contract';
import { createPmDisplayScopeReader, createPmWakeScopeReader, verifiedPmInputScope, type VerifiedPmInputScope } from './pm-input-scope';
import type { PmCanonicalWorkObservation } from '../../core/board/pm-work-observation';
import { decodeBbsContext, type BbsContextV1, type BbsCountsV1, type BbsError } from '../../core/board/bbs';
import { MAX_TAGS, operatorId } from '../../core/board/bbs/contract';
import { isMatchTag } from '../../core/board/bbs/tags';
import {
  acquireMailboxExecutionSlot,
  authorizeMailboxOperation,
  canReleaseMailboxExecutionSlot,
  canTransitionMailboxMessage,
  canTransitionMailboxWake,
  isMailboxMessageId,
  isMailboxNonSeatSender,
  MAILBOX_FEEDBACK_MAX_BYTES,
  MAILBOX_FEEDBACK_SENDER,
  MAILBOX_SUPERVISOR_SENDER,
  MESSAGE_STATES,
  nextMailboxActionState,
  ORCHESTRATOR_THREAD_ID,
  PURPOSES,
  ROLES,
  sameMailboxSeatBinding,
  type MailboxActionEvent,
  type MailboxActionState,
  type MailboxAssignment,
  type MailboxAssignmentRef,
  type MailboxAuthorizationError,
  type MailboxCallerBinding,
  type MailboxMessageState,
  type MailboxOperation,
  type MailboxSeatBinding,
  type MailboxSeatRole,
  type MailboxTurnEnd,
  type MailboxWakeState,
} from '../../core/board/mailbox';
import { type ExecutionSlotLease, type ExecutionSlotReader } from '../../core/board/seats-dispatch/execution-slots';
import {
  acquireExclusiveDirectoryLock,
  ExclusiveLockContentionError,
  type ExclusiveDirectoryLockHandle,
} from '../locking/exclusive-directory-lock';
import { isHcAddress } from '../terminal/herdr-labels';
import { repoHarnessHome } from '../repo-harness-home';
import { MailboxBbsAccess, type MailboxBbsPort } from './mailbox-bbs-access';
import { createConversationReader, recordBoundWorkerStart, type ConversationReader } from './mailbox-conversation';
import { mailboxServicePaths, type MailboxServicePaths } from './mailbox-paths';
import {
  MailboxStore,
  type InsertMessageInput,
  type MailboxActionRecord,
  type MailboxAssignmentTarget,
  type MailboxDeliverySnapshot,
  type MailboxMessageRecord,
  type MailboxPmMessageRecord,
  type MailboxReadMessageRecord,
  type MailboxWakeRecord,
  type MailboxWorkerThread,
  type PmInputRow,
  type PmInputScope,
} from './mailbox-store';
import {
  MAILBOX_WAKE_MESSAGE,
  wakeRetryDelayMs,
  type MailboxHost,
  type MailboxWakeMode,
  type MailboxWakeReason,
} from '../../core/board/mailbox-wake';
import {
  startMailboxWakeDispatcher,
  type MailboxDeliveryReader,
  type MailboxWakeDispatcher,
  type MailboxWakeDispatcherOptions,
} from './mailbox-wake-dispatcher';

export type { MailboxBbsPort, MailboxBbsRepository, MailboxBbsScope } from './mailbox-bbs-access';

const BBS_ERRORS = ['bbs_cursor_invalid', 'bbs_cursor_expired', 'bbs_not_ready'] as const satisfies readonly BbsError['code'][];

export type MailboxServiceErrorCode =
  | MailboxAuthorizationError
  | typeof BBS_ERRORS[number]
  | 'pm_project_unverified'
  | 'pm_input_conflict'
  | 'pm_input_private'
  | 'pm_input_disposition_refused'
  | 'pm_unknown_disposition_refused'
  | 'pm_cutover_refused'
  | 'pm_approval_refused'
  | 'pm_question_refused'
  | 'mail_request_invalid'
  | 'mail_message_id_invalid'
  | 'mail_thread_id_invalid'
  | 'mail_pm_route_unavailable'
  | 'mail_pm_question_unverified'
  | 'mail_pm_route_conflict'
  | 'mail_message_conflict'
  | 'mail_message_not_found'
  /** Nothing was stored. Send the same message ID again after the recipient's successor registers. */
  | 'mail_recipient_relaunching'
  | 'mail_state_transition_refused'
  | 'mail_wake_conflict'
  | 'mail_wake_not_found'
  | 'mail_wake_not_pending'
  | 'mail_assignment_not_current'
  | 'mail_slot_busy'
  | 'mail_slot_absent'
  | 'mail_slot_not_held'
  | 'mail_slot_release_unconfirmed'
  | 'mailbox_daemon_running'
  | 'machines_observation_unavailable'
  | 'mail_service_error';

export class MailboxServiceError extends Error {
  readonly code: MailboxServiceErrorCode;

  constructor(code: MailboxServiceErrorCode) {
    super(code);
    this.name = 'MailboxServiceError';
    this.code = code;
  }
}

function serviceErrorCode(error: unknown): MailboxServiceErrorCode {
  if (error instanceof MailboxServiceError) return error.code;
  if (error instanceof Error && 'code' in error) {
    const code = BBS_ERRORS.find(candidate => candidate === error.code);
    if (code) return code;
  }
  return 'mail_service_error';
}

export type BoardNoticeResult = { readonly status: 'sent' } | { readonly status: 'failed'; readonly reason: string; readonly detail: string };

export interface BoardNoticeIntent {
  readonly role: 'worker' | 'orchestrator';
  readonly thread_id?: string;
}

export interface StartedMailboxService<T extends MailboxBbsPort = MailboxBbsPort> {
  readonly paths: MailboxServicePaths;
  /** The producer handle lives only in the Supervisor process while the service owns the lock. */
  readonly bbsCache: T | null;
  /** Supervisor-internal observations only; no public socket accepts a source envelope. */
  hasPmNote(scope: PmInputScope, note: PmNoteInput): boolean;
  /** Fresh existing Board evidence can wake the single canonical source cycle, never enqueue work itself. */
  newPmWorkClaims(registrationId: string, repositoryId: string, repoRoot: string, board: BoardV1, signal: AbortSignal): Promise<readonly string[]>;
  acceptPmNote(registrationId: string, expected: PmInputScope, note: PmNoteInput, signal: AbortSignal): Promise<PmInputReceipt | null>;
  /** Explicit cutover action is in-process only; no CLI/RPC may manufacture a logical PM route. */
  activatePmInbox(registrationId: string, signal: AbortSignal): Promise<boolean>;
  holdPmApproval(row: PmInputRow, registrationId: string, offer: PmApprovalOffer, live: PmApprovalLive, signal: AbortSignal): Promise<PmApprovalReceipt | null>;
  readPmBbs(row: PmInputRow, registrationId: string, since: string | undefined, signal: AbortSignal): Promise<BbsContextV1 | null>;
  readPmMail(row: PmInputRow, registrationId: string, signal: AbortSignal): Promise<MailboxPmMessageRecord | null>;
  verifyPmDispatchClaims(row:PmInputRow,registrationId:string,proofs:readonly PmDispatchClaimProof[],signal:AbortSignal):Promise<boolean>;
  /** Current logical project-cycle facts; no native device or process control. */
  readonly pmSources: {
    workers(project:VerifiedPmInputScope):Promise<readonly MailboxSeatBinding[]>;
    verifyPrior(project:VerifiedPmInputScope,proofs:readonly PmDispatchClaimProof[]):Promise<boolean>;
    admit(project:VerifiedPmInputScope,observations:readonly PmCanonicalWorkObservation[]):boolean;
  };
  noticePmWorker(row:PmInputRow,registrationId:string,target:PmWorkerNotice,signal:AbortSignal):Promise<PmWorkerNoticeReceipt>;
  answerPmQuestion(row: PmInputRow, registrationId: string, decision: LogicalQuestionDecision, signal: AbortSignal): Promise<LogicalQuestionAnswerReceipt|null>;
  pendingPmInputHeads(): readonly Pick<PmInputScope, 'repository_id' | 'repo_key'>[];
  claimPmInput(registrationId: string, signal: AbortSignal, expected?: Pick<PmInputScope, 'repository_id' | 'repo_key'>): Promise<PmInputRow | null>;
  /** Owning executor only; a diagnostic, never a settlement or replay grant. */
  recordPmNativeCompletion(row: Readonly<PmInputRow>): boolean;
  pmStopRequested(row: PmInputRow): boolean;
  settlePmInput(scope: PmInputScope, requestId: string, attemptId: string, result: PmInputSettlement): boolean;
  readPmHistory(row: PmInputRow, registrationId: string, signal: AbortSignal): Promise<PmThreadView | null>;
  readonly readMachineReport?: MachineObservations['report'];
  verifyBbsContext(repositoryId: string, signal: AbortSignal): Promise<boolean>;
  readBbsCounts(repositoryId: string): BbsCountsV1 | null;
  /**
   * Queue a Board program notice for the one current orchestrator or worker assignment at this pane address.
   * `sent` proves the stored message, not its receipt; the dispatcher owns the wake and the receiver owns the ACK.
   */
  sendBoardNotice(repositoryId: string, terminal: string, text: string, intent: BoardNoticeIntent): BoardNoticeResult;
  /** Keep every worker at a pane so Board can reject ambiguity before it plans a route. */
  readWorkerThreads(repositoryId: string):
    | { readonly status: 'observed'; readonly threads: readonly MailboxWorkerThread[] }
    | { readonly status: 'unavailable'; readonly reason: string };
  /** The unreleased execution slots of one repository. A synchronous store read, so the Supervisor never calls its own socket. */
  readonly readExecutionSlots: ExecutionSlotReader;
  close(): Promise<void>;
}

const DAEMON_LOCK_WAIT_MS = 250;
const UNBOUND_CODE: MailboxServiceErrorCode = 'mail_caller_unbound';
const THREAD_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const INBOX_DEFAULT_LIMIT = 50;
const INBOX_MAX_LIMIT = 200;
/** The page of a conversation shows no more entries than this. */
const CONVERSATION_REPORTS_LIMIT = 200;
const WAKE_STATES: readonly (MailboxWakeState | 'closed')[] = ['pending', 'sent', 'held', 'unavailable', 'closed'];
const ACTION_EVENTS: readonly MailboxActionEvent[] = ['start', 'completed', 'unconfirmed', 'verified_completed', 'verified_not_run'];
const HOSTS: readonly MailboxHost[] = ['claude', 'codex', 'pi', 'antigravity'];
const WAKE_MODES: readonly MailboxWakeMode[] = ['native', 'herdr_fallback', 'unavailable'];
const WAKE_REASONS: readonly MailboxWakeReason[] = ['native_wake_open', 'wake_mode_unavailable', 'turn_end_unobservable'];
const WAKE_SUBMISSION_OUTCOMES = ['submitted', 'failed', 'unknown'] as const;
const WAKE_CHECK_OPS: ReadonlySet<string> = new Set([
  'register_assignment', 'bind_session', 'send', 'send_pm', 'pm_question_answer', 'conversation_feedback', 'acknowledge', 'supersede_message', 'process_message',
  'record_wake', 'transition_wake', 'acquire_slot', 'release_slot', 'report_wake_submission', 'report_wake_turn_end',
]);

function digestKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

function createBindingKey(): { readonly key: string; readonly digest: string } {
  const key = randomBytes(32).toString('base64url');
  return { key, digest: digestKey(key) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) throw new MailboxServiceError('mail_request_invalid');
  return value;
}

function messageIdField(record: Record<string, unknown>): string {
  const value = stringField(record, 'message_id');
  if (!isMailboxMessageId(value)) throw new MailboxServiceError('mail_message_id_invalid');
  return value;
}

function threadIdField(record: Record<string, unknown>, field: string): string {
  const value = stringField(record, field);
  if (!THREAD_ID_PATTERN.test(value)) throw new MailboxServiceError('mail_thread_id_invalid');
  return value;
}

function enumField<T extends string>(record: Record<string, unknown>, field: string, values: readonly T[]): T {
  const value = record[field];
  if (typeof value !== 'string' || !values.includes(value as T)) throw new MailboxServiceError('mail_request_invalid');
  return value as T;
}

function assertRoleThread(threadId: string, role: MailboxSeatRole): void {
  if ((role === 'orchestrator') !== (threadId === ORCHESTRATOR_THREAD_ID)) {
    throw new MailboxServiceError('mail_request_invalid');
  }
}

function optionalEnumField<T extends string>(record: Record<string, unknown>, field: string, values: readonly T[]): T | null {
  const value = record[field];
  if (value === undefined || value === null) return null;
  return enumField(record, field, values);
}

function optionalStringField(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0) throw new MailboxServiceError('mail_request_invalid');
  return value;
}

function recipientField(record: Record<string, unknown>): { repository_id: string; thread_id: string; role: MailboxSeatRole } {
  const value = record.recipient;
  if (!isRecord(value)) throw new MailboxServiceError('mail_request_invalid');
  const threadId = threadIdField(value, 'thread_id');
  const role = enumField(value, 'role', ROLES);
  assertRoleThread(threadId, role);
  return {
    repository_id: stringField(value, 'repository_id'),
    thread_id: threadId,
    role,
  };
}

function optionalCursor(record: Record<string, unknown>): number {
  const value = record.cursor;
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new MailboxServiceError('mail_request_invalid');
  }
  return value;
}

function optionalMessageState(record: Record<string, unknown>): MailboxMessageState | null {
  if (record.state === undefined) return null;
  return enumField(record, 'state', MESSAGE_STATES);
}

function assertExactFields(request: Record<string, unknown>, ...fields: string[]): void {
  if (Object.keys(request).some(key => key !== 'id' && key !== 'op' && !fields.includes(key))
    || (request.id !== undefined && !Number.isSafeInteger(request.id))) {
    throw new MailboxServiceError('mail_request_invalid');
  }
}

function writePrivateFile(path: string, content: Buffer): void {
  try {
    const existing = lstatSync(path);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('mailbox_private_file_invalid');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags, 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
}

function removeStaleSocket(path: string): void {
  try {
    const existing = lstatSync(path);
    if (existing.isDirectory()) throw new Error('mailbox_socket_path_invalid');
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function authorize(
  store: MailboxStore,
  binding: MailboxCallerBinding,
  operation: MailboxOperation,
  currentRecipientAssignment?: MailboxAssignment | null,
): MailboxAssignmentTarget | null {
  const target = binding.kind === 'seat'
    ? store.findActiveAssignmentTarget(binding.seat.repository_id, binding.seat.thread_id, binding.seat.role)
    : null;
  const error = authorizeMailboxOperation({
    binding,
    currentCallerAssignment: target?.seat,
    ...(currentRecipientAssignment !== undefined ? { currentRecipientAssignment } : {}),
  }, operation);
  if (error !== null) throw new MailboxServiceError(error);
  return target;
}

function requireCallerSeat(store: MailboxStore, binding: MailboxCallerBinding, recipient?: MailboxSeatBinding): MailboxSeatBinding {
  if (binding.kind !== 'seat') {
    authorize(store, binding, {
      kind: 'read',
      recipient: { repository_id: '', thread_id: '', role: 'worker', assignment_id: '' },
    });
    throw new MailboxServiceError('mail_scope_denied');
  }
  authorize(store, binding, { kind: 'read', recipient: recipient ?? binding.seat });
  return binding.seat;
}

function assignmentIsCurrent(store: MailboxStore, seat: MailboxSeatBinding): boolean {
  const current = store.findActiveAssignment(seat.repository_id, seat.thread_id, seat.role);
  return sameMailboxSeatBinding(seat, current);
}

function wakeHoldsSlot(store: MailboxStore, wake: MailboxWakeRecord): boolean {
  const slot = store.findSlot(wake.seat.assignment_id, wake.seat.session_id);
  if (slot === null) return false;
  return canReleaseMailboxExecutionSlot(slot, {
    wake_id: wake.wake_id,
    assignment_id: wake.seat.assignment_id,
    session_id: wake.seat.session_id,
  });
}

function registerAssignment(store: MailboxStore, access: MailboxBbsAccess, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  authorize(store, binding, { kind: 'manage_assignments' });
  const repositoryId = stringField(request, 'repository_id');
  const threadId = threadIdField(request, 'thread_id');
  const role = enumField(request, 'role', ROLES);
  assertRoleThread(threadId, role);
  if (role === 'orchestrator') throw new MailboxServiceError('mail_pm_route_conflict');
  const sessionId = request.session_id === undefined ? `launch:${randomUUID()}` : stringField(request, 'session_id');
  const host = optionalEnumField(request, 'host', HOSTS);
  const hcAddress = optionalStringField(request, 'hc_address');
  const nativeSessionId = optionalStringField(request, 'native_session_id')
    ?? (request.session_id !== undefined && !sessionId.startsWith('launch:') ? sessionId : null);
  const assignmentId = randomUUID();
  const bindingKey = createBindingKey();
  const assignment = store.registerAssignment({
    repository_id: repositoryId,
    thread_id: threadId,
    role,
    assignment_id: assignmentId,
    session_id: sessionId,
    host,
    native_session_id: nativeSessionId,
    hc_address: hcAddress,
    created_at: new Date().toISOString(),
  }, bindingKey.digest);
  if (role !== 'gatekeeper') access.revokeConversations(repositoryId);
  return { assignment, key: bindingKey.key };
}

async function bindSession(
  store: MailboxStore, access: MailboxBbsAccess, binding: MailboxCallerBinding, request: Record<string, unknown>, readTargets: ConversationReader, env: NodeJS.ProcessEnv,
) {
  const sessionId = stringField(request, 'session_id');
  const source = typeof request.source === 'string' ? request.source : '';
  const bindingSeat = requireCallerSeat(store, binding);
  const bound = store.findActiveTarget(bindingSeat.assignment_id, bindingSeat.session_id);
  if (bound === null) throw new MailboxServiceError('mail_caller_unbound');
  const current = bound.seat;
  const host = optionalEnumField(request, 'host', HOSTS);
  const hcAddress = optionalStringField(request, 'hc_address');
  const target = {
    ...(host === null ? {} : { host }),
    ...(hcAddress === null ? {} : { hc_address: hcAddress }),
  };
  const sameSession = current.session_id === sessionId;
  if (sameSession && (host === null || host === bound.host) && (hcAddress === null || hcAddress === bound.hc_address)) {
    // A resumed session can run in a new host process.
    await readTargets.bound(bound);
    return { assignment: current };
  }
  if (!sameSession && !current.session_id.startsWith('launch:') && source !== 'clear') return { assignment: current };
  const assignment = sameSession
    ? store.updateBindingTarget(current.assignment_id, target)
    : store.bindSession(current.assignment_id, sessionId, target);
  const rebound = store.findActiveTarget(assignment.assignment_id, assignment.session_id);
  if (rebound) {
    const observation = await readTargets.bound(rebound);
    if (!sameSession && (source === 'startup' || source === 'resume') && current.session_id.startsWith('launch:')) {
      try { recordBoundWorkerStart(store,bound,rebound,observation,env); }
      catch { /* Binding remains authoritative; unavailable telemetry is not a start. */ }
    }
  }
  if (current.role !== 'gatekeeper') access.revokeConversations(current.repository_id);
  return { assignment };
}

function queueExplicitMessage(store: MailboxStore, input: InsertMessageInput): MailboxMessageRecord {
  const stored = store.findMessage(input.message_id);
  if (store.messageRecipientKind(input.message_id) === 'pm_inbox') throw new MailboxServiceError('mail_message_conflict');
  if (!stored) return admitMessage(store, input);
  const { recipient, purpose } = input;
  // Feedback identifies one displayed session. A seat send addresses a logical thread across redispatch.
  if (stored.sender_assignment_id !== input.sender_assignment_id || stored.purpose !== purpose || stored.body !== input.body
    || stored.recipient.repository_id !== recipient.repository_id || stored.recipient.thread_id !== recipient.thread_id
    || stored.recipient.role !== recipient.role || (purpose === 'feedback'
      && (stored.recipient.assignment_id !== recipient.assignment_id || stored.recipient_session_id !== recipient.session_id))) {
    throw new MailboxServiceError('mail_message_conflict');
  }
  return stored;
}

/** All senders pass the same relaunch reservation before an insert. */
function admitMessage(store: MailboxStore, input: InsertMessageInput): MailboxMessageRecord {
  if (store.isRelaunchReserved(input.recipient.assignment_id)) throw new MailboxServiceError('mail_recipient_relaunching');
  return store.insertMessage(input);
}

/** One canonical decision can be redelivered only if the old native recipient never acknowledged it. */
export function queueLogicalQuestionAnswer(store:MailboxStore,question:AskQuestionV1): {delivery:LogicalQuestionAnswerReceipt['delivery'],inserted:boolean} {
  if(question.delivery!=='pm_inbox'||!question.answer)return {delivery:'pending',inserted:false};
  const body=renderLogicalQuestionAnswer(question);
  if(holdsSecret(body))return {delivery:'unknown',inserted:false};
  const prior=store.listWorkerDeliveryMessages(question.repository_id,question.thread_id,questionAnswerMessagePrefix(question.question_id));
  if(prior.some(message=>message.sender_assignment_id!==MAILBOX_SUPERVISOR_SENDER || message.purpose!=='report' || message.body!==body
    ||message.message_id!==questionAnswerMessageId(question.question_id,message.recipient.assignment_id)))return {delivery:'unknown',inserted:false};
  if(prior.some(message=>message.state==='acknowledged'||message.state==='processed'))return {delivery:'acknowledged',inserted:false};
  const recipient=store.findActiveAssignment(question.repository_id,question.thread_id,'worker');
  if(!recipient||store.isRelaunchReserved(recipient.assignment_id))return {delivery:'pending',inserted:false};
  const messageId=questionAnswerMessageId(question.question_id,recipient.assignment_id);
  const existing=prior.find(message=>message.message_id===messageId);
  if(existing)return {delivery:existing.state==='queued'?'queued':'unknown',inserted:false};
  // A non-answer row with the same stable ID is conflict, not idempotency.
  if(store.messageRecipientKind(messageId)!==null)return {delivery:'unknown',inserted:false};
  try {
    queueExplicitMessage(store,{message_id:messageId,sender_assignment_id:MAILBOX_SUPERVISOR_SENDER,sender_session_id:MAILBOX_SUPERVISOR_SENDER,
      recipient,purpose:'report',body,created_at:new Date().toISOString()});
    const stored=store.findMessage(messageId);
    return stored?.state==='queued'&&stored.body===body&&stored.recipient.assignment_id===recipient.assignment_id
      ?{delivery:'queued',inserted:true}:{delivery:'unknown',inserted:false};
  }catch{return {delivery:'unknown',inserted:false};}
}
function decisionField(value:unknown): LogicalQuestionDecision|null {
  if(!isRecord(value)||Object.keys(value).length!==1)return null;
  if(typeof value.choice_id==='string'&&value.choice_id.length>0&&value.choice_id.length<=128)return {choice_id:value.choice_id};
  if(typeof value.text==='string'&&value.text.trim().length>0&&value.text.length<=4000&&!holdsSecret(value.text))return {text:value.text};
  return null;
}
function settleQuestionDecision(store:MailboxStore,env:NodeJS.ProcessEnv,question:AskQuestionV1,source:'owner'|'pm',decision:LogicalQuestionDecision): LogicalQuestionAnswerReceipt|null {
  if(question.delivery!=='pm_inbox'||(source==='pm'&&question.boundary!=='ordinary'))return null;
  let result:ReturnType<typeof settleLogicalQuestion>;
  try {result=settleLogicalQuestion({env,repository_id:question.repository_id,question_id:question.question_id,
    expected_sha256:questionFingerprint(questionCard(question)),source,decision});}
  catch(error){if(error instanceof AskQuestionError&&['ask_card_choice_invalid','ask_card_out_of_scope','ask_question_invalid'].includes(error.code))return null;throw error;}
  if(!result)return null;
  const {delivery}=queueLogicalQuestionAnswer(store,result.question);
  return {outcome:result.outcome,card:questionCard(result.question),delivery};
}
export function answerOwnerLogicalQuestion(store:MailboxStore,env:NodeJS.ProcessEnv,repositoryId:string,questionId:string,expected:string,decision:LogicalQuestionDecision):LogicalQuestionAnswerReceipt|null {
  const question=readAskQuestionStore(env).store.questions.find(each=>each.question_id===questionId&&each.repository_id===repositoryId);
  if(!question||questionFingerprint(questionCard(question))!==expected)return null;
  const mail=store.findPmMessage(question.layers.message.message_id);
  if(!mail||mail.recipient.repository_id!==repositoryId||mail.sender_thread_id!==question.thread_id||mail.sender_role!=='worker'
    ||mail.purpose!=='report'||mail.question_id!==question.question_id||mail.body!==renderAskQuestionMailBody({...question,state:'open',answer:null}))return null;
  return settleQuestionDecision(store,env,question,'owner',decision);
}
export function answerPmMailQuestion(store:MailboxStore,env:NodeJS.ProcessEnv,mail:MailboxPmMessageRecord,decision:LogicalQuestionDecision): LogicalQuestionAnswerReceipt|null {
  if(mail.state!=='queued'||mail.purpose!=='report'||mail.sender_role!=='worker'||mail.question_id===null)return null;
  const stored=store.findPmMessage(mail.message_id);
  if(stored===null||canonicalize(stored)!==canonicalize(mail))return null;
  const question=readAskQuestionStore(env).store.questions.find(each=>each.delivery==='pm_inbox'&&each.repository_id===mail.recipient.repository_id
    &&each.thread_id===mail.sender_thread_id&&each.question_id===mail.question_id&&each.layers.message.message_id===mail.message_id
    &&renderAskQuestionMailBody({...each,state:'open',answer:null})===mail.body);
  if(!question||question.boundary!=='ordinary')return null;
  return settleQuestionDecision(store,env,question,'pm',decision);
}
/** The project/attempt is verified by the caller. The canonical report and exact bundle claims are read by the PM tool;
 * this single SQLite authority resolves the current logical worker and returns only its durable delivery receipt. */
export function queuePmWorkerNotice(store:MailboxStore,repositoryId:string,github:string,target:PmWorkerNotice):PmWorkerNoticeReceipt {
  const pending=(reason:string):PmWorkerNoticeReceipt=>({status:'pending',reason});
  const positive=(value:number)=>Number.isSafeInteger(value)&&value>0;
  if(![target.target_issue,target.changed_issue,target.lead_issue].every(positive)||!Array.isArray(target.claim_urls)||target.claim_urls.length<1
    ||target.claim_urls.length>40)return pending('Invalid worker source.');
  const prefix=`https://github.com/${github}/issues/`;
  const report=`${prefix}${target.changed_issue}#issuecomment-`;
  if(!target.report_url.startsWith(report)||!/^\d+$/u.test(target.report_url.slice(report.length)))return pending('Report does not belong to the current project.');
  const members=target.claim_urls.map(url=>{
    if(!url.startsWith(prefix))return null;
    const match=/^([1-9]\d*)#issuecomment-[1-9]\d*$/u.exec(url.slice(prefix.length));
    return match?Number(match[1]):null;
  });
  if(members.some(member=>member===null||!positive(member))||new Set(members).size!==members.length
    ||members[0]!==target.lead_issue||!members.includes(target.target_issue))return pending('Bundle claim evidence does not match the target.');
  const thread=`issue:${target.lead_issue}`;
  const body=changeNotice(target.target_issue,target.changed_issue,target.report_url);
  const prior=store.listWorkerDeliveryMessages(repositoryId,thread,workerNoticeMessagePrefix(target.report_url,target.target_issue));
  if(prior.some(message=>message.sender_assignment_id!==MAILBOX_SUPERVISOR_SENDER||message.purpose!=='report'||message.body!==body
    ||message.message_id!==workerNoticeMessageId(target.report_url,target.target_issue,message.recipient.assignment_id)))
    return {status:'unknown',reason:'An existing notice receipt conflicts with this report.'};
  const ack=prior.find(message=>message.state==='acknowledged'||message.state==='processed');
  if(ack)return {status:'acknowledged',message_id:ack.message_id,report_url:target.report_url};
  const recipient=store.findActiveAssignment(repositoryId,thread,'worker');
  if(!recipient||store.isRelaunchReserved(recipient.assignment_id))return pending('No current exact worker assignment.');
  const message_id=workerNoticeMessageId(target.report_url,target.target_issue,recipient.assignment_id);
  const existing=prior.find(message=>message.message_id===message_id);
  if(existing)return existing.state==='queued'?{status:'queued',message_id,report_url:target.report_url}:{status:'unknown',reason:'The exact worker notice state is unresolved.'};
  if(store.messageRecipientKind(message_id)!==null)return {status:'unknown',reason:'Notice identity conflicts with a different message.'};
  try {
    queueExplicitMessage(store,{message_id,sender_assignment_id:MAILBOX_SUPERVISOR_SENDER,sender_session_id:MAILBOX_SUPERVISOR_SENDER,
      recipient,purpose:'report',body,created_at:new Date().toISOString()});
    const stored=store.findMessage(message_id);
    return stored?.state==='queued'&&stored.body===body&&stored.recipient.assignment_id===recipient.assignment_id
      &&stored.recipient_session_id===recipient.session_id
      ?{status:'queued',message_id,report_url:target.report_url}:{status:'unknown',reason:'Worker mailbox insertion could not be verified.'};
  }catch{return {status:'unknown',reason:'Worker mailbox insertion could not be verified.'};}
}

/** Exact running attempt proof; cancellation and a changed PM identity never authorize delivery. */
export function queuePmWorkerNoticeForClaim(store:MailboxStore,scope:PmInputScope,row:PmInputRow,github:string,target:PmWorkerNotice):PmWorkerNoticeReceipt {
  if(row.attempt_id===null||scope.repository_id!==row.repository_id||scope.pm_id!==row.pm_id||scope.repo_key!==row.repo_key
    ||scope.config_revision!==row.config_revision||store.pmStopRequested(row)
    ||!store.readPmRunningThread(scope,row.request_id,row.attempt_id,row.payload_sha256))return {status:'pending',reason:'Current PM project or running attempt is not verified.'};
  return queuePmWorkerNotice(store,scope.repository_id,github,target);
}

export function sendMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxMessageRecord {
  const messageId = messageIdField(request);
  const recipient = recipientField(request);
  const purpose = enumField(request, 'purpose', PURPOSES);
  const body = stringField(request, 'body');
  const recipientAssignment = store.findActiveAssignment(recipient.repository_id, recipient.thread_id, recipient.role);
  const operation: MailboxOperation = {
    kind: 'send',
    recipient: recipientAssignment ?? { ...recipient, assignment_id: '' },
    purpose,
  };
  authorize(store, binding, operation, recipientAssignment);
  if (binding.kind !== 'seat' || recipientAssignment === null) throw new MailboxServiceError('mail_scope_denied');

  return queueExplicitMessage(store, {
    message_id: messageId,
    sender_assignment_id: binding.seat.assignment_id,
    sender_session_id: binding.seat.session_id,
    recipient: recipientAssignment,
    purpose,
    body,
    created_at: new Date().toISOString(),
  });
}

/** Same-project current seat may send to a stable logical PM inbox, never to a native address. */
export function sendPmMessage(store:MailboxStore,binding:MailboxCallerBinding,request:Record<string,unknown>,env:NodeJS.ProcessEnv=process.env):MailboxPmMessageRecord {
  assertExactFields(request,'repository_id','message_id','purpose','body','question_id');
  const repositoryId = stringField(request, 'repository_id');
  const messageId = messageIdField(request);
  const purpose = enumField(request, 'purpose', ['report','review_result'] as const);
  const body = stringField(request, 'body');
  authorize(store, binding, { kind: 'send_pm', repository_id: repositoryId, purpose });
  if (binding.kind !== 'seat') throw new MailboxServiceError('mail_scope_denied');
  if (holdsSecret(body)) throw new MailboxServiceError('pm_input_private');
  if (store.pmInbox(repositoryId) === null) throw new MailboxServiceError('mail_pm_route_unavailable');
  const questionId=request.question_id===undefined?null:request.question_id;
  if(questionId!==null){
    if(!isQuestionIdentifier(questionId)||purpose!=='report'||binding.seat.role!=='worker'||askQuestionMessageId(questionId)!==messageId)
      throw new MailboxServiceError('mail_request_invalid');
    // A lost reply to an existing exact admission is resolved by the immutable message, even if the question has since been answered.
    const prior=store.findPmMessage(messageId);
    if(prior===null){
      let question:AskQuestionV1|undefined;
      try{question=readAskQuestionStore(env).store.questions.find(each=>each.question_id===questionId);}
      catch{throw new MailboxServiceError('mail_pm_question_unverified');}
      const sends=question?.layers.actions.filter(action=>action.kind==='send_question')??[];
      if(!question||question.delivery!=='pm_inbox'||question.repository_id!==repositoryId||question.thread_id!==binding.seat.thread_id
        ||question.state!=='open'||question.layers.message.message_id!==messageId
        ||sends.length!==1||sends[0]?.action_id!==askQuestionSendActionId(questionId)||sends[0]?.state!=='running'
        ||renderAskQuestionMailBody(question)!==body)throw new MailboxServiceError('mail_pm_question_unverified');
    }
  }
  const message=store.insertPmMessage({message_id:messageId,sender:binding.seat,repository_id:repositoryId,purpose,body,question_id:questionId,
    created_at:new Date().toISOString()});
  if (message === null) throw new MailboxServiceError('mail_message_conflict');
  return message;
}

function refusedNotice(reason: string, detail: string): BoardNoticeResult {
  return { status: 'failed', reason, detail };
}

function queueBoardNotice(
  store: MailboxStore, repositoryId: string, terminal: string, text: string, intent: BoardNoticeIntent,
): BoardNoticeResult {
  if (repositoryId.length === 0 || terminal.length === 0 || text.length === 0) {
    return refusedNotice('mail_request_invalid', 'a notice needs a repository, a terminal and a text');
  }
  if (intent?.role !== 'worker' && intent?.role !== 'orchestrator') {
    return refusedNotice('mail_request_invalid', 'a notice needs a worker or orchestrator target');
  }
  const threadId = intent.role === 'orchestrator' && intent.thread_id === undefined ? ORCHESTRATOR_THREAD_ID : intent.thread_id;
  if (!threadId) return refusedNotice('mail_request_invalid', 'a worker notice needs its assigned thread');
  assertRoleThread(threadId, intent.role);
  // A pane can survive a change of repository or seat. Reject an ambiguous pane before matching the intended address.
  const assignments = store.listActiveTargetsAtAddress(terminal);
  if (assignments.length > 1) {
    return refusedNotice('mail_recipient_ambiguous', `terminal ${terminal} has multiple current mailbox assignments`);
  }
  const recipient = assignments[0]?.seat;
  if (recipient === undefined || recipient.repository_id !== repositoryId) {
    return refusedNotice('mail_recipient_unbound', `terminal ${terminal} has no current mailbox assignment in repository ${repositoryId}`);
  }
  authorize(store, { kind: 'supervisor' }, {
    kind: 'send_notice', repository_id: repositoryId,
    recipient: { repository_id: repositoryId, role: intent.role, thread_id: threadId, assignment_id: recipient.assignment_id },
  }, recipient);
  // The same text that still waits for its first wake is one delivery. After a submitted wake, a repeat is a new reminder.
  const waiting = store.listMessages(recipient.assignment_id, store.lastSubmittedWakeSeq(recipient.assignment_id) ?? 0, 'queued');
  if (waiting.some(message => message.sender_assignment_id === MAILBOX_SUPERVISOR_SENDER && message.body === text)) return { status: 'sent' };
  admitMessage(store, {
    message_id: `notice:${randomUUID()}`,
    sender_assignment_id: MAILBOX_SUPERVISOR_SENDER,
    sender_session_id: MAILBOX_SUPERVISOR_SENDER,
    recipient,
    purpose: 'report',
    body: text,
    created_at: new Date().toISOString(),
  });
  return { status: 'sent' };
}

function readMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxReadMessageRecord {
  const messageId = stringField(request, 'message_id');
  const message = store.findRecipientMessage(messageId);
  if (message === null) throw new MailboxServiceError('mail_message_not_found');
  authorize(store, binding, { kind: 'read', recipient: message.recipient });
  return message;
}

function acknowledgeMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxMessageRecord {
  const messageId = stringField(request, 'message_id');
  const message = store.findMessage(messageId);
  if (message === null) throw new MailboxServiceError('mail_message_not_found');
  authorize(store, binding, { kind: 'acknowledge', recipient: message.recipient });
  if (!canTransitionMailboxMessage(message.state, 'acknowledged')) {
    throw new MailboxServiceError('mail_state_transition_refused');
  }
  return store.setMessageState(messageId, 'acknowledged');
}

function listInbox(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  const cursor = optionalCursor(request);
  const rawLimit = request.limit;
  if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > INBOX_MAX_LIMIT)) {
    throw new MailboxServiceError('mail_request_invalid');
  }
  const limit = rawLimit === undefined ? INBOX_DEFAULT_LIMIT : rawLimit;
  const seat = requireCallerSeat(store, binding);
  return store.listInboxMessages(seat.assignment_id, cursor, limit);
}

function listMessages(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  const cursor = optionalCursor(request);
  const state = optionalMessageState(request);
  const seat = requireCallerSeat(store, binding);
  const messages = store.listMessages(seat.assignment_id, cursor, state);
  const last = messages[messages.length - 1];
  return { messages, cursor: last === undefined ? cursor : last.seq };
}

function messageSenderRef(store: MailboxStore, message: MailboxMessageRecord): MailboxAssignmentRef | null {
  if (isMailboxNonSeatSender(message.sender_assignment_id)) return null;
  const sender = store.findSeatByAssignmentId(message.sender_assignment_id);
  if (sender === null) throw new MailboxServiceError('mail_service_error');
  return {
    repository_id: sender.repository_id,
    thread_id: sender.thread_id,
    role: sender.role,
    assignment_id: sender.assignment_id,
  };
}

function supersedeMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxMessageRecord {
  const messageId = stringField(request, 'message_id');
  const message = store.findMessage(messageId);
  if (message === null) throw new MailboxServiceError('mail_message_not_found');
  authorize(store, binding, { kind: 'supersede_message', sender: messageSenderRef(store, message) });
  if (message.state === 'superseded') return message;
  if (!canTransitionMailboxMessage(message.state, 'superseded')) {
    throw new MailboxServiceError('mail_state_transition_refused');
  }
  return store.setMessageState(messageId, 'superseded');
}

function inspectMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  const messageId = stringField(request, 'message_id');
  const message = store.findMessage(messageId);
  // A sender must learn that its message never landed, so an unknown id is an answer and not a refusal.
  if (message === null) {
    if (store.messageRecipientKind(messageId) !== null) throw new MailboxServiceError('mail_scope_denied');
    return { exists: false, state: null };
  }
  authorize(store, binding, { kind: 'inspect_message', sender: messageSenderRef(store, message) });
  return { exists: true, state: message.state };
}

/** Exact logical question receipt; redispatch can observe its own thread, never the original sender's authority or body. */
export function inspectPmQuestion(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  assertExactFields(request,'repository_id','thread_id','message_id','body_sha256','question_id');
  const repositoryId = stringField(request, 'repository_id');
  const threadId = stringField(request, 'thread_id');
  const messageId = messageIdField(request);
  const bodyDigest = stringField(request, 'body_sha256');
  const questionId=request.question_id;
  if (!isQuestionIdentifier(questionId)||askQuestionMessageId(questionId)!==messageId||!/^[a-f0-9]{64}$/u.test(bodyDigest))
    throw new MailboxServiceError('mail_request_invalid');
  authorize(store, binding, { kind: 'send_pm', repository_id: repositoryId, purpose: 'report' });
  if (binding.kind !== 'seat' || binding.seat.role !== 'worker' || binding.seat.thread_id !== threadId)
    throw new MailboxServiceError('mail_scope_denied');
  const message = store.findPmMessage(messageId);
  if (message === null) {
    if (store.messageRecipientKind(messageId) !== null) throw new MailboxServiceError('mail_message_conflict');
    return { exists: false, state: null };
  }
  if (message.recipient.repository_id !== repositoryId || message.sender_role !== 'worker'
    || message.sender_thread_id !== threadId || message.purpose !== 'report')
    throw new MailboxServiceError('mail_scope_denied');
  if(message.question_id!==questionId||message.body===null||digestKey(message.body)!==bodyDigest)throw new MailboxServiceError('mail_message_conflict');
  return { exists: true, state: message.state };
}

function completeMessage(store: MailboxStore, message: MailboxMessageRecord): MailboxMessageRecord {
  if (!canTransitionMailboxMessage(message.state, 'processed')) {
    throw new MailboxServiceError('mail_state_transition_refused');
  }
  return store.setMessageState(message.message_id, 'processed');
}

function processMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  if (binding.kind === 'seat') return processOwnMessage(store, binding, request);
  authorize(store, binding, { kind: 'manage_delivery' });
  const message = store.findMessage(stringField(request, 'message_id'));
  if (message === null) throw new MailboxServiceError('mail_message_not_found');
  return completeMessage(store, message);
}

function processOwnMessage(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  assertExactFields(request, 'message_id');
  const message = store.findMessage(messageIdField(request));
  authorize(store, binding, { kind: 'process_own_message', recipient: message?.recipient ?? null });
  if (message === null) throw new MailboxServiceError('mail_scope_denied');
  const { message_id, state } = completeMessage(store, message);
  return { message_id, state };
}

function recordWake(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxWakeRecord {
  authorize(store, binding, { kind: 'manage_delivery' });
  const wakeId = stringField(request, 'wake_id');
  const messageId = stringField(request, 'message_id');
  const message = store.findMessage(messageId);
  if (message === null) throw new MailboxServiceError('mail_message_not_found');
  if (store.findWake(wakeId) !== null) throw new MailboxServiceError('mail_wake_conflict');
  const mode = optionalEnumField(request, 'mode', WAKE_MODES) ?? 'unavailable';
  const reason = optionalEnumField(request, 'reason', WAKE_REASONS)
    ?? (mode === 'unavailable' ? 'wake_mode_unavailable' : null);
  return store.insertWake({
    wake_id: wakeId,
    message_id: messageId,
    seq: message.seq,
    seat: {
      repository_id: message.recipient.repository_id,
      thread_id: message.recipient.thread_id,
      role: message.recipient.role,
      assignment_id: message.recipient.assignment_id,
      // Queued mail outlives an in-place session change, so a new wake goes to the session that is bound now.
      session_id: store.findActiveSeatByAssignmentId(message.recipient.assignment_id)?.session_id ?? message.recipient_session_id,
    },
    state: 'pending',
    mode,
    reason,
    submission: 'not_attempted',
    attempts: 0,
    retry_at: null,
    turn_base: null,
    created_at: new Date().toISOString(),
  });
}

function transitionWake(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxWakeRecord {
  authorize(store, binding, { kind: 'manage_delivery' });
  const wakeId = stringField(request, 'wake_id');
  const state = enumField(request, 'state', WAKE_STATES);
  const wake = store.findWake(wakeId);
  if (wake === null) throw new MailboxServiceError('mail_wake_not_found');
  if (state === 'closed') {
    if (wake.state === 'closed') return wake;
    if (wake.submission === 'not_attempted' || wake.submission === 'failed') {
      const slot = store.findSlotByWake(wake.wake_id);
      if (slot !== null) store.deleteSlot(slot.assignment_id, slot.session_id);
    }
    if (wake.retry_at !== null) store.setWakeRetry(wake.wake_id, wake.attempts, null);
    return store.setWakeState(wakeId, 'closed');
  }
  if (wake.state === 'closed' || !canTransitionMailboxWake(wake.state, state)) {
    throw new MailboxServiceError('mail_state_transition_refused');
  }
  if (state === 'sent') {
    if (!store.wakeIsQueued(wake)) throw new MailboxServiceError('mail_state_transition_refused');
    if (!wakeHoldsSlot(store, wake)) throw new MailboxServiceError('mail_slot_not_held');
    if (!assignmentIsCurrent(store, wake.seat)) throw new MailboxServiceError('mail_assignment_not_current');
  }
  return store.setWakeState(wakeId, state);
}

function actionEvent(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxActionRecord {
  authorize(store, binding, { kind: 'manage_delivery' });
  const actionId = stringField(request, 'action_id');
  const event = enumField(request, 'event', ACTION_EVENTS);
  const current: MailboxActionState = store.findAction(actionId)?.state ?? 'pending';
  const next = nextMailboxActionState(current, event);
  if (next === null) throw new MailboxServiceError('mail_state_transition_refused');
  return store.setActionState(actionId, next);
}

function acquireSlot(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  authorize(store, binding, { kind: 'manage_delivery' });
  const wakeId = stringField(request, 'wake_id');
  const wake = store.findWake(wakeId);
  if (wake === null) throw new MailboxServiceError('mail_wake_not_found');
  if (wake.state !== 'pending') throw new MailboxServiceError('mail_wake_not_pending');
  if (!assignmentIsCurrent(store, wake.seat)) throw new MailboxServiceError('mail_assignment_not_current');
  if (!store.wakeIsQueued(wake)) throw new MailboxServiceError('mail_state_transition_refused');
  const occupied = store.findSlot(wake.seat.assignment_id, wake.seat.session_id);
  const slot = acquireMailboxExecutionSlot(occupied, wake.seat, wakeId);
  if (slot === null) throw new MailboxServiceError('mail_slot_busy');
  store.writeSlot(slot);
  return slot;
}

function releaseSlot(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  authorize(store, binding, { kind: 'manage_delivery' });
  const wakeId = stringField(request, 'wake_id');
  const assignmentId = stringField(request, 'assignment_id');
  const sessionId = stringField(request, 'session_id');
  const slot = store.findSlotByWake(wakeId) ?? store.findSlot(assignmentId, sessionId);
  if (slot === null) throw new MailboxServiceError('mail_slot_absent');
  const confirmedEnd: MailboxTurnEnd = { wake_id: wakeId, assignment_id: assignmentId, session_id: sessionId };
  if (!canReleaseMailboxExecutionSlot(slot, confirmedEnd)) {
    throw new MailboxServiceError('mail_slot_release_unconfirmed');
  }
  store.deleteSlot(slot.assignment_id, slot.session_id);
  return { released: true };
}

function currentSeatTarget(store: MailboxStore, binding: MailboxCallerBinding) {
  const seat = requireCallerSeat(store, binding);
  const target = store.findActiveTarget(seat.assignment_id, seat.session_id);
  if (target === null) throw new MailboxServiceError('mail_caller_unbound');
  return target;
}

function claimWake(store: MailboxStore, binding: MailboxCallerBinding) {
  const target = currentSeatTarget(store, binding);
  if (target.host !== 'pi') return null;
  for (const wake of store.listWakes()) {
    if (wake.seat.assignment_id !== target.seat.assignment_id
      || wake.seat.session_id !== target.seat.session_id
      || wake.state !== 'pending'
      || wake.mode !== 'native') continue;
    if (wake.submission !== 'not_attempted' && wake.submission !== 'failed') continue;
    if (wake.retry_at !== null && wake.retry_at > Date.now()) continue;
    const batch = store.queuedSeatBatch(wake.seat.assignment_id);
    if (batch === null) continue;
    const current = batch.max_seq > wake.seq || wake.message_id !== batch.message_id
      ? store.setWakeBatch(wake.wake_id, batch.message_id, batch.max_seq)
      : wake;
    if (!store.wakeIsQueued(current)) continue;
    const slot = store.findSlotByWake(current.wake_id);
    if (slot === null || !canReleaseMailboxExecutionSlot(slot, {
      wake_id: current.wake_id, assignment_id: current.seat.assignment_id, session_id: current.seat.session_id,
    })) continue;
    store.setWakeRetry(current.wake_id, current.attempts + 1, null);
    store.setWakeSubmission(current.wake_id, 'submitting');
    return {
      wake_id: current.wake_id,
      message_id: current.message_id,
      text: MAILBOX_WAKE_MESSAGE,
      mode: current.mode,
      reason: current.reason,
    };
  }
  return null;
}

function reportWakeSubmission(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>): MailboxWakeRecord {
  const wakeId = stringField(request, 'wake_id');
  const outcome = enumField(request, 'outcome', WAKE_SUBMISSION_OUTCOMES);
  const target = currentSeatTarget(store, binding);
  const wake = store.findWake(wakeId);
  if (wake === null) throw new MailboxServiceError('mail_wake_not_found');
  if (wake.seat.assignment_id !== target.seat.assignment_id || wake.seat.session_id !== target.seat.session_id) {
    throw new MailboxServiceError('mail_scope_denied');
  }
  if (target.host !== 'pi') throw new MailboxServiceError('mail_scope_denied');
  const slot = store.findSlotByWake(wake.wake_id);
  if (slot === null || !canReleaseMailboxExecutionSlot(slot, {
    wake_id: wake.wake_id, assignment_id: wake.seat.assignment_id, session_id: wake.seat.session_id,
  })) throw new MailboxServiceError('mail_slot_not_held');
  if (outcome === 'submitted') {
    if (wake.state === 'pending') {
      if (!canTransitionMailboxWake(wake.state, 'sent')) throw new MailboxServiceError('mail_state_transition_refused');
      store.setWakeState(wake.wake_id, 'sent');
    } else if (wake.state !== 'sent') {
      throw new MailboxServiceError('mail_state_transition_refused');
    }
    if (wake.retry_at !== null) store.setWakeRetry(wake.wake_id, wake.attempts, null);
    return store.setWakeSubmission(wake.wake_id, 'submitted');
  }
  if (outcome === 'failed') {
    const attempts = Math.max(1, wake.attempts);
    if (wake.state === 'pending' && canTransitionMailboxWake(wake.state, 'held')) store.setWakeState(wake.wake_id, 'held');
    else if (wake.state !== 'held') throw new MailboxServiceError('mail_state_transition_refused');
    store.setWakeRetry(wake.wake_id, attempts, Date.now() + wakeRetryDelayMs(attempts));
    return store.setWakeSubmission(wake.wake_id, 'failed');
  }
  if (wake.retry_at !== null) store.setWakeRetry(wake.wake_id, wake.attempts, null);
  return store.setWakeSubmission(wake.wake_id, 'unknown');
}

function reportWakeTurnEnd(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  const wakeId = stringField(request, 'wake_id');
  const target = currentSeatTarget(store, binding);
  const wake = store.findWake(wakeId);
  if (wake === null) throw new MailboxServiceError('mail_wake_not_found');
  if (wake.seat.assignment_id !== target.seat.assignment_id || wake.seat.session_id !== target.seat.session_id) {
    throw new MailboxServiceError('mail_scope_denied');
  }
  if (wake.submission === 'not_attempted' || wake.submission === 'failed') {
    throw new MailboxServiceError('mail_state_transition_refused');
  }
  const slot = store.findSlotByWake(wake.wake_id);
  if (slot === null) return { released: false };
  if (!canReleaseMailboxExecutionSlot(slot, {
    wake_id: wake.wake_id, assignment_id: wake.seat.assignment_id, session_id: wake.seat.session_id,
  })) throw new MailboxServiceError('mail_slot_release_unconfirmed');
  if (wake.state === 'pending' && canTransitionMailboxWake(wake.state, 'sent')) store.setWakeState(wake.wake_id, 'sent');
  if (wake.retry_at !== null) store.setWakeRetry(wake.wake_id, wake.attempts, null);
  store.deleteSlot(slot.assignment_id, slot.session_id);
  return { released: true };
}

/** Each slot keeps the address of its own assignment: after a redispatch the replaced pane stays busy, not the new one. */
function repositorySlots(store: MailboxStore, repositoryId: string): readonly ExecutionSlotLease[] {
  return store.listSlots().filter(slot => slot.repository_id === repositoryId)
    .map(slot => ({ ...slot, hc_address: store.findTargetByAssignmentId(slot.assignment_id)?.hc_address ?? null }));
}

function listExecutionSlots(store: MailboxStore, binding: MailboxCallerBinding, request: Record<string, unknown>) {
  const repositoryId = stringField(request, 'repository_id');
  authorize(store, binding, { kind: 'read_execution_slots', repository_id: repositoryId });
  return { slots: repositorySlots(store, repositoryId) };
}

function readDelivery(store: MailboxStore, binding: MailboxCallerBinding): MailboxDeliverySnapshot {
  authorize(store, binding, { kind: 'manage_delivery' });
  return store.deliverySnapshot();
}

function callerAssignment(store: MailboxStore, binding: MailboxCallerBinding) {
  if (binding.kind !== 'seat') throw new MailboxServiceError('mail_scope_denied');
  const current = store.findActiveSeatByAssignmentId(binding.seat.assignment_id);
  if (current === null) throw new MailboxServiceError(UNBOUND_CODE);
  return { repository_id: current.repository_id, thread_id: current.thread_id, role: current.role };
}

type SocketBinding =
  | { readonly kind: 'supervisor' }
  | { readonly kind: 'desktop'; readonly digest: string }
  | { readonly kind: 'seat'; readonly seat: MailboxSeatBinding; readonly target: MailboxAssignmentTarget | null };

async function readBbs(
  store: MailboxStore, access: MailboxBbsAccess, binding: MailboxCallerBinding,
  kind: 'bbs_context' | 'bbs_match', request: Record<string, unknown>, signal: AbortSignal,
) {
  if (binding.kind !== 'seat') throw new MailboxServiceError('mail_scope_denied');
  const repositoryId = binding.seat.repository_id;
  authorize(store, binding, { kind, repository_id: repositoryId });
  assertExactFields(request, kind === 'bbs_context' ? 'since' : 'tags');
  const { since, tags } = request;
  if (since !== undefined && (typeof since !== 'string' || !since.length || since.length > 4096)) {
    throw new MailboxServiceError('mail_request_invalid');
  }
  if (kind === 'bbs_match' && (!Array.isArray(tags) || !tags.length || tags.length > MAX_TAGS || !tags.every(isMatchTag))) {
    throw new MailboxServiceError('mail_request_invalid');
  }
  const scope = await access.verifiedScope(signal, [repositoryId]);
  signal.throwIfAborted();
  authorize(store, binding, { kind, repository_id: repositoryId });
  const registration = scope.repositories.get(repositoryId);
  if (!registration) throw new MailboxServiceError('mail_scope_denied');
  const result = kind === 'bbs_context'
    ? access.port.context(repositoryId, since)
    : access.port.match(repositoryId, tags as string[]);
  const current = access.scope([repositoryId]);
  authorize(store, binding, { kind, repository_id: repositoryId });
  if (scope.authorizationRevision !== current.authorizationRevision || current.repositories.get(repositoryId) !== registration) {
    throw new MailboxServiceError('mail_scope_denied');
  }
  return result;
}

/** No socket operation accepts PM BBS authority: the existing host attempt supplies its row and verified project. */
export async function readClaimedPmBbs(
  store: MailboxStore, access: MailboxBbsAccess, project: VerifiedPmInputScope,
  row: PmInputRow, since: string | undefined, signal: AbortSignal, isClosed: () => boolean,
): Promise<BbsContextV1 | null> {
  const current = (scope: PmInputScope) => !isClosed() && !signal.aborted
    && store.isCurrentPmReadClaim(scope, row) && store.readPmMailboxRoute(scope).state === 'logical_active';
  try {
    if (since !== undefined && (typeof since !== 'string' || since.length === 0 || since.length > 4096)) return null;
    if (!await project.readObservationCurrent(current)) return null;
    // Bind the BBS observation to the exact operator registration, not only to a numeric id.
    const registration = await access.port.resolveConversation(project.registration_id, signal);
    if (!registration || registration.operator_repository_id !== project.registration_id
      || registration.repository_id !== row.repository_id) return null;
    const scope = await access.verifiedScope(signal, [row.repository_id]);
    const active = () => {
      const latest = access.scope([row.repository_id]);
      return scope.authorizationRevision === registration.authorizationRevision
        && scope.repositories.get(row.repository_id) === registration.registration_id
        && latest.authorizationRevision === scope.authorizationRevision
        && latest.repositories.get(row.repository_id) === registration.registration_id;
    };
    return await project.readObservationCurrent(checked => {
      if (!current(checked) || !active()) return null;
      const result = decodeBbsContext(access.port.context(row.repository_id, since));
      return result.repository_id === row.repository_id && current(checked) && active() ? result : null;
    });
  } catch { return null; }
}

/** The orchestrator session that the user saw. */
function expectedOrchestrator(request: Record<string, unknown>, repository_id: string): MailboxSeatBinding {
  return {
    repository_id, thread_id: ORCHESTRATOR_THREAD_ID, role: 'orchestrator',
    assignment_id: stringField(request, 'expected_assignment_id'),
    session_id: stringField(request, 'expected_session_id'),
  };
}

function feedbackFields(request: Record<string, unknown>, repository_id: string) {
  assertExactFields(request, 'message_id', 'body', 'expected_assignment_id', 'expected_session_id');
  const body = stringField(request, 'body');
  if (!body.trim() || body.includes('\0') || Buffer.byteLength(body) > MAILBOX_FEEDBACK_MAX_BYTES) {
    throw new MailboxServiceError('mail_request_invalid');
  }
  return { expected: expectedOrchestrator(request, repository_id), message_id: messageIdField(request), body };
}

async function conversationReports(
  store: MailboxStore, access: MailboxBbsAccess, digest: string, repository_id: string, request: Record<string, unknown>, signal: AbortSignal,
) {
  assertExactFields(request, 'expected_assignment_id', 'expected_session_id');
  const recipient = expectedOrchestrator(request, repository_id);
  if (!await access.verifiedGrantScope(digest, signal)) throw new MailboxServiceError(UNBOUND_CODE);
  authorize(store, { kind: 'conversation', repository_id }, { kind: 'conversation_reports', recipient },
    store.findActiveAssignment(repository_id, recipient.thread_id, recipient.role));
  return { reports: store.listWorkerReports(recipient, CONVERSATION_REPORTS_LIMIT) };
}

async function conversationRequest(
  store: MailboxStore, access: MailboxBbsAccess, digest: string, repository_id: string, request: Record<string, unknown>,
  signal: AbortSignal, readTargets: ConversationReader,
) {
  const { op } = request;
  if (op === 'conversation_observe') {
    assertExactFields(request, 'address', 'pid', 'role');
    const role = enumField(request, 'role', ['worker', 'orchestrator'] as const);
    const { address, pid } = request;
    if (typeof address !== 'string' || !isHcAddress(address) || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
      throw new MailboxServiceError('mail_request_invalid');
    }
    if (!await access.verifiedGrantScope(digest, signal)) throw new MailboxServiceError(UNBOUND_CODE);
    authorize(store, { kind: 'conversation', repository_id }, { kind: 'conversation_roster', repository_id });
    return { targets: readTargets.terminal(repository_id, address, pid, role) };
  }
  if (op === 'conversation_reports') return conversationReports(store, access, digest, repository_id, request, signal);
  if (op !== 'conversation_feedback' && op !== 'conversation_roster' && op !== 'revoke_conversation') {
    throw new MailboxServiceError('mail_scope_denied');
  }
  if (op !== 'conversation_feedback') assertExactFields(request);
  if (op === 'revoke_conversation') {
    access.revoke(digest);
    return null;
  }
  const feedback = op === 'conversation_feedback' ? feedbackFields(request, repository_id) : null;
  if (!await access.verifiedGrantScope(digest, signal)) throw new MailboxServiceError(UNBOUND_CODE);
  const targets = await readTargets(repository_id, feedback !== null, signal);
  signal.throwIfAborted();
  if (!await access.verifiedGrantScope(digest, signal)) throw new MailboxServiceError(UNBOUND_CODE);
  if (feedback && !targets.length) {
    access.revoke(digest);
    throw new MailboxServiceError('mail_assignment_not_current');
  }
  const binding = { kind: 'conversation', repository_id } as const;
  if (!feedback) {
    authorize(store, binding, { kind: 'conversation_roster', repository_id });
    return { targets };
  }
  const recipient = targets.find(target => target.seat.role === 'orchestrator')?.seat;
  if (!recipient) throw new MailboxServiceError('mail_assignment_not_current');
  authorize(store, binding, { kind: 'conversation_feedback', recipient: feedback.expected }, recipient);
  const { message_id, state } = queueExplicitMessage(store, {
    message_id: feedback.message_id,
    sender_assignment_id: MAILBOX_FEEDBACK_SENDER,
    sender_session_id: MAILBOX_FEEDBACK_SENDER,
    recipient, purpose: 'feedback', body: feedback.body, created_at: new Date().toISOString(),
  });
  return { message_id, state };
}

async function desktopRequest(
  store: MailboxStore, access: MailboxBbsAccess, digest: string, request: Record<string, unknown>,
  signal: AbortSignal, readTargets: ConversationReader, env: NodeJS.ProcessEnv,
) {
  const grant = access.grant(digest);
  if (!grant) throw new MailboxServiceError(UNBOUND_CODE);
  if (grant.kind === 'conversation') return conversationRequest(store, access, digest, grant.repository_id, request, signal, readTargets);
  if (request.op !== 'bbs_home' && request.op !== 'factory_home' && request.op !== 'revoke_bbs_home') throw new MailboxServiceError('mail_scope_denied');
  assertExactFields(request);
  if (request.op === 'revoke_bbs_home') {
    access.revoke(digest);
    return null;
  }
  const repository_ids = request.op === 'factory_home' ? access.grantScope(digest) : await access.verifiedGrantScope(digest, signal);
  if (!repository_ids) throw new MailboxServiceError(UNBOUND_CODE);
  for (const repository_id of repository_ids) {
    authorize(store, { kind: 'desktop', repository_ids }, { kind: 'read_projection', repository_id });
  }
  const source = request.op === 'factory_home' ? await readFactoryTerminals(env, signal) : null;
  signal.throwIfAborted();
  // Read only local Git coordinates first; a PM document is read only after the
  // same mandatory fresh BBS verification (including effective remotes).
  const checkouts = request.op === 'factory_home'
    ? await readFactoryPmCheckouts(access.port.home(repository_ids), env, signal) : null;
  if (checkouts !== null && !await access.verifiedGrantScope(digest, signal)) throw new MailboxServiceError(UNBOUND_CODE);
  const home = access.port.home(repository_ids);
  const reply = checkouts !== null ? { ...home, factory: projectFactoryHome(store, home, source, env, checkouts) } : home;
  if (!access.grantScope(digest)) throw new MailboxServiceError(UNBOUND_CODE);
  return reply;
}

function executeRequest(
  store: MailboxStore, access: MailboxBbsAccess, binding: SocketBinding, request: Record<string, unknown>, signal: AbortSignal,
  readTargets: ConversationReader, readExecutionSlots: ExecutionSlotReader, env: NodeJS.ProcessEnv, approvals: ReturnType<typeof createPmApprovalRelay>, legacyPmRestartQuiescent: ((id:string)=>boolean)|undefined,readLegacyPmHistoryEvidence:MailboxServiceOptions['readLegacyPmHistoryEvidence'],
  readPmDisplayScope: ReturnType<typeof createPmDisplayScopeReader>,
  machines: MachineObservations | undefined,
): unknown {
  // Some message handlers locate a record before authorizing its sender. A grant must never reach them.
  if (binding.kind === 'desktop') return desktopRequest(store, access, binding.digest, request, signal, readTargets, env);
  const op = request.op;
  if (typeof op !== 'string') throw new MailboxServiceError('mail_request_invalid');
  switch (op) {
    case 'machine_report':
    case 'machine_load': {
      // These are owner-local observations, not seat/desktop grant or project data.
      if (binding.kind !== 'supervisor') throw new MailboxServiceError('mail_scope_denied');
      assertExactFields(request, ...(op === 'machine_load' ? ['name'] : []));
      if (!machines) throw new MailboxServiceError('machines_observation_unavailable');
      if (op === 'machine_report') return machines.report();
      const name = stringField(request, 'name');
      if (!HC_MACHINE_NAME.test(name)) throw new MailboxServiceError('mail_request_invalid');
      return machines.load(name);
    }
    case 'pm_question_answer': {
      authorize(store,binding,{kind:'manage_pm_inputs'});
      assertExactFields(request,'registration_id','question_id','expected_sha256','decision');
      const registrationId=stringField(request,'registration_id'),questionId=stringField(request,'question_id');
      const expected=stringField(request,'expected_sha256'), decision=decisionField(request.decision);
      if(!decision||!/^[a-f0-9]{64}$/u.test(expected))throw new MailboxServiceError('mail_request_invalid');
      return (async()=>{
        const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
        if(!verified||verified.kind!=='github'||signal.aborted)throw new MailboxServiceError('pm_project_unverified');
        const output=verified.withCurrent(scope=>answerOwnerLogicalQuestion(store,env,scope.repository_id,questionId,expected,decision));
        if(!output)throw new MailboxServiceError('pm_question_refused');
        return output;
      })();
    }
    case 'pm_approval_read':
    case 'pm_approval_decide': {
      authorize(store,binding,{kind:'manage_pm_inputs'});
      assertExactFields(request,'registration_id',...(op==='pm_approval_read'?['relay_id']:['relay_id','attempt_id','native_seq','action_sha256','decision']));
      const registrationId=stringField(request,'registration_id');
      const target=op==='pm_approval_decide'?decodePmApprovalTarget({relay_id:request.relay_id,attempt_id:request.attempt_id,native_seq:request.native_seq,
        action_sha256:request.action_sha256,decision:request.decision}):null;
      const relayId=request.relay_id===undefined?null:parseOperatorRequestId(request.relay_id);
      if (op==='pm_approval_decide'&&!target || request.relay_id!==undefined&&!relayId) throw new MailboxServiceError('mail_request_invalid');
      return (async()=>{
        const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
        if(!verified||verified.kind!=='github'||signal.aborted)throw new MailboxServiceError('pm_project_unverified');
        if(target!==null){
          // Once CAS is admitted, socket disconnect does not replay or cancel the live native answer.
          const decision=verified.withCurrent(scope=>approvals.decide(scope,target));
          if(decision===null)throw new MailboxServiceError('pm_project_unverified');
          const receipt=await decision;
          if(!receipt)throw new MailboxServiceError('pm_approval_refused');
          return receipt;
        }
        const result=verified.withCurrent(scope=>({value:relayId===null?store.listPmApprovals(scope):store.readPmApproval(scope,relayId)}));
        if(!result)throw new MailboxServiceError('pm_project_unverified');
        return result.value;
      })();
    }
    case 'pm_cutover_preview':
    case 'pm_cutover_status':
    case 'pm_cutover_attest': {
      authorize(store,binding,{kind:'manage_pm_inputs'});
      assertExactFields(request,'registration_id',...(op==='pm_cutover_preview'?[]:['request_id','preview_sha256',...(op==='pm_cutover_attest'?['attest_exited_and_cleared']:[])]));
      const registrationId=stringField(request,'registration_id');
      const requestId=parseOperatorRequestId(request.request_id),digest=request.preview_sha256;
      if(op!=='pm_cutover_preview'&&(!requestId||typeof digest!=='string'||!/^sha256:[0-9a-f]{64}$/u.test(digest)
        ||op==='pm_cutover_attest'&&request.attest_exited_and_cleared!==true))throw new MailboxServiceError('mail_request_invalid');
      return (async()=>{
        const project=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
        if(!project||project.kind!=='github'||signal.aborted)throw new MailboxServiceError('pm_project_unverified');
        const context={store,project,env,quiescent:()=>legacyPmRestartQuiescent?.(project.scope.repository_id)===true,historyEvidence:()=>readLegacyPmHistoryEvidence?.(project,env)??null};
        if(op==='pm_cutover_preview'){
          const preview=previewLegacyPmCutover(context);
          if(!preview)throw new MailboxServiceError('pm_project_unverified');
          return preview;
        }
        if(op==='pm_cutover_status')return project.withCurrent(scope=>store.readPmCutover(scope,requestId!,digest as string));
        const receipt=attestLegacyPmCutover(context,requestId!,digest as string);
        if(!receipt)throw new MailboxServiceError('pm_cutover_refused');
        return receipt;
      })();
    }
    case 'pm_thread_view': {
      authorize(store, binding, { kind: 'manage_pm_inputs' });
      assertExactFields(request, 'registration_id', 'before_seq', 'include_approvals', 'pending_status');
      const registrationId = stringField(request, 'registration_id');
      const before = request.before_seq ?? null;
      let pending: {id:string;digest:string}|null=null;
      if(request.pending_status!==undefined){
        const raw=request.pending_status;
        if(request.include_approvals!==true||!isRecord(raw))throw new MailboxServiceError('mail_request_invalid');
        if(Object.keys(raw).sort().join()!=='expected_payload_sha256,request_id')throw new MailboxServiceError('mail_request_invalid');
        const id=parseOperatorRequestId(raw.request_id),digest=raw.expected_payload_sha256;
        if(!id||typeof digest!=='string'||!/^sha256:[0-9a-f]{64}$/u.test(digest))throw new MailboxServiceError('mail_request_invalid');
        pending={id,digest};
      }
      if (request.include_approvals !== undefined && request.include_approvals !== true
        || before !== null && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1)) {
        throw new MailboxServiceError('mail_request_invalid');
      }
      return (async () => {
        // Only the polling display uses asynchronous local identity rechecks.
        // The other path remains on the fresh, synchronous admission scope.
        const view = request.include_approvals === true
          ? await readPmDisplayScope(registrationId, signal, scope => ({
              thread: store.readPmThread(scope, before as number | null, registrationId),
              approvals: store.listPmApprovals(scope),
              ...(pending?{pending_receipt:store.readPmInput(scope,pending.id,pending.digest)}:{}),
            }))
          : await (async () => {
              const verified = await verifiedPmInputScope(registrationId, env, signal);
              if (!verified || signal.aborted) return null;
              return verified.withCurrent(scope => store.readPmThread(scope, before as number | null, verified.registration_id));
            })();
        if (view === null) throw new MailboxServiceError('pm_project_unverified');
        return view;
      })();
    }
    case 'pm_unknown_preview':
    case 'pm_unknown_status':
    case 'pm_unknown_dispose': {
      authorize(store,binding,{kind:'manage_pm_inputs'});
      const preview=op==='pm_unknown_preview';
      assertExactFields(request,'registration_id','target',...(preview?[]:['operation_id']));
      const registrationId=stringField(request,'registration_id');
      const stop=preview?decodePmStopTarget(request.target):null;
      const target=preview?null:decodePmUnknownDispositionTarget(request.target);
      const operationId=preview?null:parseOperatorRequestId(request.operation_id);
      if(preview?(!stop||stop.expected_attempt_id===null):(!target||!operationId))throw new MailboxServiceError('mail_request_invalid');
      return (async()=>{
        const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
        if(!verified||verified.kind!=='github'||signal.aborted)throw new MailboxServiceError('pm_project_unverified');
        const result=verified.withCurrent(scope=>{
          if(preview)return {value:store.previewPmUnknownDisposition(scope,verified.github,stop!)};
          if(op==='pm_unknown_dispose'&&!store.disposePmUnknown(scope,verified.github,operationId!,target!))throw new MailboxServiceError('pm_unknown_disposition_refused');
          const receipt=store.readExactPmUnknownDisposition(scope,verified.github,operationId!,target!);
          if(op==='pm_unknown_dispose'&&!receipt)throw new Error('pm_unknown_disposition_readback_failed');
          return {value:receipt};
        });
        if(!result)throw new MailboxServiceError('pm_project_unverified');
        return result.value;
      })();
    }
    case 'pm_input_stop': {
      authorize(store, binding, { kind: 'manage_pm_inputs' });
      assertExactFields(request, 'registration_id', 'target_request_id', 'expected_seq', 'expected_config_revision', 'expected_attempt_id');
      const registrationId = stringField(request, 'registration_id');
      const target = decodePmStopTarget({ target_request_id: request.target_request_id, expected_seq: request.expected_seq,
        expected_config_revision: request.expected_config_revision, expected_attempt_id: request.expected_attempt_id });
      if (!target) throw new MailboxServiceError('mail_request_invalid');
      return (async () => {
        let verified: Awaited<ReturnType<typeof verifiedPmInputScope>>;
        try { verified = await verifiedPmInputScope(registrationId, env, signal); }
        catch { throw new MailboxServiceError('pm_project_unverified'); }
        if (!verified || signal.aborted) throw new MailboxServiceError('pm_project_unverified');
        const result = verified.withCurrent(scope => ({ receipt: store.requestPmStop(scope, target) }));
        if (!result) throw new MailboxServiceError('pm_project_unverified');
        if (!result.receipt) throw new MailboxServiceError('pm_input_disposition_refused');
        return result.receipt;
      })();
    }
    case 'pm_input_accept':
    case 'pm_goal_accept':
    case 'pm_input_status':
    case 'pm_input_cancel_stale': {
      authorize(store, binding, { kind: 'manage_pm_inputs' });
      assertExactFields(request, 'registration_id', 'request_id', ...(op === 'pm_input_accept' ? ['text', 'quotes'] : op === 'pm_goal_accept' ? ['source','board_issue','report','goal_sha256'] : op === 'pm_input_cancel_stale' ? ['expected_seq', 'expected_config_revision'] : ['expected_payload_sha256']));
      const registrationId = stringField(request, 'registration_id');
      const requestId = parseOperatorRequestId(request.request_id);
      if (!requestId) throw new MailboxServiceError('mail_request_invalid');
      const expectedPayload = op === 'pm_input_status' ? request.expected_payload_sha256 : undefined;
      if (expectedPayload !== undefined && (typeof expectedPayload !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(expectedPayload))) {
        throw new MailboxServiceError('mail_request_invalid');
      }
      let cancellation: { seq: number; revision: string } | null = null;
      if (op === 'pm_input_cancel_stale') {
        if (typeof request.expected_seq !== 'number' || !Number.isSafeInteger(request.expected_seq) || request.expected_seq < 1
          || typeof request.expected_config_revision !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(request.expected_config_revision)) throw new MailboxServiceError('mail_request_invalid');
        cancellation = { seq: request.expected_seq, revision: request.expected_config_revision };
      }
      let payload: string | undefined;
      const goal = op === 'pm_goal_accept' ? decodePmGoalInput({ source: request.source, board_issue: request.board_issue,
        report: request.report, goal_sha256: request.goal_sha256 }) : null;
      if (op === 'pm_goal_accept') {
        if (goal === null) throw new MailboxServiceError('mail_request_invalid');
        payload = canonicalize(goal);
      }
      if (op === 'pm_input_accept') {
        let message: ReturnType<typeof decodePmChatMessage>;
        try { message = decodePmChatMessage({ text: request.text, quotes: request.quotes }); }
        catch { throw new MailboxServiceError('mail_request_invalid'); }
        if ([...message.text].length > PM_CHAT_TEXT_MAX_CHARS) throw new MailboxServiceError('mail_request_invalid');
        // The durable RH-owned input is not a filter on native conversation or tools.
        // Never persist known credentials or silently replace the accepted input.
        if (holdsSecret(message.text)) throw new MailboxServiceError('pm_input_private');
        payload = canonicalize(message);
      }
      return (async () => {
        let verified: Awaited<ReturnType<typeof verifiedPmInputScope>>;
        try { verified = await verifiedPmInputScope(registrationId, env, signal); }
        catch { throw new MailboxServiceError('pm_project_unverified'); }
        if (!verified || signal.aborted) throw new MailboxServiceError('pm_project_unverified');
        if (goal !== null && (verified.kind !== 'github' || !goalSourceMatchesProject(goal, verified.github))) throw new MailboxServiceError('pm_project_unverified');
        if (verified.kind === 'local' && op === 'pm_input_accept') {
          const message = decodePmChatMessage({ text: request.text, quotes: request.quotes });
          if (message.quotes.length !== 0 || message.text === LEGACY_PM_RECOVERY_PROMPT) throw new MailboxServiceError('mail_request_invalid');
        }
        // The owner route already established the canonical board write; the
        // executor independently rereads the exact source report and goal hash
        // before any assessment. This is not a typed owner instruction.
        // Distinguish an authorized status lookup with no receipt from failed admission.
        const current = verified.withCurrent(scope => ({
          receipt: cancellation ? store.cancelUnclaimedPmInput(scope, requestId, cancellation.seq, cancellation.revision)
            : payload === undefined ? store.readPmInput(scope, requestId, expectedPayload)
            : store.acceptPmInput(scope, requestId, payload, new Date().toISOString()),
        }));
        if (!current) throw new MailboxServiceError('pm_project_unverified');
        if (cancellation && !current.receipt) throw new MailboxServiceError('pm_input_disposition_refused');
        if (payload !== undefined && !current.receipt) throw new MailboxServiceError('pm_input_conflict');
        return current.receipt;
      })();
    }
    case 'grant_bbs_home':
    case 'grant_conversation': {
      authorize(store, binding, { kind: op });
      const { key, digest } = createBindingKey();
      let issue;
      if (op === 'grant_conversation') {
        assertExactFields(request, 'operator_repository_id');
        try { issue = access.issueConversation(digest, operatorId(request.operator_repository_id), signal); }
        catch { throw new MailboxServiceError('mail_request_invalid'); }
      } else {
        assertExactFields(request);
        issue = access.issueHome(digest, signal);
      }
      return issue.then(result => {
        if (result === null || !access.grant(digest)) throw new MailboxServiceError('mail_scope_denied');
        return { key, ...result };
      });
    }
    case 'bbs_home':
    case 'factory_home':
    case 'revoke_bbs_home':
    case 'conversation_observe':
    case 'conversation_roster':
    case 'conversation_feedback':
    case 'conversation_reports':
    case 'revoke_conversation':
      throw new MailboxServiceError('mail_scope_denied');
    case 'bbs_context':
    case 'bbs_match':
      return readBbs(store, access, binding, op, request, signal);
    case 'register_assignment':
      return registerAssignment(store, access, binding, request);
    case 'bind_session':
      return bindSession(store, access, binding, request, readTargets, env);
    case 'caller_assignment':
      return callerAssignment(store, binding);
    case 'send_pm':
      return sendPmMessage(store,binding,request,env);
    case 'send':
      return sendMessage(store, binding, request);
    case 'read':
      return readMessage(store, binding, request);
    case 'list_messages':
      return listMessages(store, binding, request);
    case 'list_inbox':
      return listInbox(store, binding, request);
    case 'acknowledge':
      return acknowledgeMessage(store, binding, request);
    case 'supersede_message':
      return supersedeMessage(store, binding, request);
    case 'inspect_pm_question':
      return inspectPmQuestion(store, binding, request);
    case 'inspect_message':
      return inspectMessage(store, binding, request);
    case 'process_message':
      return processMessage(store, binding, request);
    case 'record_wake':
      return recordWake(store, binding, request);
    case 'transition_wake':
      return transitionWake(store, binding, request);
    case 'action_event':
      return actionEvent(store, binding, request);
    case 'acquire_slot':
      return acquireSlot(store, binding, request);
    case 'release_slot':
      return releaseSlot(store, binding, request);
    case 'claim_wake':
      return claimWake(store, binding);
    case 'report_wake_submission':
      return reportWakeSubmission(store, binding, request);
    case 'report_wake_turn_end':
      return reportWakeTurnEnd(store, binding, request);
    case 'list_execution_slots':
      return listExecutionSlots(store, binding, request);
    case 'read_delivery':
      return readDelivery(store, binding);
    default:
      throw new MailboxServiceError('mail_request_invalid');
  }
}

function authenticate(
  store: MailboxStore,
  access: MailboxBbsAccess,
  supervisorDigest: string,
  key: string | null,
): SocketBinding | null {
  if (key === null || key.length === 0) return null;
  const digest = digestKey(key);
  if (digest === supervisorDigest) return { kind: 'supervisor' };
  if (access.grant(digest)) return { kind: 'desktop', digest };
  const seat = store.findActiveSeatByBindingDigest(digest);
  if (seat === null) return null;
  // bind_session can update a target without changing the assignment or the session on an open socket.
  const target = seat.role === 'orchestrator' ? store.findActiveTarget(seat.assignment_id, seat.session_id) : null;
  return { kind: 'seat', seat, target };
}

function attachConnection(
  socket: Socket,
  store: MailboxStore,
  access: MailboxBbsAccess,
  supervisorDigest: string,
  sockets: Set<Socket>,
  notify: (op: string, result: unknown) => void,
  { watchAttention,legacyPmRestartQuiescent,readLegacyPmHistoryEvidence }: Pick<MailboxServiceOptions, 'watchAttention' | 'legacyPmRestartQuiescent' | 'readLegacyPmHistoryEvidence'>,
  readExecutionSlots: ExecutionSlotReader,
  serviceClosing: AbortSignal,
  readTargets: ConversationReader,
  env: NodeJS.ProcessEnv,
  approvals: ReturnType<typeof createPmApprovalRelay>,
  readPmDisplayScope: ReturnType<typeof createPmDisplayScopeReader>,
  machines: MachineObservations | undefined,
): void {
  sockets.add(socket);
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  const disconnected = new AbortController();
  const signal = AbortSignal.any([disconnected.signal, serviceClosing]);
  let watching = false;
  socket.on('close', () => {
    sockets.delete(socket);
    disconnected.abort();
  });

  let session: SocketBinding | null = null;
  let buffer = '';

  const write = (value: unknown) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
  };
  const startWatch = (binding: SocketBinding, request: Readonly<Record<string, unknown>>) => {
    if (binding.kind !== 'supervisor') throw new MailboxServiceError('mail_scope_denied');
    if (watchAttention === undefined || watching) throw new MailboxServiceError('mail_request_invalid');
    watching = true;
    void (async () => watchAttention(request, signal, readExecutionSlots))().then(
      () => write({ id: request.id, ok: true, result: null }),
      (error: unknown) => write({ id: request.id, ok: false, error: serviceErrorCode(error) }),
    );
  };
  const rejectUnbound = () => {
    write({ ok: false, error: UNBOUND_CODE });
    socket.end();
  };

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        write({ ok: false, error: 'mail_request_invalid' });
        continue;
      }
      if (!isRecord(parsed)) {
        write({ ok: false, error: 'mail_request_invalid' });
        continue;
      }
      if (session === null) {
        if (parsed.op !== 'authenticate') {
          rejectUnbound();
          return;
        }
        const key = typeof parsed.key === 'string' ? parsed.key : null;
        try {
          session = authenticate(store, access, supervisorDigest, key);
        } catch {
          write({ ok: false, error: 'mail_service_error' });
          socket.end();
          return;
        }
        if (session === null) {
          rejectUnbound();
          return;
        }
        write({ ok: true });
        continue;
      }
      const id = Number.isSafeInteger(parsed.id) ? parsed.id : undefined;
      try {
        if (parsed.op === 'watch_attention') {
          startWatch(session, parsed);
          continue;
        }
        const result = executeRequest(store, access, session, parsed, signal, readTargets, readExecutionSlots, env, approvals,legacyPmRestartQuiescent,readLegacyPmHistoryEvidence,readPmDisplayScope,machines);
        if (result instanceof Promise) {
          void result.then(
            value => {
              notify(typeof parsed.op === 'string' ? parsed.op : '', value);
              write({ id, ok: true, result: value });
            },
            (error: unknown) => write({ id, ok: false, error: serviceErrorCode(error) }),
          );
          continue;
        }
        notify(typeof parsed.op === 'string' ? parsed.op : '', result);
        write({ id, ok: true, result });
      } catch (error) {
        write({ id, ok: false, error: serviceErrorCode(error) });
      }
    }
  });
}

export type SupersedeMailboxMessage = (messageId: string) => MailboxMessageRecord;

// Composition-supplied optional Operator read surface. Payloads are interpreted
// and validated by the Operator, never by the mailbox or its durable stores.
export interface MachineObservations {
  readonly report: () => Promise<unknown>;
  readonly load: (name: string) => Promise<unknown>;
}
export interface MailboxServiceOptions<T extends MailboxBbsPort = MailboxBbsPort> {
  readonly bbs?: MailboxBbsPort;
  readonly machineObservations?: MachineObservations;
  /** Advisory wake only after a durable PM request mutation has succeeded. */
  readonly onPmInputChanged?: (repositoryId: string) => void;
  readonly onPmSourceChanged?: () => void;
  /** Local restart runner includes its pre-reservation observation; absent is unknown. */
  readonly legacyPmRestartQuiescent?: (repositoryId:string)=>boolean;
  /** Existing Operator legacy-history reader, supplied only by the composition root. */
  readonly readLegacyPmHistoryEvidence?: (project:VerifiedPmInputScope,env:NodeJS.ProcessEnv)=>{state:'absent'|'present';digest:string}|null;
  /** The explicit read port skips cache creation. Otherwise the daemon supplies its cache factory. */
  readonly openBbsCache?: (input: {
    env: NodeJS.ProcessEnv;
    lock: Pick<ExclusiveDirectoryLockHandle, 'assertOwned'>;
    onRevoke: (repositoryId: string) => void;
  }) => T;
  readonly wake?: Omit<MailboxWakeDispatcherOptions, 'observeDelivery'>;
  /** Runs after each dispatcher check. `supersede` acts with the Supervisor binding. */
  readonly reconcileDelivery?: (delivery: MailboxDeliveryReader, supersede: SupersedeMailboxMessage) => void;
  /**
   * Runs one attention watch for a Supervisor connection until it settles. `signal` aborts when that connection closes
   * and at the start of the service close, which does not wait for the callback. The callback validates the request fields.
   */
  readonly watchAttention?: (
    request: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    readExecutionSlots: ExecutionSlotReader,
  ) => Promise<void>;
}

/** Board wake hints are observations only. The canonical source cycle separately
 * verifies and admits work; no write authority or native binding leaves here. */
export async function readPmWorkWakeClaims(
  store: MailboxStore, readScope: ReturnType<typeof createPmDisplayScopeReader>,
  registrationId: string, repositoryId: string, repoRoot: string, board: BoardV1,
  signal: AbortSignal, isClosed: () => boolean,
): Promise<readonly string[]> {
  if(isClosed()||signal.aborted)return [];
  return await readScope(registrationId,signal,(scope,project)=>{
    if(isClosed()||signal.aborted||project.github===null||scope.repository_id!==repositoryId||project.checkout!==repoRoot)return [];
    return store.readPmMailboxRoute(scope).state==='logical_active'?
      [...new Set(observedPmWork(repositoryId,project.github,board,store.listPmWorkerBindings(repositoryId)).flatMap(({worker,work})=>{
        const current=store.findActiveTarget(worker.seat.assignment_id,worker.seat.session_id);
        const claim=board.items.find(item=>item.number===work.issue)?.claim;
        return !store.hasPmWork(scope,work)&&!!current&&sameMailboxSeatBinding(current.seat,worker.seat)
          &&current.hc_address===worker.hc_address&&current.native_session_id===worker.native_session_id
          &&claim?.status==='active'&&claim.role==='writer'?[claim.url]:[];
      }))]:[];
  })??[];
}

export async function startMailboxService<T extends MailboxBbsPort = MailboxBbsPort>(
  env: NodeJS.ProcessEnv = process.env,
  options: MailboxServiceOptions<T> = {},
): Promise<StartedMailboxService<T>> {
  process.umask(0o077);
  const paths = mailboxServicePaths(env);
  const home = repoHarnessHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const canonicalHome = realpathSync(home);

  let lock: ExclusiveDirectoryLockHandle | null = null;
  let store: MailboxStore | null = null;
  let approvalRelay: ReturnType<typeof createPmApprovalRelay> | null = null;
  let server: Server | null = null;
  let dispatcher: MailboxWakeDispatcher | null = null;
  const sockets = new Set<Socket>();
  let bbsCache: T | null = null;
  let access: MailboxBbsAccess;
  let closed = false;
  const closing = new AbortController();
  let readExecutionSlots: ExecutionSlotReader;
  const readPmDisplayScope = createPmDisplayScopeReader(env);
  const machines = options.machineObservations;
  const readPmWakeScope = createPmWakeScopeReader(env);
  let nextPmRetention = 0;
  const retirePmConversation = (active: MailboxStore) => {
    if (Date.now() < nextPmRetention) return;
    nextPmRetention = Date.now() + 24 * 60 * 60 * 1000;
    try { active.retirePmConversation(); }
    catch { process.stderr.write('supervisor_pm_conversation_retention_unavailable\n'); }
  };

  try {
    try {
      lock = acquireExclusiveDirectoryLock(canonicalHome, 'mailbox/daemon.lock', {
        reclaimStaleEmptyDirectory: true,
        waitTimeoutMs: DAEMON_LOCK_WAIT_MS,
      });
    } catch (error) {
      if (error instanceof ExclusiveLockContentionError) throw new MailboxServiceError('mailbox_daemon_running');
      throw error;
    }

    mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
    chmodSync(paths.directory, 0o700);
    removeStaleSocket(paths.socketPath);

    store = new MailboxStore(paths.databasePath);
    chmodSync(paths.databasePath, 0o600);
    store.recoverPmInputs();
    retirePmConversation(store);
    approvalRelay = createPmApprovalRelay(store);

    if (!options.bbs && options.openBbsCache) {
      try {
        bbsCache = options.openBbsCache({
          env, lock: { assertOwned: lock.assertOwned }, onRevoke: id => access.revokeRepository(id),
        });
      } catch {
        // Keep the journal intact. Projection reads report bbs_not_ready while mail stays available.
        bbsCache = null;
      }
    }
    access = new MailboxBbsAccess(options.bbs ?? bbsCache);

    const supervisorKey = createBindingKey();
    writePrivateFile(paths.supervisorKeyPath, Buffer.from(`${supervisorKey.key}\n`, 'utf8'));

    const activeStore = store;
    const activeSockets = sockets;
    readExecutionSlots = (repositoryId) => {
      if (closed) return { status: 'unavailable', reason: 'mail_service_closed' };
      try {
        return { status: 'observed', slots: repositorySlots(activeStore, repositoryId) };
      } catch (error) {
        return { status: 'unavailable', reason: serviceErrorCode(error) };
      }
    };
    const readTargets = createConversationReader(activeStore, env);
    const activeServer = createServer((socket) => {
      attachConnection(socket, activeStore, access, supervisorKey.digest, activeSockets, (op, result) => {
        if (WAKE_CHECK_OPS.has(op)) dispatcher?.notify();
        if ((op==='register_assignment'||op==='bind_session')&&isRecord(result)&&isRecord(result.assignment)&&result.assignment.role==='worker')
          try{options.onPmSourceChanged?.();}catch{/* Durable assignment already committed. */}
        if (op==='pm_cutover_attest')try{options.onPmSourceChanged?.();}catch{/* durable */}
        if (op === 'send_pm' && isRecord(result) && isRecord(result.recipient) && typeof result.recipient.repository_id === 'string') {
          try { options.onPmInputChanged?.(result.recipient.repository_id); } catch { /* Logical mail is already durable. */ }
        }
        if ((op === 'pm_input_accept' || op === 'pm_goal_accept' || op === 'pm_input_cancel_stale' || op === 'pm_input_stop' || op==='pm_unknown_dispose' || op==='pm_cutover_attest') && isRecord(result) && typeof result.repository_id === 'string') {
          try { options.onPmInputChanged?.(result.repository_id); } catch { /* Committed receipt is still successful. */ }
        }
      }, options, readExecutionSlots, closing.signal, readTargets, env, approvalRelay!, readPmDisplayScope, machines);
    });
    server = activeServer;
    await new Promise<void>((resolve, reject) => {
      activeServer.once('error', reject);
      activeServer.listen(paths.socketPath, () => {
        activeServer.off('error', reject);
        resolve();
      });
    });
    activeServer.on('error', () => {});
    chmodSync(paths.socketPath, 0o600);
    dispatcher = startMailboxWakeDispatcher(activeStore, {
      ...(options.wake ?? {}),
      env: options.wake?.env ?? env,
      observeDelivery: delivery => {
        options.reconcileDelivery?.(delivery, messageId => {
          const message = supersedeMessage(activeStore, { kind: 'supervisor' }, { message_id: messageId });
          dispatcher?.notify();
          return message;
        });
        for(const question of readAskQuestionStore(env).store.questions){
          if(question.delivery!=='pm_inbox'||!question.answer)continue;
          const mail=activeStore.findPmMessage(question.layers.message.message_id);
          if(!mail||mail.recipient.repository_id!==question.repository_id||mail.sender_thread_id!==question.thread_id
            ||mail.sender_role!=='worker'||mail.purpose!=='report'||mail.question_id!==question.question_id||mail.body!==renderAskQuestionMailBody({...question,state:'open',answer:null}))continue;
          if(queueLogicalQuestionAnswer(activeStore,question).inserted)dispatcher?.notify();
        }
      },
    });
  } catch (error) {
    if (server !== null) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    dispatcher?.close();
    approvalRelay?.close();
    store?.close();
    lock?.release();
    throw error;
  }

  const openStore = store;
  const liveApprovals = approvalRelay!;
  return {
    paths,
    readMachineReport: machines?.report,
    get bbsCache() { return closed ? null : bbsCache; },
    hasPmNote(scope, note) { return closed || openStore.hasPmNote(scope, note); },
    newPmWorkClaims(registrationId,repositoryId,repoRoot,board,signal) {
      return readPmWorkWakeClaims(openStore,readPmWakeScope,registrationId,repositoryId,repoRoot,board,signal,()=>closed);
    },
    pmSources:{
      workers:async project=>closed||project.kind!=='github'?[]:await project.readObservationCurrent(scope=>!closed&&openStore.readPmMailboxRoute(scope).state==='logical_active'?openStore.listPmSourceWorkers(scope.repository_id):[])??[],
      verifyPrior:async(project,proofs)=>!closed&&project.kind==='github'&&await project.readObservationCurrent(scope=>!closed&&openStore.readPmMailboxRoute(scope).state==='logical_active'&&openStore.verifiedPriorPmDispatchClaims(scope,proofs))===true,
      admit:(project,observations)=>{
        const changed=!closed&&project.kind==='github'&&project.withCurrent(scope=>openStore.acceptPmCanonicalWork(scope,observations))===true;
        if(changed)try{options.onPmInputChanged?.(project.scope.repository_id);}catch{/* Durable observation already committed. */}
        return changed;
      },
    },
    async acceptPmNote(registrationId, expected, note, signal) {
      if (closed || signal.aborted || decodePmNoteInput(note) === null) return null;
      const verified = await verifiedPmInputScope(registrationId, env, signal);
      if (closed || signal.aborted || !verified || verified.kind !== 'github') return null;
      const receipt = verified.withCurrent(scope => scope.repository_id !== expected.repository_id || scope.pm_id !== expected.pm_id
        || scope.repo_key !== expected.repo_key || scope.config_revision !== expected.config_revision ? null
        : openStore.acceptPmCanonicalNote(scope,note,new Date().toISOString()));
      if (receipt) try { options.onPmInputChanged?.(receipt.repository_id); } catch { /* durable receipt already committed */ }
      return receipt;
    },
    async activatePmInbox(registrationId, signal) {
      if (closed || signal.aborted) return false;
      const verified = await verifiedPmInputScope(registrationId, env, signal);
      if (closed || signal.aborted || !verified || verified.kind !== 'github') return false;
      return verified.withCurrent(scope => {
        if(openStore.readPmMailboxRoute(scope).state==='logical_active')return true;
        const history=options.readLegacyPmHistoryEvidence?.(verified,env)??null;
        if(history===null)return false;
        return openStore.activatePmInbox(scope,new Date().toISOString(),history.state==='present');
      }) === true;
    },
    async holdPmApproval(row,registrationId,offer,live,signal) {
      if(closed||signal.aborted||row.attempt_id===null)return null;
      const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
      if(closed||signal.aborted||!verified||verified.kind!=='github'||!verified.brains.some(brain=>brain.harness===offer.harness&&brain.model===offer.model&&brain.approvals==='host'))return null;
      return verified.withCurrent(scope=>scope.repository_id!==row.repository_id||scope.pm_id!==row.pm_id||scope.repo_key!==row.repo_key||scope.config_revision!==row.config_revision
        ?null:liveApprovals.hold(row,offer,live,AbortSignal.any([signal,closing.signal])));
    },
    async verifyPmDispatchClaims(row,registrationId,proofs,signal) {
      if(closed||signal.aborted||row.attempt_id===null)return false;
      const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
      if(closed||signal.aborted||!verified||verified.kind!=='github')return false;
      return verified.withCurrent(scope=>openStore.verifiedPmDispatchClaims(scope,row,proofs))===true;
    },
    async noticePmWorker(row,registrationId,target,signal) {
      const pending={status:'pending' as const,reason:'Current PM project or running attempt is not verified.'};
      if(closed||signal.aborted||row.attempt_id===null)return pending;
      const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
      if(closed||signal.aborted||!verified||verified.kind!=='github')return pending;
      const result=verified.withCurrent(scope=>queuePmWorkerNoticeForClaim(openStore,scope,row,verified.github,target))??pending;
      if(result.status==='queued')dispatcher?.notify();
      return result;
    },
    async answerPmQuestion(row,registrationId,decision,signal) {
      if(closed||signal.aborted||row.attempt_id===null||!decisionField(decision))return null;
      const verified=await verifiedPmInputScope(registrationId,env,signal).catch(()=>null);
      if(closed||signal.aborted||!verified||verified.kind!=='github')return null;
      const result=verified.withCurrent(scope=>{
        if(scope.repository_id!==row.repository_id||scope.pm_id!==row.pm_id||scope.repo_key!==row.repo_key||scope.config_revision!==row.config_revision)return null;
        const mail=openStore.readPmMailForClaim(scope,row.request_id,row.attempt_id!,row.payload_sha256);
        return mail?answerPmMailQuestion(openStore,env,mail,decision):null;
      });
      if(result)dispatcher?.notify();
      return result;
    },
    async readPmBbs(row, registrationId, since, signal) {
      if (closed || signal.aborted || row.attempt_id === null) return null;
      const readSignal = AbortSignal.any([signal, closing.signal]);
      const verified = await verifiedPmInputScope(registrationId, env, readSignal);
      return verified?.kind === 'github' ? readClaimedPmBbs(openStore, access, verified, row, since, readSignal, () => closed) : null;
    },
    async readPmMail(row, registrationId, signal) {
      if (closed || signal.aborted || row.attempt_id === null) return null;
      const verified = await verifiedPmInputScope(registrationId, env, signal);
      if (closed || signal.aborted || verified?.kind !== 'github') return null;
      return verified.withCurrent(scope => scope.repository_id !== row.repository_id || scope.pm_id !== row.pm_id
        || scope.repo_key !== row.repo_key || scope.config_revision !== row.config_revision ? null
        : openStore.readPmMailForClaim(scope, row.request_id, row.attempt_id!, row.payload_sha256));
    },
    pendingPmInputHeads() { if (closed) return []; retirePmConversation(openStore); return openStore.pendingPmInputHeads(); },
    async claimPmInput(registrationId, signal, expected) {
      if (closed) return null;
      const verified = await verifiedPmInputScope(registrationId, env, signal);
      if (closed || signal.aborted || !verified) return null;
      return verified.withCurrent(scope => expected && (scope.repository_id !== expected.repository_id || scope.repo_key !== expected.repo_key)
        ? null : openStore.claimPmInput(scope, randomUUID()));
    },
    recordPmNativeCompletion(row) { return !closed && openStore.recordPmNativeCompletion(row); },
    pmStopRequested(row) { return !closed && openStore.pmStopRequested(row); },
    settlePmInput(scope, requestId, attemptId, result) {
      const settled = !closed && openStore.settlePmInput(scope, requestId, attemptId, result);
      if (settled && result.state === 'completed') {
        dispatcher?.notify();
        if(result.effects.kind==='resolved')try{options.onPmSourceChanged?.();}catch{/* Durable completion already committed. */}
      }
      return settled;
    },
    async readPmHistory(row, registrationId, signal) {
      if (closed || signal.aborted || row.attempt_id === null) return null;
      const verified = await verifiedPmInputScope(registrationId, env, signal);
      if (closed || signal.aborted || !verified) return null;
      return verified.withCurrent(scope => scope.repository_id !== row.repository_id || scope.pm_id !== row.pm_id
        || scope.repo_key !== row.repo_key || scope.config_revision !== row.config_revision ? null
        : openStore.readPmRunningThread(scope, row.request_id, row.attempt_id!, row.payload_sha256));
    },
    async verifyBbsContext(repositoryId, signal) {
      if (closed || !bbsCache) return false;
      const scope = await access.verifiedScope(signal, [repositoryId]);
      return !closed && !signal.aborted && scope.repositories.has(repositoryId);
    },
    readBbsCounts(repositoryId) {
      if (closed) return null;
      try {
        return openStore.readBbsCounts(repositoryId);
      } catch {
        return null;
      }
    },
    sendBoardNotice(repositoryId, terminal, text, intent) {
      if (closed) return refusedNotice('mail_service_closed', 'the mailbox service is closed');
      try {
        if (intent.role === 'orchestrator' && openStore.pmInbox(repositoryId) !== null) return refusedNotice('mail_pm_route_conflict', 'the project uses the logical PM inbox');
        const result = queueBoardNotice(openStore, repositoryId, terminal, text, intent);
        if (result.status === 'sent') dispatcher?.notify();
        return result;
      } catch (error) {
        return refusedNotice(serviceErrorCode(error), `the mailbox did not store the notice for terminal ${terminal}`);
      }
    },
    readWorkerThreads(repositoryId) {
      if (closed) return { status: 'unavailable', reason: 'mail_service_closed' };
      try {
        return { status: 'observed', threads: openStore.listWorkerThreads(repositoryId) };
      } catch (error) {
        return { status: 'unavailable', reason: serviceErrorCode(error) };
      }
    },
    readExecutionSlots,
    async close() {
      if (closed) return;
      closed = true;
      access.close();
      // A socket close event can follow the resolved close, so the watches end here.
      closing.abort();
      liveApprovals.close();
      dispatcher?.close();
      for (const socket of sockets) socket.destroy();
      if (server !== null) {
        const activeServer = server;
        await new Promise<void>(resolve => activeServer.close(() => resolve()));
      }
      store?.close();
      try {
        unlinkSync(paths.socketPath);
      } catch {
        // A missing socket is already closed.
      }
      lock?.release();
    },
  };
}
