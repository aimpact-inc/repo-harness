import type { PmDispatchClaimProof } from '../../core/board/mailbox';
import { isRecord } from '../../core/evidence/is-record';
import { isPrivateBoardText, isPublicPmText } from '../../core/security/public-board-text';
import { operatorAuditPath, readOperatorAuditRecords, type OperatorWriteIntentRecordV1, type OperatorWriteResultRecordV1 } from './write-audit';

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

/** Existing exact dispatch operation receipts, indexed once per source scan. Duplicate evidence is ambiguous. */
function dispatchProofIndex(registrationId:string,env:NodeJS.ProcessEnv):ReadonlyMap<string,PmDispatchClaimProof|null>|null {
  try{
    const records=readOperatorAuditRecords(operatorAuditPath(env));
    const prefix=`pm_tool:${registrationId}:`;
    const intents=new Map<string,OperatorWriteIntentRecordV1[]>(),results=new Map<string,OperatorWriteResultRecordV1[]>();
    for(const record of records){
      if(record.phase==='intent')intents.set(record.request_id,[...(intents.get(record.request_id)??[]),record]);
      else results.set(record.request_id,[...(results.get(record.request_id)??[]),record]);
    }
    const matches=new Map<string,PmDispatchClaimProof|null>();
    for(const [id,each] of intents){
      const [intent]=each;
      if(each.length!==1||!intent||intent.operation!=='pm_dispatch_issue'||!intent.target.startsWith(prefix))continue;
      const attempt_id=intent.target.slice(prefix.length);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(attempt_id))continue;
      const candidate=results.get(id),result=candidate?.[0];
      if(candidate?.length!==1||!result||result.binding_sha256!==intent.binding_sha256||result.status!==200
        ||!isRecord(result.body)||result.body.effect!=='resolved'||!Array.isArray(result.body.references))continue;
      for(const claim_url of new Set(result.body.references.filter((ref):ref is string=>typeof ref==='string'))){
        matches.set(claim_url,matches.has(claim_url)?null:{claim_url,attempt_id});
      }
    }
    return matches;
  }catch{return null;}
}

/** Candidate issue numbers only; an audit reference is not proof of a current writer claim or process. */
export function priorDispatchIssueCandidates(registrationId:string,github:string,env:NodeJS.ProcessEnv):ReadonlySet<number> {
  const candidates=new Set<number>();
  const prefix=`https://github.com/${github.toLowerCase()}/issues/`;
  for(const [ref,proof] of dispatchProofIndex(registrationId,env)??[]){
    if(!proof||!ref.toLowerCase().startsWith(prefix))continue;
    const match=/^([1-9][0-9]*)#issuecomment-[1-9][0-9]*$/u.exec(ref.slice(prefix.length));
    if(match&&Number.isSafeInteger(Number(match[1])))candidates.add(Number(match[1]));
  }
  return candidates;
}

/** The original dispatch tool operation, exact audit intent/result, and actual claim URL. */
export function priorDispatchClaimProofs(registrationId:string,claims:readonly string[],env:NodeJS.ProcessEnv):readonly PmDispatchClaimProof[]|null {
  if(claims.length===0||claims.length>40||new Set(claims).size!==claims.length)return null;
  const matches=dispatchProofIndex(registrationId,env);
  if(!matches)return null;
  const proofs=claims.map(claim=>matches.get(claim));
  return proofs.every(proof=>proof!=null)?proofs as PmDispatchClaimProof[]:null;
}
