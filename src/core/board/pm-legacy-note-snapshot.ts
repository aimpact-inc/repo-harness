import { canonicalize } from '../evidence/canonical-json';
import { isRecord } from '../evidence/is-record';
import { sha256Prefixed } from '../evidence/sha256';

/** Historical attempts only: these hashes do not claim completed PM work or distillation. */
export interface PmLegacyNoteSnapshot {
  readonly source:'legacy_pm_history';
  readonly repository_id:string;
  readonly repo_key:string;
  readonly source_state:'present'|'absent';
  readonly source_sha256:string;
  readonly attempted_note_sha256:readonly string[];
}
export const PM_LEGACY_NOTE_SNAPSHOT_MAX=8192;
export const legacyNoteQuoteDigest=(quote:{id:string;title:string})=>sha256Prefixed(canonicalize([quote.id,quote.title]));
export const isLegacyDigest=(value:unknown):value is string=>typeof value==='string'&&/^sha256:[0-9a-f]{64}$/u.test(value);
export function decodePmLegacyNoteSnapshot(value:unknown):PmLegacyNoteSnapshot|null {
  if(!isRecord(value)||Object.keys(value).sort().join(',')!=='attempted_note_sha256,repo_key,repository_id,source,source_sha256,source_state'
    ||typeof value.repository_id!=='string'||!/^[1-9][0-9]*$/u.test(value.repository_id)||!Number.isSafeInteger(Number(value.repository_id))
    ||typeof value.repo_key!=='string'||value.repo_key.length<1||value.repo_key.length>256
    ||value.source!=='legacy_pm_history'||(value.source_state!=='present'&&value.source_state!=='absent')
    ||!isLegacyDigest(value.source_sha256)||!Array.isArray(value.attempted_note_sha256)
    ||value.attempted_note_sha256.length>PM_LEGACY_NOTE_SNAPSHOT_MAX
    ||!value.attempted_note_sha256.every(isLegacyDigest)
    ||value.attempted_note_sha256.some((digest,i,all)=>i>0&&digest<=all[i-1]!))return null;
  const absentDigest=sha256Prefixed(canonicalize(null));
  if(value.source_state==='absent'?(value.attempted_note_sha256.length!==0||value.source_sha256!==absentDigest):value.source_sha256===absentDigest)return null;
  return {source:'legacy_pm_history',repository_id:value.repository_id,repo_key:value.repo_key,source_state:value.source_state,source_sha256:value.source_sha256,attempted_note_sha256:[...value.attempted_note_sha256]};
}
