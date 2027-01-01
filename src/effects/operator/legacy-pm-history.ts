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

/** A digest of the old history or null when it cannot be reconciled. */
export function legacyPmHistoryEvidence(project:Pick<VerifiedPmInputScope,'registration_id'|'github'>,env:NodeJS.ProcessEnv):string|null {
  try{
    const history=readLegacyPmHistory(project,env);
    if(history?.turns.some(turn=>turn.state==='running'||turn.effect_status==='unknown'))return null;
    return sha256Prefixed(canonicalize(history));
  }catch{return null;}
}
