import { isRecord } from '../../core/evidence/is-record';
import { CLAIM_HEADER, field, issueClaim, protocolComments } from '../../core/board/source';
import type { PmWorkInput, PmDispatchClaimProof } from '../../core/board/mailbox';
import { parseClosingReferences } from '../../core/publication/closing-references';
import { newestComments, type GithubGet } from './github-read';
import { priorDispatchClaimProofs, type DispatchProofSnapshot } from './pm-tool-audit';

/** Only the same current PR and original writer claim unit, not the message text. */
export interface PmContinuation {
  readonly pr: number;
  readonly parent: number;
  readonly head_sha: string;
  readonly claim_urls: readonly string[];
}

export async function verifyPmContinuation(options: {
  readonly registrationId:string;
  readonly repositoryId:string;
  readonly github:string;
  readonly work:Pick<PmWorkInput,'pr'|'parent'|'issue'|'head_sha'>;
  readonly env:NodeJS.ProcessEnv;
  readonly get:GithubGet;
  readonly dispatchProofs?: DispatchProofSnapshot;
  readonly verifyPrior:(proofs:readonly PmDispatchClaimProof[],signal:AbortSignal)=>Promise<boolean>;
},signal:AbortSignal):Promise<PmContinuation|null> {
  const {work,github,get}=options;
  try{
    const pr=await get([`repos/${github}/pulls/${work.pr}`,'--jq','{number,state,draft,url:.html_url,body:(.body // ""),head_sha:.head.sha,head_ref:.head.ref,head_repo_id:.head.repo.id,base_repo_id:.base.repo.id}'],signal);
    if(!isRecord(pr)||pr.number!==work.pr||pr.state!=='open'||pr.draft!==false||pr.url!==`https://github.com/${github}/pull/${work.pr}`
      ||pr.head_sha!==work.head_sha||typeof pr.head_ref!=='string'||String(pr.head_repo_id)!==options.repositoryId
      ||String(pr.base_repo_id)!==options.repositoryId||typeof pr.body!=='string')return null;
    const parsed=parseClosingReferences(github,pr.body),prefix=github.toLowerCase()+'#';
    if(parsed.unsupported.length||parsed.references.length===0||parsed.references.length>40||parsed.references.some(ref=>!ref.startsWith(prefix)))return null;
    const issues=parsed.references.map(ref=>Number(ref.slice(prefix.length))).sort((a,b)=>a-b);
    if(!issues.includes(work.issue)||issues.some(number=>!Number.isSafeInteger(number)||number<=0))return null;
    let expectedUnit:readonly number[]|null=null,coordinator:string|null=null;
    const claims:string[]=[];
    for(const number of issues){
      const item=await get([`repos/${github}/issues/${number}`,'--jq','{number,state,url:.html_url,parent_url:.parent_issue_url,pull_request:(.pull_request!=null)}'],signal);
      if(!isRecord(item)||item.number!==number||item.state!=='open'||item.pull_request!==false
        ||item.url!==`https://github.com/${github}/issues/${number}`||item.parent_url!==`https://api.github.com/repos/${github}/issues/${work.parent}`)return null;
      const page=await newestComments(get,github,number,signal);
      if(!page)return null;
      const claim=issueClaim(page,number);
      if(claim.status!=='active'||claim.role!=='writer'||claim.branch!==pr.head_ref)return null;
      const unit=claim.bundle??[number];
      if(JSON.stringify([...unit].sort((a,b)=>a-b))!==JSON.stringify(issues)||expectedUnit&&JSON.stringify(expectedUnit)!==JSON.stringify(unit))return null;
      expectedUnit=unit;
      const record=protocolComments(page,CLAIM_HEADER).find(each=>each.url===claim.url);
      const owner=record?field(record.body,'Coordinator'):null;
      if(!owner||coordinator!==null&&coordinator!==owner)return null;
      coordinator=owner;
      const claimPrefix=`https://github.com/${github}/issues/${number}#issuecomment-`;
      if(!claim.url.startsWith(claimPrefix)||!/^[1-9][0-9]*$/u.test(claim.url.slice(claimPrefix.length)))return null;
      // The earlier dispatch audit names the comment ID, not a mutable replacement body.
      const exact=await get([`repos/${github}/issues/comments/${claim.url.slice(claimPrefix.length)}`,
        '--jq','{url:.html_url,body,created_at,updated_at}'],signal);
      if(!isRecord(exact)||exact.url!==claim.url||exact.body!==record!.body||exact.created_at!==record!.created_at
        ||exact.updated_at!==exact.created_at)return null;
      claims.push(claim.url);
    }
    const proofs=options.dispatchProofs===undefined
      ?priorDispatchClaimProofs(options.registrationId,claims,options.env)
      :options.dispatchProofs.registration_id===options.registrationId?options.dispatchProofs.claimProofs(claims):null;
    if(!proofs||signal.aborted||!await options.verifyPrior(proofs,signal))return null;
    return {pr:work.pr,parent:work.parent,head_sha:work.head_sha,claim_urls:claims};
  }catch{return null;}
}
