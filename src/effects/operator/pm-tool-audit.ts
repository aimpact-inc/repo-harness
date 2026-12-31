import { isRecord } from '../../core/evidence/is-record';
import { isPrivateBoardText, isPublicPmText } from '../../core/security/public-board-text';
import { operatorAuditPath, readOperatorAuditRecords } from './write-audit';

/** Existing operator audit receipts, scoped to the exact PM attempt. No second ledger. */
export type PmToolEffects =
  | { readonly kind: 'none' }
  | { readonly kind: 'resolved' | 'unknown'; readonly references: readonly string[] };

export const pmToolTarget = (repositoryId: string, attemptId: string) => `pm_tool:${repositoryId}:${attemptId}`;

/** Only references already returned by the project's existing effect adapters. */
export function pmToolReference(value: unknown, github: string): value is string {
  if (typeof value !== 'string' || value.length > 512 || !isPublicPmText(value) || isPrivateBoardText(value)) return false;
  const prefix = `https://github.com/${github.toLowerCase()}/`;
  return value.toLowerCase().startsWith(prefix) && /^(?:issues|pull)\/\d+(?:#issuecomment-\d+)?$/u.test(value.slice(prefix.length));
}

/** On restart an intent without its matching result is never a no-effect receipt. */
export function readPmToolEffects(repositoryId: string, attemptId: string, env: NodeJS.ProcessEnv): PmToolEffects {
  const references = new Set<string>();
  try {
    const target = pmToolTarget(repositoryId, attemptId);
    const records = readOperatorAuditRecords(operatorAuditPath(env));
    const intents = records.filter(record => record.phase === 'intent' && record.target === target);
    let uncertain = new Set(intents.map(intent => intent.request_id)).size !== intents.length;
    for (const intent of intents) {
      const results = records.filter(record => record.phase === 'result' && record.request_id === intent.request_id);
      const result = results[0];
      if (result?.phase !== 'result' || results.length !== 1 || result.binding_sha256 !== intent.binding_sha256 || !isRecord(result.body)) {
        uncertain = true;
        continue;
      }
      const body = result.body;
      if (!Array.isArray(body.references) || !body.references.every(ref => typeof ref === 'string' && isPublicPmText(ref) && !isPrivateBoardText(ref))) {
        uncertain = true;
        continue;
      }
      for (const ref of body.references) references.add(ref);
      if (body.effect === 'none' && (body.references.length !== 0 || ![200, 400].includes(result.status))) uncertain = true;
      if (body.effect === 'unknown' || (body.effect !== 'none' && body.effect !== 'resolved')
        || (body.effect === 'resolved' && (body.references.length === 0 || result.status !== 200))) uncertain = true;
    }
    if (uncertain || references.size > 32) return { kind: 'unknown', references: [...references].slice(0, 32) };
    return references.size === 0 ? { kind: 'none' } : { kind: 'resolved', references: [...references] };
  } catch {
    return { kind: 'unknown', references: [...references].slice(0, 32) };
  }
}
