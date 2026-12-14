import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeOperationId, type WriteFileOperation } from '../../core/adoption/operations';
import { summarizeOperations } from '../../core/adoption/summary';
import { errorMessage } from '../../core/evidence/error-message';
import { parseJsonText } from '../../core/evidence/file-syntax';
import { renderJsonObjectUpdate } from '../../core/evidence/json-object-update';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { isPolicyObject, POLICY_PATH } from '../../core/workflow/policy-schema';
import { assertNoSymlinkInPath } from '../checkout-filesystem';
import { applyAdoptionPlan } from '../fs-transaction';

export type PolicyFileErrorCode = 'policy_path_refused' | 'policy_missing' | 'policy_unreadable' | 'policy_invalid' | 'policy_write_refused';

/** A refusal before any write. `nextAction` is the repair for the user. */
export class PolicyFileError extends Error {
  constructor(readonly code: PolicyFileErrorCode, message: string, readonly nextAction: string) {
    super(message);
    this.name = 'PolicyFileError';
  }
}

interface PolicyFile {
  readonly path: string;
  readonly raw: string;
  readonly policy: Readonly<Record<string, unknown>>;
}

/** The policy as a regular file without links on its path, so a write replaces only this file. */
export function readEditablePolicy(repoRoot: string): PolicyFile {
  const refusal = assertNoSymlinkInPath(repoRoot, POLICY_PATH);
  if (refusal) throw new PolicyFileError('policy_path_refused', refusal, 'Replace the linked or non-file policy path with a regular file.');
  const path = join(repoRoot, POLICY_PATH);
  let raw: string;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!fstatSync(fd).isFile()) throw new Error('Policy must be a regular file.');
      raw = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PolicyFileError('policy_missing', 'The repository policy file is missing.', 'rh init');
    }
    throw new PolicyFileError('policy_unreadable', 'The repository policy file cannot be read.', `Make ${POLICY_PATH} a readable regular file, then retry.`);
  }
  try {
    const policy = parseJsonText(raw, POLICY_PATH);
    if (!isPolicyObject(policy)) throw new Error('Policy must be an object.');
    return { path, raw, policy };
  } catch (error) {
    throw new PolicyFileError('policy_invalid', errorMessage(error), `Fix ${POLICY_PATH}, then retry.`);
  }
}

/**
 * Change members of the policy and keep all other bytes. The write is an
 * `rh init` operation, so the repository ledger records it and
 * `rh config restore --repo` takes it back. A directory outside Git has no
 * ledger. A file that changed after the read is refused, not overwritten.
 */
export function updatePolicy(repoRoot: string, update: (policy: PolicyFile['policy']) => Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  const { path, raw, policy } = readEditablePolicy(repoRoot);
  const content = renderJsonObjectUpdate(raw, update(policy));
  if (content === raw) return;
  const operations: WriteFileOperation[] = [{
    id: makeOperationId('writeFile', POLICY_PATH, 'update'), kind: 'writeFile', path: POLICY_PATH, content,
    reason: 'Save a repository setting', risk: 'low', status: 'planned', expectedContentHash: sha256Prefixed(raw),
  }];
  const result = applyAdoptionPlan(
    { protocol: 1, command: 'init', repoRoot, mode: 'standard', apply: true, operations, summary: summarizeOperations(operations), warnings: [] },
    { record: existsSync(join(repoRoot, '.git')) ? 'ledger' : 'commit', env },
  );
  if (!result.ok) {
    const reason = result.results.find((entry) => entry.error)?.error ?? 'the write failed';
    throw new PolicyFileError('policy_write_refused', reason, `Check ${path}, then retry.`);
  }
}
