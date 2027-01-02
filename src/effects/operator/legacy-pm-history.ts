import { lstatSync } from 'node:fs';
import { sha256Prefixed } from '../../core/evidence/sha256';
import { join } from 'node:path';
import { isRecord } from '../../core/evidence/is-record';
import { decodePmChatView, PM_CHAT_PROTOCOL, PM_CHAT_VIEW_KIND } from '../../core/operator/pm-chat';
import type { VerifiedPmInputScope } from '../board/pm-input-scope';
import { readPrivateFile } from '../terminal/notify-read';
import { operatorStateDir } from './write-audit';

/** Current exact old-history safety evidence only. No old host, copied turns or note digest archive. */
export function readLegacyPmHistoryEvidence(project:VerifiedPmInputScope,env:NodeJS.ProcessEnv):{state:'absent'|'present';digest:string}|null {
  if(project.kind!=='github')return null;
  const absent={state:'absent' as const,digest:sha256Prefixed('null')};
  try{
    const root=operatorStateDir(env);
    const base=join(root,'pm-chat'), registration=join(base,project.registration_id);
    const directory=join(registration,project.github.toLowerCase().replace('/','__'));
    for(const path of [root,base,registration,directory]){
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(stat===undefined)return absent;
      if(!stat.isDirectory()||stat.isSymbolicLink())return null;
    }
    const text=readPrivateFile(join(directory,'turns.json'),8*1024*1024);
    if(text===null)return absent;
    const raw:unknown=JSON.parse(text);
    if(!Array.isArray(raw))return null;
    const active=raw.find(turn=>isRecord(turn)&&turn.state==='running');
    const history=decodePmChatView({protocol:PM_CHAT_PROTOCOL,kind:PM_CHAT_VIEW_KIND,repository_id:project.registration_id,
      active_turn:isRecord(active)?active.turn_id:null,turns:raw});
    if(!history||history.turns.some(turn=>turn.state==='running'||turn.effect_status==='unknown'))return null;
    return {state:'present',digest:sha256Prefixed(text)};
  }catch{return null;}
}
