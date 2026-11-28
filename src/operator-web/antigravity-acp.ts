import { useCallback, useEffect, useRef, useState } from 'react';
import {
  OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH,
  decodeAntigravityAcpInstallResponse,
  decodeAntigravityAcpLoginResponse,
  decodeAntigravityAcpPermissionsResponse,
  decodeAntigravityAcpStatus,
  type AntigravityAcpInstallResponse,
  type AntigravityAcpLoginResponse,
  type AntigravityAcpPermissionMode,
  type AntigravityAcpPermissionsResponse,
  type AntigravityAcpStatusV1,
} from '../core/operator/antigravity-acp';
import { readJson } from './json-read';
import { postOperatorWrite, type OperatorWriteAnswer } from './operator-write';

type ReadError = 'unreachable' | 'unavailable' | 'invalid';
type StatusRead = { readonly state: 'ok'; readonly status: AntigravityAcpStatusV1 }
  | { readonly state: ReadError };
export type AntigravityAcpReader = (signal: AbortSignal) => Promise<StatusRead>;

export const fetchAntigravityAcpStatus: AntigravityAcpReader = async signal => {
  const answer = await readJson(OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH, signal);
  if (answer.state === 'unreachable') return answer;
  if (!answer.ok) return { state: 'unavailable' };
  try {
    return { state: 'ok', status: decodeAntigravityAcpStatus(answer.body) };
  } catch {
    return { state: 'invalid' };
  }
};

type WriteRequest = { readonly request_id: string };
type PermissionsRequest = WriteRequest & { readonly mode: AntigravityAcpPermissionMode };
type LoginRequest = WriteRequest & { readonly space?: string };

export interface AntigravityAcpWriter {
  readonly install: (request: WriteRequest) => Promise<OperatorWriteAnswer<AntigravityAcpInstallResponse>>;
  readonly permissions: (request: PermissionsRequest) => Promise<OperatorWriteAnswer<AntigravityAcpPermissionsResponse>>;
  readonly login: (request: LoginRequest) => Promise<OperatorWriteAnswer<AntigravityAcpLoginResponse>>;
}

export const postAntigravityAcpInstall: AntigravityAcpWriter['install'] = request =>
  postOperatorWrite(`${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/install`, request, decodeAntigravityAcpInstallResponse);
export const postAntigravityAcpPermissions: AntigravityAcpWriter['permissions'] = request =>
  postOperatorWrite(`${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/permissions`, request, decodeAntigravityAcpPermissionsResponse);
export const postAntigravityAcpLogin: AntigravityAcpWriter['login'] = request =>
  postOperatorWrite(`${OPERATOR_SETTINGS_ANTIGRAVITY_ACP_PATH}/login`, request, decodeAntigravityAcpLoginResponse);

export const antigravityAcpWriter: AntigravityAcpWriter = {
  install: postAntigravityAcpInstall,
  permissions: postAntigravityAcpPermissions,
  login: postAntigravityAcpLogin,
};

type Action = { readonly operation: 'install' | 'login' }
  | { readonly operation: 'permissions'; readonly mode: AntigravityAcpPermissionMode };
type ActionAnswer = OperatorWriteAnswer<AntigravityAcpInstallResponse | AntigravityAcpPermissionsResponse | AntigravityAcpLoginResponse>;
const RETRY_SAME_REQUEST = new Set(['busy', 'audit_unavailable', 'body_timeout', 'reconcile_required']);

export function useAntigravityAcp(read: AntigravityAcpReader, write: AntigravityAcpWriter, generation: number, enabled: boolean) {
  const [status, setStatus] = useState<AntigravityAcpStatusV1 | null>(null);
  const [readError, setReadError] = useState<ReadError | null>(null);
  const [reading, setReading] = useState(true);
  const [refreshCount, refresh] = useState(0);
  const [writeState, setWriteState] = useState<{ operation: Action['operation']; answer: ActionAnswer | null } | null>(null);
  const activeRead = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const permissionRequestIds = useRef(new Map<string, string>());
  const installAndLoginRequestIds = useRef(new Map<string, string>());
  const recheck = useCallback(() => refresh(count => count + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    activeRead.current = controller;
    setReading(true);
    void read(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.state === 'ok') setStatus(result.status);
      setReadError(result.state === 'ok' ? null : result.state);
      setReading(false);
    }, () => {
      if (controller.signal.aborted) return;
      setReadError('unreachable');
      setReading(false);
    });
    return () => controller.abort();
  }, [read, generation, refreshCount, enabled]);

  const reloadRequired = writeState?.answer?.state === 'reload_required';
  async function submit(action: Action): Promise<boolean> {
    if (writing.current || reloadRequired) return false;
    writing.current = true;
    const { operation } = action;
    const pendingIds = operation === 'permissions' ? permissionRequestIds.current : installAndLoginRequestIds.current;
    const key = operation === 'permissions' ? action.mode : operation;
    const request_id = pendingIds.get(key) ?? crypto.randomUUID();
    pendingIds.set(key, request_id);
    setWriteState({ operation, answer: null });
    let answer: ActionAnswer;
    try {
      answer = await (operation === 'permissions' ? write.permissions({ request_id, mode: action.mode }) : write[operation]({ request_id }));
    } catch {
      answer = { state: 'unreachable' };
    }
    writing.current = false;
    if (answer.state === 'refused') {
      const { code, message, next_action } = answer.error;
      answer = { ...answer, error: { code, message, next_action } };
    }
    // Keep the ID when the service could have acted or explicitly asks for the same ID.
    const keepId = answer.state === 'unreachable' || answer.state === 'unreadable'
      || (answer.state === 'refused' && RETRY_SAME_REQUEST.has(answer.error.code));
    // A successful permission save supersedes every earlier pending choice.
    if (operation === 'permissions' && answer.state === 'ok') pendingIds.clear();
    else if (!keepId) pendingIds.delete(key);
    setWriteState({ operation, answer });
    if (answer.state === 'ok' && 'status' in answer.value) {
      // A GET that started before the write finished may contain the previous settings.
      activeRead.current?.abort();
      setStatus(answer.value.status);
      setReadError(null);
      recheck();
    }
    return answer.state === 'ok';
  }

  return { status, readError, reading, recheck, writeState, reloadRequired, submit };
}
