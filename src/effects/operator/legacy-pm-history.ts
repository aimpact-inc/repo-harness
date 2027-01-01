import { decodePmLegacyNoteSnapshot,legacyNoteQuoteDigest,PM_LEGACY_NOTE_SNAPSHOT_MAX,type PmLegacyNoteSnapshot } from '../../core/board/pm-legacy-note-snapshot';
import { canonicalize } from '../../core/evidence/canonical-json';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import { decodePmChatView, PM_CHAT_PROTOCOL, PM_CHAT_VIEW_KIND } from '../../core/operator/pm-chat';
import type { VerifiedPmInputScope } from '../board/pm-input-scope';
import { readPrivateFile } from '../terminal/notify-read';
import { operatorStateDir } from './write-audit';

/** Same historical read used to prevent automatic note replay. No legacy host is started. */
export function readLegacyPmHistory(project:Pick<VerifiedPmInputScope,'registration_id'|'github'>,env:NodeJS.ProcessEnv) {
  const key=join(project.registration_id,project.github.toLowerCase().replace('/','__'));
  const text=readPrivateFile(join(operatorStateDir(env),'pm-chat',key,'turns.json'),8*1024*1024);
  if(text===null)return null;
  const raw:unknown=JSON.parse(text);
  if(!Array.isArray(raw))throw new Error('legacy_pm_history_invalid');
  const active=raw.find(turn=>isRecord(turn)&&turn.state==='running');
  return decodePmChatView({protocol:PM_CHAT_PROTOCOL,kind:PM_CHAT_VIEW_KIND,repository_id:project.registration_id,
    active_turn:isRecord(active)?active.turn_id:null,turns:raw});
}

/** Exact settled historical source, no copied raw text or synthetic PM receipt. */
export function readLegacyPmNoteSnapshot(project:VerifiedPmInputScope,env:NodeJS.ProcessEnv):PmLegacyNoteSnapshot|null {
  try{
    const history=readLegacyPmHistory(project,env);
    if(history?.turns.some(turn=>turn.state==='running'||turn.effect_status==='unknown'))return null;
    const attempts=new Set<string>();
    for(const turn of history?.turns??[]){
      if(turn.source!=='note')continue;
      for(const quote of turn.quotes){
        // The stored quote already has exactly the legacy shortQuote title.
        attempts.add(legacyNoteQuoteDigest(quote));
        if(attempts.size>PM_LEGACY_NOTE_SNAPSHOT_MAX)return null;
      }
    }
    return decodePmLegacyNoteSnapshot({source:'legacy_pm_history',repository_id:project.scope.repository_id,repo_key:project.scope.repo_key,source_state:history===null?'absent':'present',
      source_sha256:sha256Prefixed(canonicalize(history)),attempted_note_sha256:[...attempts].sort()});
  }catch{return null;}
}
