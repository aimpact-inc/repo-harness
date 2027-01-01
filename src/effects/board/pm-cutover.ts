import type { PmLegacyNoteSnapshot } from '../../core/board/pm-legacy-note-snapshot';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import {renderAskQuestionMailBody,type AskQuestionStoreV1} from '../../core/board/attention-inbox/ask-question';
import { readAskQuestionStore,withAskQuestionSnapshot } from './attention-inbox/ask-question';
import type { MailboxStore } from './mailbox-store';
import type { VerifiedPmInputScope } from './pm-input-scope';
import { readLegacyOwnerCutover,withLegacyOwnerInputSnapshot,type OrchestratorInputBinding } from './seats-dispatch/orchestrator-input';

export interface PmCutoverContext {
  readonly store:MailboxStore;
  readonly project:VerifiedPmInputScope;
  readonly env:NodeJS.ProcessEnv;
  readonly quiescent:()=>boolean;
  readonly historyEvidence:()=>PmLegacyNoteSnapshot|null;
}

/** Current exact old facts, hashed only; no body, session or path is returned. */
function legacyFacts(context:PmCutoverContext,questions:AskQuestionStoreV1,binding:OrchestratorInputBinding,history:PmLegacyNoteSnapshot|null):string|null {
  try{
    const oldQuestions=questions.questions.filter(q=>q.repository_id===binding.repository_id&&q.delivery!=='pm_inbox');
    const refusedClosures=[];
    for(const q of oldQuestions){
      if(q.state==='open'||q.layers.actions.some(a=>a.state!=='completed')||q.layers.wake.submission_unknown===true||q.layers.message.recovery!==undefined)return null;
      if(q.void_refusal!==null){
        // A historical deny is not a live action. Require the actual exact
        // original report to be terminal, not the old projection alone.
        const message=context.store.findMessage(q.layers.message.message_id);
        const sender=message&&context.store.findSeatByAssignmentId(message.sender_assignment_id);
        if(!message||!sender||message.recipient.repository_id!==q.repository_id||message.recipient.role!=='orchestrator'
          ||message.recipient.thread_id!=='orchestrator'||sender.repository_id!==q.repository_id||sender.thread_id!==q.thread_id
          ||message.purpose!=='report'||!['processed','superseded'].includes(message.state)
          ||message.body!==renderAskQuestionMailBody({...q,state:'open',answer:null}))return null;
        refusedClosures.push(message);
      }else if(['queued','acknowledged'].includes(q.layers.message.state))return null;
    }
    if(history===null||history.repository_id!==context.project.scope.repository_id||history.repo_key!==context.project.scope.repo_key)return null;
    const input=readLegacyOwnerCutover(binding);
    if(input===null)return null;
    return sha256Prefixed(canonicalize({input,oldQuestions,refusedClosures,history:history.source_sha256,registration:context.project.registration_id,github:context.project.github}));
  }catch{return null;}
}

export function previewLegacyPmCutover(context:PmCutoverContext) {
  return context.project.withCurrent(scope=>context.store.previewPmCutover(scope,context.quiescent,binding=>{
    try{return legacyFacts(context,readAskQuestionStore(context.env).store,binding,context.historyEvidence());}catch{return null;}
  }));
}

export function attestLegacyPmCutover(context:PmCutoverContext,requestId:string,digest:string) {
  // Take the existing question lock first; no socket/await or JSON mutation under it.
  return context.project.withCurrent(scope=>{
    const replay=context.store.readPmCutover(scope,requestId,digest);
    if(replay)return replay;
    return withAskQuestionSnapshot(context.env,questions=>withLegacyOwnerInputSnapshot(scope.repository_id,()=>{
      const snapshot=context.historyEvidence();
      if(!snapshot)return null;
      return context.store.attestPmCutover(scope,requestId,digest,context.quiescent,binding=>legacyFacts(context,questions,binding,snapshot),undefined,snapshot);
    }));
  });
}
