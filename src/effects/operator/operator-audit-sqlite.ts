import { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parseOperatorRequestId } from '../../core/evidence/idempotency';
import { hasUniqueJsonMembers } from '../../core/evidence/json-object-update';
import { syncDirectoryDurably } from '../atomic-append';
import { acquireExclusiveDirectoryLock,exclusiveDirectoryLockOwnerLiveness,readExclusiveDirectoryLockOwner } from '../locking/exclusive-directory-lock';
import {
  decodeAuditRecord, OperatorAuditUnavailableError,
  type OperatorAuditRequestState, type OperatorWriteIntentRecordV1, type OperatorWriteResultRecordV1,
} from './write-audit';

const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const ATTEMPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const OPERATION = /^[a-z][a-z0-9_]{0,63}$/u;
const TARGET = /^[a-z][a-z0-9_]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,127}){0,2}$/u;
const SCHEMA = 1;

function unavailable(): never {
  throw new OperatorAuditUnavailableError('SQLite audit authority is unavailable; reconcile existing effects before retrying');
}

// This derives only the existing PM tool identity, never a guessed project for a generic target.
function scope(intent: OperatorWriteIntentRecordV1): [string|null,string|null] {
  const parts=intent.target.split(':');
  const [kind,project,attempt]=parts;
  if (kind !== 'pm_tool') return [null,null];
  if (parts.length!==3 || !intent.operation.startsWith('pm_') || !project || !PROJECT.test(project) || !attempt || !ATTEMPT.test(attempt)) unavailable();
  return [project,attempt];
}

const markerPath=(path:string)=>join(dirname(path),'audit.jsonl');
const archivePath=(path:string)=>join(dirname(path),'audit.legacy.jsonl');
const markerText=(id:string)=>`RH SQLite audit authority v1: ${id}\n`;
function regularFile(path:string):boolean {
  try {
    if (!lstatSync(path).isFile()) unavailable();
    return true;
  } catch(error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return false;
    throw error;
  }
}
function assertAbsent(path:string):void {
  if(regularFile(path)) unavailable();
}
function syncWriteExclusive(path:string,bytes:Buffer|string):void {
  const fd=openSync(path,'wx',0o600);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally {closeSync(fd);}
  syncDirectoryDurably(dirname(path));
}
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
type Receipt={activation_id:string;source_sha256:string|null;records:number;requests:number;unresolved:number};

type Row = { request_id:string; project:string|null; attempt:string|null; operation:string; target:string; binding:string; intent:string; result:string|null };

function decodeRow(row: Row): OperatorAuditRequestState {
  const intent = decodeAuditRecord(JSON.parse(row.intent));
  if (intent.phase !== 'intent' || intent.request_id !== row.request_id || intent.operation !== row.operation
    || intent.target !== row.target || intent.binding_sha256 !== row.binding || !parseOperatorRequestId(row.request_id)
    || !OPERATION.test(intent.operation) || !TARGET.test(intent.target)) unavailable();
  const [project,attempt] = scope(intent);
  if (project !== row.project || attempt !== row.attempt) unavailable();
  const result = row.result === null ? null : decodeAuditRecord(JSON.parse(row.result));
  if (result !== null && (result.phase !== 'result' || result.request_id !== row.request_id || result.binding_sha256 !== row.binding)) unavailable();
  return { intent, result };
}

function wrapped<T>(fn:()=>T):T {
  try { return fn(); } catch { return unavailable(); }
}

function createDatabase(path:string,receipt:Receipt):Database {
  closeSync(openSync(path,'wx',0o600));
  const db=new Database(path,{create:false});
  try {
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE audit_meta(activation_id TEXT PRIMARY KEY,source_sha256 TEXT,records INTEGER NOT NULL,requests INTEGER NOT NULL,unresolved INTEGER NOT NULL) STRICT;
      CREATE TABLE audit_request(
        request_id TEXT PRIMARY KEY NOT NULL,
        project TEXT,
        attempt TEXT,
        operation TEXT NOT NULL,
        target TEXT NOT NULL,
        binding TEXT NOT NULL,
        intent TEXT NOT NULL,
        result TEXT,
        CHECK ((project IS NULL) = (attempt IS NULL))
      ) STRICT;
      CREATE INDEX audit_project_attempt ON audit_request(project,attempt);
      CREATE INDEX audit_project_operation ON audit_request(project,operation);
      PRAGMA user_version=${SCHEMA};
      COMMIT;`);
    db.query('INSERT INTO audit_meta VALUES (?,?,?,?,?)').run(receipt.activation_id,receipt.source_sha256,receipt.records,receipt.requests,receipt.unresolved);
    return db;
  } catch(error) {db.close();throw error;}
}

function parseLegacy(bytes:Buffer): {pairs:Map<string,OperatorAuditRequestState>;records:number} {
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if(text!==''&&!text.endsWith('\n')) unavailable();
  const lines=text===''?[]:text.slice(0,-1).split('\n');
  const pairs=new Map<string,OperatorAuditRequestState>();
  for(const line of lines) {
    const record=decodeAuditRecord(JSON.parse(line));
    if(!hasUniqueJsonMembers(line)) unavailable();
    if(!parseOperatorRequestId(record.request_id)) unavailable();
    const prior=pairs.get(record.request_id);
    if(record.phase==='intent') {
      if(prior||!OPERATION.test(record.operation)||!TARGET.test(record.target)) unavailable();
      scope(record);
      pairs.set(record.request_id,{intent:record,result:null});
    } else {
      if(!prior?.intent||prior.result||prior.intent.binding_sha256!==record.binding_sha256) unavailable();
      pairs.set(record.request_id,{intent:prior.intent,result:record});
    }
  }
  return {pairs,records:lines.length};
}

// An admitted old action still holds its target lock while the audit lock is idle.
// A dead owner can leave evidence; never remove or reclaim that lock here.
function assertNoActiveTargetLocks(root:string):void {
  for(const name of readdirSync(join(root,'locks'))) {
    if(!name.startsWith('target-')) continue;
    const relative='locks/'+name;
    const owner=readExclusiveDirectoryLockOwner(root,relative);
    if(owner) {
      if(exclusiveDirectoryLockOwnerLiveness(owner)!=='dead') unavailable();
    } else {
      // An unknown lock is not proof of quiescence. A completed release may have removed it.
      try {lstatSync(join(root,relative));} catch(error) {
        if((error as NodeJS.ErrnoException).code==='ENOENT') continue;
        throw error;
      }
      unavailable();
    }
  }
}

/**
 * One-time offline activation, requiring the owner to have stopped every old writer.
 * The same audit lock serializes the marker swap with legacy admission/result appends.
 * This does NOT prove an old process isn't already executing an admitted action.
 * No legacy bytes are removed: the archived original remains indefinitely.
 * Any interrupted/inconsistent activation fails closed and requires explicit recovery.
 */
export function activateAuditSqlite(path:string,offlineOwnerAttested:boolean,newAccountAttested=false):Receipt {
  if(!offlineOwnerAttested) unavailable();
  const root=dirname(path);
  const lock=acquireExclusiveDirectoryLock(root,'locks/audit',{waitTimeoutMs:1000});
  try {
    lock.assertOwned();
    assertNoActiveTargetLocks(root);
    assertAbsent(path);
    assertAbsent(archivePath(path));
    if(readdirSync(root).some(name=>name.startsWith('audit.sqlite.stage-')||name.startsWith('audit.jsonl.stage-'))) unavailable();
    const old=markerPath(path);
    const present=regularFile(old);
    if(present===newAccountAttested) unavailable(); // missing legacy is not proof of a fresh account
    const bytes=present?readFileSync(old):null;
    const {pairs,records}=parseLegacy(bytes??Buffer.alloc(0));
    const receipt:Receipt={activation_id:randomUUID(),source_sha256:bytes?hash(bytes):null,records,requests:pairs.size,unresolved:[...pairs.values()].filter(row=>row.result===null).length};
    const stage=path+'.stage-'+receipt.activation_id;
    const db=createDatabase(stage,receipt);
    try {
      db.transaction(()=>{
        for(const state of pairs.values()) {
          const intent=state.intent!;
          const [project,attempt]=scope(intent);
          db.query('INSERT INTO audit_request VALUES (?,?,?,?,?,?,?,?)').run(intent.request_id,project,attempt,intent.operation,intent.target,intent.binding_sha256,JSON.stringify(intent),state.result?JSON.stringify(state.result):null);
        }
      }).immediate();
      const rows=db.query<Row,[]>(`SELECT ${FIELDS} FROM audit_request`).all();
      if(rows.length!==pairs.size) unavailable();
      let readbackRecords=0;
      for(const row of rows) {
        const state=decodeRow(row),expected=pairs.get(row.request_id);
        if(!expected||JSON.stringify(state)!==JSON.stringify(expected)) unavailable();
        readbackRecords+=state.result?2:1;
      }
      if(readbackRecords!==records) unavailable();
    } finally {db.close();}
    syncDirectoryDurably(root);
    lock.assertOwned();
    if(bytes!==null) {
      // Copy, rather than move, old bytes before atomically replacing legacy authority.
      syncWriteExclusive(archivePath(path),bytes);
      if(hash(readFileSync(archivePath(path)))!==receipt.source_sha256||!readFileSync(old).equals(bytes)) unavailable();
    } else if(regularFile(old)) unavailable();
    const marker=old+'.stage-'+receipt.activation_id;
    syncWriteExclusive(marker,markerText(receipt.activation_id));
    if(bytes!==null) renameSync(marker,old); // no missing-file interval, including after a crash
    else {linkSync(marker,old);unlinkSync(marker);}
    syncDirectoryDurably(root);
    // Publish last; between marker swap and publication both versions fail closed.
    linkSync(stage,path);
    syncDirectoryDurably(root);
    unlinkSync(stage);
    syncDirectoryDurably(root);
    return receipt;
  } catch(error) {
    throw new OperatorAuditUnavailableError('Audit activation refused or incomplete; stop old writers and preserve the legacy, archive, marker and staged files for recovery');
  } finally {lock.release();}
}

/** Open an already-established authority; no implicit migration or empty replacement. */
function withDb<T>(path:string, write:boolean, fn:(db:Database)=>T):T {
  return wrapped(()=>{
    if(!regularFile(path)||!regularFile(markerPath(path))) unavailable();
    if(lstatSync(markerPath(path)).size!==markerText('0'.repeat(36)).length) unavailable();
    const marker=readFileSync(markerPath(path),'utf8');
    const activationId=marker.slice(markerText('').length-1,-1);
    if(!parseOperatorRequestId(activationId)||marker!==markerText(activationId)) unavailable();
    const archivePresent=regularFile(archivePath(path));
    // SQLite may need to roll back a hot journal left by a process crash on
    // the first read. A readonly handle cannot recover it. Open only the
    // already-existing authority read/write (never create); SQLite itself
    // recovers committed pages before schema/activation metadata is read.
    const db=new Database(path,{create:false});
    try {
      db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
      if ((db.query('PRAGMA user_version').get() as {user_version:number}).user_version !== SCHEMA) unavailable();
      const receipt=db.query<Receipt,[]>('SELECT * FROM audit_meta').all();
      if(receipt.length!==1||marker!==markerText(receipt[0]!.activation_id)) unavailable();
      if(archivePresent!==(receipt[0]!.source_sha256!==null)) unavailable();
      // The engine's recovery is not a new audit action. Ordinary read
      // callbacks still have no authority to change any logical receipt.
      if(!write) db.exec('PRAGMA query_only=ON;');
      return fn(db);
    } finally {db.close();}
  });
}

const FIELDS='request_id,project,attempt,operation,target,binding,intent,result';

export function readSqliteAuditRequest(path:string,id:string):OperatorAuditRequestState {
  return withDb(path,false,db=>{
    const row=db.query<Row,[string]>(`SELECT ${FIELDS} FROM audit_request WHERE request_id=?`).get(id);
    return row ? decodeRow(row) : {intent:null,result:null};
  });
}

/** Exact same setup repair only. A later verified clear readback resolves the need to
 * protect against repeating an older unresolved intent without rewriting that receipt.
 * The existing (project, operation) index bounds this to setup repair records. */
export function priorSqliteSetupRepairUnknown(path:string,binding:string,requestId:string):boolean {
  return withDb(path,false,db=>{
    if(!parseOperatorRequestId(requestId)||!/^[0-9a-f]{64}$/u.test(binding))unavailable();
    const row=db.query<Row,[string,string]>(`SELECT ${FIELDS} FROM audit_request
      WHERE project IS NULL AND operation='setup_repair' AND target='setup_repair' AND binding=? AND request_id<>?
      AND (result IS NULL OR (json_extract(result,'$.status')=200 AND json_extract(result,'$.body.outcome') IN ('already_clear','verified','prior_unknown')))
      ORDER BY rowid DESC LIMIT 1`).get(binding,requestId);
    if(!row)return false;
    const state=decodeRow(row);
    const body=state.result?.body;
    return state.result===null||Boolean(body&&typeof body==='object'&&'outcome' in body&&body.outcome==='prior_unknown');
  });
}

export function appendSqliteAuditIntent(path:string,record:OperatorWriteIntentRecordV1):void {
  withDb(path,true,db=>{
    const intent=decodeAuditRecord(record);
    if (intent.phase!=='intent'||!parseOperatorRequestId(intent.request_id)||!OPERATION.test(intent.operation)||!TARGET.test(intent.target)) unavailable();
    const [project,attempt]=scope(intent);
    db.query('INSERT INTO audit_request(request_id,project,attempt,operation,target,binding,intent) VALUES (?,?,?,?,?,?,?)')
      .run(intent.request_id, project, attempt,intent.operation,intent.target,intent.binding_sha256,JSON.stringify(intent));
  });
}

export function appendSqliteAuditResult(path:string,record:OperatorWriteResultRecordV1):void {
  withDb(path,true,db=>{
    const result=decodeAuditRecord(record);
    if(result.phase!=='result'||!parseOperatorRequestId(result.request_id)) unavailable();
    db.transaction(()=>{
      const row=db.query<Row,[string]>(`SELECT ${FIELDS} FROM audit_request WHERE request_id=?`).get(result.request_id);
      if(!row) return unavailable();
      const state=decodeRow(row);
      if(state.result!==null || row.binding!==result.binding_sha256) unavailable();
      const update=db.query('UPDATE audit_request SET result=? WHERE request_id=? AND result IS NULL AND binding=?')
        .run(JSON.stringify(result),result.request_id,result.binding_sha256);
      if(update.changes!==1) unavailable();
    }).immediate();
  });
}

export type PmAuditScope = {project:string;attempt:string} | {project:string;operation:'pm_dispatch_issue'};

/** Reads only matching indexed rows; malformed payload within another project does not suppress valid results. */
export function readSqlitePmAuditScope(path:string,query:PmAuditScope):readonly OperatorAuditRequestState[] {
  return withDb(path,false,db=>{
    if(!PROJECT.test(query.project)) unavailable();
    if('attempt' in query) {
      if(!ATTEMPT.test(query.attempt)) unavailable();
      return db.query<Row,[string,string]>(`SELECT ${FIELDS} FROM audit_request WHERE project=? AND attempt=?`)
        .all(query.project,query.attempt).map(decodeRow);
    }
    if(query.operation!=='pm_dispatch_issue') unavailable();
    return db.query<Row,[string,string]>(`SELECT ${FIELDS} FROM audit_request WHERE project=? AND operation=?`)
      .all(query.project,query.operation).map(decodeRow);
  });
}
