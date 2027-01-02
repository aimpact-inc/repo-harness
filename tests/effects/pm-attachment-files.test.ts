import { pmImageFixture } from '../helpers/pm-image';
import { expect,test } from 'bun:test';
import { mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,utimesSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { canonicalize } from '../../src/core/evidence/canonical-json';
import { decodePmChatMessage } from '../../src/core/board/mailbox';
import { readVerifiedPmAttachment,verifyPmAttachments,reclaimPmAttachments } from '../../src/effects/board/pm-attachment-files';
import { MailboxStore } from '../../src/effects/board/mailbox-store';

test('native-selected snapshot A is bound to the durable receipt, never reads changed source B, and unresolved input prevents reclamation',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-attachment-store-')); const env={HOME:home,REPO_HARNESS_HOME:join(home,'rh')};
  const root=join(env.REPO_HARNESS_HOME,'mailbox','pm-attachments'); const store=new MailboxStore(':memory:');
  try {
    const source=join(home,'selected.txt');writeFileSync(source,'selected A');
    const make=(content:string)=>{const id=randomUUID(),dir=join(root,id);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'file.txt'),content);return {id,name:'selected.txt',bytes:Buffer.byteLength(content),sha256:sha256Prefixed(content)};};
    // The native Rust test covers the actual picker copy. This service fixture uses its exact on-disk contract.
    const file=make(readFileSync(source,'utf8'));writeFileSync(source,'later B');
    const message=decodePmChatMessage({text:'Read attachment',quotes:[],attachments:[file]});
    expect(readVerifiedPmAttachment(env,file,true).bytes?.toString()).toBe('selected A');
    const scope={repository_id:'101',pm_id:'pm',repo_key:'clone',config_revision:'sha256:'+'a'.repeat(64)},req=randomUUID(),payload=canonicalize(message);
    const receipt=store.acceptPmInput(scope,req,payload,new Date().toISOString());
    expect(store.readPmInput(scope,req,sha256Prefixed(payload))).toEqual(receipt);
    const changed=canonicalize({...message,attachments:[{...file,sha256:sha256Prefixed('later B')} ]});
    expect(store.acceptPmInput(scope,req,changed,new Date().toISOString())).toBeNull();
    expect(store.readPmInput(scope,req,sha256Prefixed(changed))).toBeNull();
    expect(store.referencedPmAttachments()).toEqual(new Set([file.id]));
    const orphan=make('unreferenced');const old=new Date(Date.now()-100*24*60*60*1000);
    for(const descriptor of [file,orphan]){const dir=join(root,descriptor.id);utimesSync(join(dir,'file.txt'),old,old);utimesSync(dir,old,old);}
    reclaimPmAttachments(env,store.referencedPmAttachments()!);
    expect(existsSync(join(root,file.id))).toBe(true);expect(existsSync(join(root,orphan.id))).toBe(false);
    writeFileSync(join(root,file.id,'file.txt'),'corrupt AA');expect(()=>verifyPmAttachments(env,[file])).toThrow('pm_attachment_unavailable');
    expect(()=>decodePmChatMessage({text:'read',quotes:[],attachments:[{...file,path:source}]})).toThrow();
  }finally{store.close();rmSync(home,{recursive:true,force:true});}
});

test('image MIME is verified from exact snapshot bytes, not its name or digest alone',()=>{
  const home=mkdtempSync(join(tmpdir(),'rh-attachment-image-'));const env={HOME:home};
  try{
    const make=(suffix:string,bytes:Buffer)=>{const id=randomUUID(),dir=join(home,'.repo-harness','mailbox','pm-attachments',id);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'file.'+suffix),bytes);return{id,name:'selected.'+suffix,bytes:bytes.length,sha256:sha256Prefixed(bytes)};};
    const png=pmImageFixture();
    expect(readVerifiedPmAttachment(env,make('png',png)).attachment.mime).toBe('image/png');
    expect(()=>readVerifiedPmAttachment(env,make('jpeg',png))).toThrow('pm_attachment_unavailable');
    expect(()=>readVerifiedPmAttachment(env,make('png',Buffer.from('not an image')))).toThrow('pm_attachment_unavailable');
    expect(readVerifiedPmAttachment(env,make('gif',Buffer.from('GIF89a'))).attachment.mime).toBe('image/gif');
    expect(readVerifiedPmAttachment(env,make('webp',Buffer.from('RIFF0000WEBPVP8 '))).attachment.mime).toBe('image/webp');
    expect(readVerifiedPmAttachment(env,make('jpg',Buffer.from([0xff,0xd8,0xff]))).attachment.mime).toBe('image/jpeg');
  }finally{rmSync(home,{recursive:true,force:true});}
});
