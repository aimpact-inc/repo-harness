import type { PmDispatchClaimProof } from '../../core/board/mailbox';
import { isRecord } from '../../core/evidence/is-record';
import { isPrivateBoardText, isPublicPmText } from '../../core/security/public-board-text';
import { operatorAuditPath } from './write-audit';
import { readSqlitePmAuditScope } from './operator-audit-sqlite';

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
    const pairs=readSqlitePmAuditScope(operatorAuditPath(env),{project:repositoryId,attempt:attemptId});
    let uncertain = false;
    for (const {intent,result} of pairs) {
      if (!intent) {uncertain=true;continue;}
      if (!result || result.binding_sha256 !== intent.binding_sha256 || !isRecord(result.body)) {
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
export interface DispatchProofSnapshot {
  readonly registration_id: string;
  issueCandidates(github: string): ReadonlySet<number>;
  claimProofs(claims: readonly string[]): readonly PmDispatchClaimProof[] | null;
  hasAnyClaim(claims: readonly string[]): boolean;
}

/** One indexed project dispatch snapshot. The caller must still verify current claims in SQLite before admission. */
export function readDispatchProofSnapshot(registrationId:string,env:NodeJS.ProcessEnv,read=readSqlitePmAuditScope):DispatchProofSnapshot|null {
  try{
    const pairs=read(operatorAuditPath(env),{project:registrationId,operation:'pm_dispatch_issue'});
    const prefix=`pm_tool:${registrationId}:`;
    const matches=new Map<string,PmDispatchClaimProof|null>();
    for(const {intent,result} of pairs){
      if(!intent) return null;
      const attempt_id=intent.target.slice(prefix.length);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(attempt_id))continue;
      if(!result||result.binding_sha256!==intent.binding_sha256||result.status!==200
        ||!isRecord(result.body)||result.body.effect!=='resolved'||!Array.isArray(result.body.references))continue;
      for(const claim_url of new Set(result.body.references.filter((ref):ref is string=>typeof ref==='string'))){
        matches.set(claim_url,matches.has(claim_url)?null:Object.freeze({claim_url,attempt_id}));
      }
    }
    return Object.freeze({
      registration_id:registrationId,
      issueCandidates:(github:string)=>dispatchCandidates(matches,github),
      claimProofs:(claims:readonly string[])=>dispatchClaims(matches,claims),
      hasAnyClaim:(claims:readonly string[])=>claims.some(claim=>matches.get(claim)!=null),
    });
  }catch{return null;}
}

/** Candidate issue numbers only; an audit reference is not proof of a current writer claim or process. */
function dispatchCandidates(index:ReadonlyMap<string,PmDispatchClaimProof|null>,github:string):ReadonlySet<number> {
  const candidates=new Set<number>();
  const prefix=`https://github.com/${github.toLowerCase()}/issues/`;
  for(const [ref,proof] of index){
    if(!proof||!ref.toLowerCase().startsWith(prefix))continue;
    const match=/^([1-9][0-9]*)#issuecomment-[1-9][0-9]*$/u.exec(ref.slice(prefix.length));
    if(match&&Number.isSafeInteger(Number(match[1])))candidates.add(Number(match[1]));
  }
  return candidates;
}

/** The original dispatch tool operation, exact audit intent/result, and actual claim URL. */
function dispatchClaims(matches:ReadonlyMap<string,PmDispatchClaimProof|null>,claims:readonly string[]):readonly PmDispatchClaimProof[]|null {
  if(claims.length===0||claims.length>40||new Set(claims).size!==claims.length)return null;
  const proofs=claims.map(claim=>matches.get(claim));
  return proofs.every(proof=>proof!=null)?Object.freeze(proofs as PmDispatchClaimProof[]):null;
}

export function priorDispatchIssueCandidates(registrationId:string,github:string,env:NodeJS.ProcessEnv):ReadonlySet<number>|null {
  return readDispatchProofSnapshot(registrationId,env)?.issueCandidates(github)??null;
}

export function priorDispatchClaimProofs(registrationId:string,claims:readonly string[],env:NodeJS.ProcessEnv):readonly PmDispatchClaimProof[]|null {
  if(claims.length===0||claims.length>40||new Set(claims).size!==claims.length)return null;
  return readDispatchProofSnapshot(registrationId,env)?.claimProofs(claims)??null;
}
