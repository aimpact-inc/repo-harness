import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { JsonValue } from '../../core/evidence/types';
import { syncDirectoryDurably } from '../atomic-append';
import { repoHarnessHome } from '../repo-harness-home';

/**
 * Every console write is recorded in one account-level authority, not in a worktree
 * evidence ledger: a new docs worktree has no genesis record, and discard and
 * cleanup delete the worktree together with anything stored in it. The database
 * roots at `repoHarnessHome`, the single account home authority, so
 * REPO_HARNESS_HOME moves it together with the registry and MCP state.
 *
 * The request table is also the idempotency index; there is no second ledger.
 */
export const OPERATOR_AUDIT_PROTOCOL = 1 as const;

export function operatorStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(repoHarnessHome(env), 'operator');
}

export function operatorAuditPathIn(stateDir: string): string {
  return join(stateDir, 'audit.sqlite');
}

export function operatorAuditPath(env: NodeJS.ProcessEnv = process.env): string {
  return operatorAuditPathIn(operatorStateDir(env));
}

/** The canonical lock root. The directory lock refuses a root reached through a symlink. */
export function prepareOperatorStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = operatorStateDir(env);
  const firstCreated = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (firstCreated !== undefined) {
    // A new directory entry survives a crash only after its parent is synced.
    for (let created = dir; dirname(created) !== created; created = dirname(created)) {
      // syncDirectoryDurably refuses a symlink, so sync the resolved parent.
      syncDirectoryDurably(realpathSync(dirname(created)));
      if (created === firstCreated) break;
    }
  }
  return realpathSync(dir);
}

export interface OperatorWriteIntentRecordV1 {
  readonly protocol: typeof OPERATOR_AUDIT_PROTOCOL;
  readonly phase: 'intent';
  readonly recorded_at: string;
  readonly request_id: string;
  readonly operation: string;
  readonly target: string;
  readonly binding_sha256: string;
}

export interface OperatorWriteResultRecordV1 {
  readonly protocol: typeof OPERATOR_AUDIT_PROTOCOL;
  readonly phase: 'result';
  readonly recorded_at: string;
  readonly request_id: string;
  readonly binding_sha256: string;
  readonly status: number;
  readonly body: JsonValue;
}

export type OperatorAuditRecordV1 = OperatorWriteIntentRecordV1 | OperatorWriteResultRecordV1;

export interface OperatorAuditRequestState {
  readonly intent: OperatorWriteIntentRecordV1 | null;
  readonly result: OperatorWriteResultRecordV1 | null;
}

/** The account audit authority or an exact receipt could not be established. */
export class OperatorAuditUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorAuditUnavailableError';
  }
}

const SHA256 = /^[0-9a-f]{64}$/u;
const INTENT_KEYS = ['binding_sha256', 'operation', 'phase', 'protocol', 'recorded_at', 'request_id', 'target'];
const RESULT_KEYS = ['binding_sha256', 'body', 'phase', 'protocol', 'recorded_at', 'request_id', 'status'];

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function isJsonValue(value:unknown):boolean {
  if(value===null||typeof value==='string'||typeof value==='boolean') return true;
  if(typeof value==='number') return Number.isFinite(value);
  if(Array.isArray(value)) return [...value].every(isJsonValue);
  return typeof value==='object' && value!==null && [Object.prototype,null].includes(Object.getPrototypeOf(value))
    && Object.values(value).every(isJsonValue);
}

export function decodeAuditRecord(value: unknown): OperatorAuditRecordV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OperatorAuditUnavailableError('audit record is not an object');
  const record = value as Record<string, unknown>;
  const common = record.protocol === OPERATOR_AUDIT_PROTOCOL
    && typeof record.recorded_at === 'string'
    && typeof record.request_id === 'string'
    && typeof record.binding_sha256 === 'string'
    && SHA256.test(record.binding_sha256);
  if (common && record.phase === 'intent' && hasExactKeys(record, INTENT_KEYS)
    && typeof record.operation === 'string' && typeof record.target === 'string') {
    return record as unknown as OperatorWriteIntentRecordV1;
  }
  if (common && record.phase === 'result' && hasExactKeys(record, RESULT_KEYS)
    && Number.isSafeInteger(record.status) && 'body' in record && isJsonValue(record.body)) {
    return record as unknown as OperatorWriteResultRecordV1;
  }
  throw new OperatorAuditUnavailableError('audit record does not match the closed schema');
}

