import { decodeRestIssue, issueClaim, writerCompletion } from '../../core/board/source';
import type { MailboxSeatBinding, PmDispatchClaimProof } from '../../core/board/mailbox';
import type { PmCanonicalWorkObservation } from '../../core/board/pm-work-observation';
import { DIRECTION_BOARD_LABEL } from '../../core/operator/direction';
import type { VerifiedPmInputScope } from '../board/pm-input-scope';
import type { LeafGhAsync } from '../board/collect-gh';
import { newestComments, type GithubGet } from './github-read';
import { verifyPmContinuation } from './pm-continuation';
import { readCurrentPmWorkFacts } from './pm-work-recheck';

/** One project-cycle read of canonical work. A logical assignment and completed typed dispatch prove the source identity, not the native process. */
export async function readPmCanonicalWork(options:{
  readonly project:VerifiedPmInputScope;
  readonly workers:readonly MailboxSeatBinding[];
  readonly env:NodeJS.ProcessEnv;
  readonly get:GithubGet;
  readonly gh:LeafGhAsync;
  readonly verifyPrior:(proofs:readonly PmDispatchClaimProof[])=>boolean;
},signal:AbortSignal):Promise<readonly PmCanonicalWorkObservation[]> {
  const {project,workers,env,get,gh}=options;
  const groups=new Map<number,MailboxSeatBinding[]>();
  for(const worker of workers){
    if(worker.repository_id!==project.scope.repository_id||worker.role!=='worker')continue;
    const match=/^issue:([1-9][0-9]*)(?::|$)/u.exec(worker.thread_id);
    if(!match)continue;
    const number=Number(match[1]);
    if(!Number.isSafeInteger(number))continue;
    groups.set(number,[...(groups.get(number)??[]),worker]);
  }
  const observations:PmCanonicalWorkObservation[]=[];
  for(const [issue,bound] of groups){
    if(signal.aborted||project.withCurrent(()=>true)!==true)break;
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
      const verified=await verifyPmContinuation({registrationId:project.registration_id,repositoryId:project.scope.repository_id,github:project.github,work:identity,env,get,
        verifyPrior:async p=>{if(!options.verifyPrior(p))return false;proofs=p;return true;}},signal);
      if(!verified||!verified.claim_urls.includes(claim.url)||!proofs||signal.aborted)continue;
      const facts=await readCurrentPmWorkFacts(identity,project.github,gh,env);
      if(!facts.length)continue;
      const last=await newestComments(get,project.github,issue,signal);
      if(!last||last.truncated)continue;
      const finalClaim=issueClaim(last,issue),finalCompletion=writerCompletion(last,issue);
      if(finalClaim.status!=='active'||finalClaim.role!=='writer'||finalClaim.url!==claim.url||finalClaim.branch!==completion.branch
        ||!finalCompletion||finalCompletion.pr!==completion.pr||finalCompletion.head_sha!==completion.head_sha||finalCompletion.branch!==completion.branch)continue;
      if(signal.aborted||project.withCurrent(()=>true)!==true)break;
      for(const work of facts)observations.push({worker:bound[0],work,proofs});
    }catch{/* Missing, foreign or changed source leaves no new observation. */}
  }
  return observations;
}
