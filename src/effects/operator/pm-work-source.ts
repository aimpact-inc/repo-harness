import { decodeOpenIssuesRead, decodeRestIssue, issueClaim, writerCompletion } from '../../core/board/source';
import type { MailboxSeatBinding, PmDispatchClaimProof } from '../../core/board/mailbox';
import type { PmCanonicalWorkObservation } from '../../core/board/pm-work-observation';
import { DIRECTION_BOARD_LABEL } from '../../core/operator/direction';
import type { VerifiedPmInputScope } from '../board/pm-input-scope';
import type { LeafGhAsync } from '../board/collect-gh';
import { newestComments, type GithubGet } from './github-read';
import { verifyPmContinuation } from './pm-continuation';
import { readCurrentPmWorkFacts } from './pm-work-recheck';
import { readDispatchProofSnapshot } from './pm-tool-audit';

export type PmCanonicalWorkRead =
  | { readonly state: 'observed'; readonly observations: readonly PmCanonicalWorkObservation[] }
  | { readonly state: 'unavailable'; readonly reason: 'audit_unavailable' | 'provider_unavailable' };

/** One project-cycle read of canonical work. A logical assignment and completed typed dispatch prove the source identity, not the native process. */
export async function readPmCanonicalWork(options:{
  readonly project:VerifiedPmInputScope;
  readonly workers:readonly MailboxSeatBinding[];
  readonly env:NodeJS.ProcessEnv;
  readonly get:GithubGet;
  readonly gh:LeafGhAsync;
  readonly verifyPrior:(proofs:readonly PmDispatchClaimProof[])=>Promise<boolean>;
},signal:AbortSignal):Promise<PmCanonicalWorkRead> {
  const {project,workers,env,get,gh}=options;
  if(project.kind!=='github')return {state:'unavailable',reason:'provider_unavailable'};
  const dispatchProofs=readDispatchProofSnapshot(project.registration_id,env);
  if(dispatchProofs===null)return {state:'unavailable',reason:'audit_unavailable'};
  const eligible=dispatchProofs.issueCandidates(project.github);
  const groups=new Map<number,MailboxSeatBinding[]>();
  for(const worker of workers){
    if(worker.repository_id!==project.scope.repository_id||worker.role!=='worker')continue;
    const match=/^issue:([1-9][0-9]*)(?::|$)/u.exec(worker.thread_id);
    if(!match)continue;
    const number=Number(match[1]);
    if(!Number.isSafeInteger(number)||!eligible.has(number))continue;
    groups.set(number,[...(groups.get(number)??[]),worker]);
  }
  // Historical assignment rows can outlive their closed issues. One complete current open-issue read is cheaper than reopening many known candidates; a failed list never suppresses the exact per-issue reads.
  if(groups.size>8&&!signal.aborted){
    try{
      const pages=await get([`repos/${project.github}/issues?state=open&sort=updated&direction=desc&per_page=100`,'--paginate','--slurp'],signal);
      const open=decodeOpenIssuesRead({database_id:Number(project.scope.repository_id),name_with_owner:project.github,default_branch:project.default_branch},pages);
      const ids=new Set(open.issues.map(issue=>issue.number));
      for(const number of groups.keys())if(!ids.has(number))groups.delete(number);
    }catch{/* Unavailable or malformed list: keep the exact child reads. */}
  }
  const observations:PmCanonicalWorkObservation[]=[];
  for(const [issue,bound] of groups){
    if(signal.aborted||await project.readObservationCurrent(()=>true)!==true)break;
    if(bound.length!==1||!bound[0])continue;
    try {
      const child=decodeRestIssue(await get([`repos/${project.github}/issues/${issue}`],signal),project.github,issue);
      if(child.issue.state!=='open'||child.issue.labels.includes(DIRECTION_BOARD_LABEL)||!child.parent||child.parent.repository.toLowerCase()!==project.github.toLowerCase())continue;
      const parent=child.parent.number;
      const currentParent=decodeRestIssue(await get([`repos/${project.github}/issues/${parent}`],signal),project.github,parent);
      if(currentParent.issue.state!=='open'||currentParent.issue.labels.includes(DIRECTION_BOARD_LABEL))continue;
      const page=await newestComments(get,project.github,issue,signal);
      if(!page||page.truncated)continue;
      const completion=writerCompletion(page,issue),claim=issueClaim(page,issue);
      if(!completion||completion.branch===null||claim.status!=='active'||claim.role!=='writer'||claim.branch!==completion.branch)continue;
      const identity={parent,issue,pr:completion.pr,head_sha:completion.head_sha};
      let proofs:readonly PmDispatchClaimProof[]|null=null;
      const verified=await verifyPmContinuation({registrationId:project.registration_id,repositoryId:project.scope.repository_id,github:project.github,work:identity,env,get,dispatchProofs,
        verifyPrior:async p=>{if(!await options.verifyPrior(p))return false;proofs=p;return true;}},signal);
      if(!verified||!verified.claim_urls.includes(claim.url)||!proofs||signal.aborted)continue;
      const facts=await readCurrentPmWorkFacts(identity,project.github,gh,env);
      if(!facts.length)continue;
      const last=await newestComments(get,project.github,issue,signal);
      if(!last||last.truncated)continue;
      const finalClaim=issueClaim(last,issue),finalCompletion=writerCompletion(last,issue);
      if(finalClaim.status!=='active'||finalClaim.role!=='writer'||finalClaim.url!==claim.url||finalClaim.branch!==completion.branch
        ||!finalCompletion||finalCompletion.pr!==completion.pr||finalCompletion.head_sha!==completion.head_sha||finalCompletion.branch!==completion.branch)continue;
      if(signal.aborted||await project.readObservationCurrent(()=>true)!==true)break;
      for(const work of facts)observations.push({worker:bound[0],work,proofs});
    }catch{/* Missing, foreign or changed source leaves no new observation. */}
  }
  return {state:'observed',observations};
}
