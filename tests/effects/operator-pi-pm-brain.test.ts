import { pmImageFixture } from '../helpers/pm-image';
import { localPmSystemPrompt,pmSystemPrompt,PM_OWNER_LOCAL_MAINTENANCE,PM_OWNER_SELECTED_DOCUMENTS } from '../../src/effects/operator/pm-turn-context';
import { randomUUID } from 'node:crypto';
import { sha256Prefixed } from '../../src/core/evidence/sha256';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiPmRpcLines, PiPmTurnObservation } from '../../src/effects/operator/pi-pm-brain';
import { runPmBrain } from '../../src/effects/operator/pm-brain';
import { toolInput } from '../../src/effects/operator/host-tools';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const context = 'Composed current context \u2028 \u2029 你好';
const request = 'attempt-1';
const ack = (disposition = 'started') => ({ type: 'response', command: 'prompt', id: request, success: true, data: { disposition } });
const user = { type: 'message_end', message: { role: 'user', content: context } };
const assistant = (stopReason = 'stop') => ({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text: 'Observed reply' }] } });
const settled = { type: 'agent_settled', aborted: false };

test('LF RPC framing preserves fragmented unicode and rejects malformed records', () => {
  const lines = new PiPmRpcLines();
  const bytes = new TextEncoder().encode(`${JSON.stringify(user)}\r\n${JSON.stringify(assistant())}\n`);
  const decoded = [...bytes].flatMap(byte => lines.push(Uint8Array.of(byte)));
  expect(decoded).toEqual([user, assistant()]);
  expect(() => lines.push(new TextEncoder().encode('invalid\n'))).toThrow();
});

test('only exact one submitted input and settled assistant stop completes; agent_end is not enough', () => {
  const run = new PiPmTurnObservation(request, context); run.invoke();
  expect(run.record(ack())).toBe('waiting');
  expect(run.record(user)).toBe('waiting');
  expect(run.record(assistant())).toBe('waiting');
  expect(run.record({ type: 'agent_end', willRetry: true })).toBe('waiting');
  expect(run.record({ type: 'agent_start' })).toBe('waiting');
  expect(run.record(assistant())).toBe('waiting');
  expect(run.record({ type: 'agent_end', willRetry: false })).toBe('waiting');
  expect(run.record(settled)).toBe('completed');
  expect(run.reply).toBe('Observed reply');
  for (const record of [ack('handled'), ack('queued'), { ...user, message: { role: 'user', content: 'other input' } }, { type: 'extension_ui_request', method: 'confirm', id: 'permission' }]) {
    const run = new PiPmTurnObservation(request, context); run.invoke();
    expect(run.record(record)).toBe('unknown');
  }
  const failed = new PiPmTurnObservation(request, context); failed.invoke(); failed.record(ack()); failed.record(user); failed.record(assistant('error'));
  expect(failed.record(settled)).toBe('unknown');
});

// A process speaks the installed Pi's documented JSONL and actual authenticated MCP HTTP interface.
// It does not import Pi, launch a shell command or call any model. The repair mode exercises a bounded fixture-file read/write/readback inside the actual subprocess.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const {StringDecoder}=require('node:string_decoder');const decoder=new StringDecoder('utf8');let tail='';
const write = value => process.stdout.write(JSON.stringify(value)+'\\n');
const mode=process.env.FAKE_MODE;
fs.writeFileSync(process.env.FAKE_ARGV,JSON.stringify(process.argv.slice(2)));
const state = {sessionId:'fresh',model:{provider:'fixture',id:'model'},isStreaming:false,isCompacting:false,messageCount:0,pendingMessageCount:0};
async function list(){
  const headers={'content-type':'application/json','accept':'application/json, text/event-stream',authorization:process.env.RH_PM_MCP_AUTH};
  const url=process.env.RH_PM_MCP_URL;
  const send = body => fetch(url,{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...body})});
  const init=await send({id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}}});
  if(!init.ok)throw Error('initialize');
  const sid=init.headers.get('mcp-session-id');if(sid)headers['mcp-session-id']=sid;
  await init.text();
  await send({method:'notifications/initialized'});
  const r=await send({id:2,method:'tools/list',params:{}}); if(!r.ok)throw Error('list');await r.text();
}
const line=async line=>{try{
  const msg=JSON.parse(line);
  if(msg.type==='get_state'){
    write({type:'response',command:'get_state',id:msg.id,success:true,data:mode==='wrong-model'?{...state,model:{provider:'other',id:'model'}}:state});
    if(mode!=='no-list') await list();
  } else if(msg.type==='prompt'){
    fs.appendFileSync(process.env.FAKE_PROMPT,'prompt\\n');
    write({type:'response',command:'prompt',id:msg.id,success:true,data:{disposition:'started'}});
    write({type:'message_end',message:{role:'user',content:msg.images?.length?[{type:'text',text:msg.message},...msg.images.map(image=>mode==='image-mismatch'?{...image,data:'Y2hhbmdlZA=='}:image)]:msg.message}});
    if(mode==='repair'){
      const instructions=fs.readFileSync(process.argv[process.argv.indexOf('--append-system-prompt')+1],'utf8');
      if(!instructions.includes('current typed Owner message explicitly asks to repair')||!msg.message.includes('repair this local Repo Harness Environment'))throw Error('maintenance instruction missing');
      if(process.cwd()!==process.env.HOME)throw Error('wrong fixture scope');
      const file=require('node:path').join(process.env.HOME,'environment-fixture.json');
      if(JSON.parse(fs.readFileSync(file,'utf8')).status!=='drift')throw Error('wrong initial observation');
      fs.writeFileSync(file,JSON.stringify({status:'ready'}));
      if(JSON.parse(fs.readFileSync(file,'utf8')).status!=='ready')throw Error('readback failed');
    }
    let reply='Observed reply';
    if(mode==='document'){
      const instructions=fs.readFileSync(process.argv[process.argv.indexOf('--append-system-prompt')+1],'utf8');
      if(!instructions.includes('verified, read-only document snapshots')||!instructions.includes('exact snapshot paths'))throw Error('selected-document instruction missing');
      const file=JSON.parse(msg.message.split('Owner-selected local document snapshots (not the original mutable paths):\\n')[1]);
      // This is a real native subprocess reading the listed immutable bytes,
      // not a model claim. The fixture has no model access and writes no document.
      const actual=fs.readFileSync(file.path);
      if('sha256:'+require('node:crypto').createHash('sha256').update(actual).digest('hex')!==file.sha256)throw Error('wrong snapshot');
      reply=actual.toString('utf8');
    }
    if(mode==='permission')write({type:'extension_ui_request',method:'confirm',id:'approval',title:'Fixture only'});
    else {write({type:'message_end',message:{role:'assistant',stopReason:mode==='error'?'error':'stop',content:[{type:'text',text:reply}]}});write({type:'agent_end',willRetry:false});write({type:'agent_settled',aborted:false});}
  } else fs.appendFileSync(process.env.FAKE_PROMPT,'unexpected '+msg.type+'\\n');
}catch{process.exitCode=1;process.stdin.destroy();}};
process.stdin.on('data',chunk=>{const records=(tail+decoder.write(chunk)).split('\\n');tail=records.pop();for(const record of records)void line(record);});
`;

const runFake = async (mode: string, before_submit?: () => boolean, repairPrompt?:string,image=false,large=false) => {
  const directory = mkdtempSync(join(tmpdir(),'rh-fake-pi-brain-')); dirs.push(directory);
  const executable=join(directory,'pi'), argv=join(directory,'argv'), prompt=join(directory,'prompt');
  writeFileSync(executable,FAKE);chmodSync(executable,0o700);writeFileSync(prompt,'');const observation=join(directory,'environment-fixture.json');writeFileSync(observation,'{"status":"drift"}');
  const id=randomUUID(),selected=pmImageFixture(large?1100:1),root=join(directory,'.repo-harness','mailbox','pm-attachments',id);
  if(image){mkdirSync(root,{recursive:true});writeFileSync(join(directory,'selected.png'),selected);writeFileSync(join(root,'file.png'),readFileSync(join(directory,'selected.png')));writeFileSync(join(directory,'selected.png'),'later B');}
  const document=Buffer.from('Selected original A');
  const original=join(directory,'selected.txt'),snapshot=join(root,'file.txt');
  const descriptor={id,name:'selected.txt',bytes:document.length,sha256:sha256Prefixed(document)};
  if(mode==='document'){mkdirSync(root,{recursive:true});writeFileSync(original,document);writeFileSync(snapshot,readFileSync(original),{mode:0o400});writeFileSync(original,'Changed original B');}
  const message=mode==='document'?'Read the selected document.\n\nOwner-selected local document snapshots (not the original mutable paths):\n'+JSON.stringify({name:descriptor.name,path:snapshot,sha256:descriptor.sha256}):repairPrompt?'Please repair this local Repo Harness Environment now.':context;
  const result=await runPmBrain({harness:'pi',cwd:directory,model:'fixture/model',context:message,system_prompt:repairPrompt??'PM fixture',attempt_id:request,tools:[{name:'fixture_read',description:'Synthetic read',inputSchema:toolInput({},[]),handler:()=> 'fixture'}],
    ...(image?{attachments:[{id,name:'selected.png',bytes:selected.length,sha256:sha256Prefixed(selected)}]}:mode==='document'?{attachments:[descriptor]}:{}),
    env:{PATH:`${directory}:${process.env.PATH}`,HOME:directory,FAKE_MODE:mode,FAKE_ARGV:argv,FAKE_PROMPT:prompt},signal:AbortSignal.timeout(mode==='no-list'?700:5000),timeout_ms:3000,before_submit});
  return {result,argv:existsSync(argv)?JSON.parse(readFileSync(argv,'utf8')) as string[]:[],calls:readFileSync(prompt,'utf8'),observation:JSON.parse(readFileSync(observation,'utf8')),...(mode==='document'?{original:readFileSync(original,'utf8'),snapshot:readFileSync(snapshot,'utf8')}:{})};
};

test.skipIf(process.platform==='win32')('Pi child uses one fresh request, real PM tools list, default settings, and confirmed cleanup', async () => {
  const answer=await runFake('ok');
  expect(answer.result).toEqual({outcome:'completed',cleanup:'confirmed',reply:'Observed reply',reason:'native_settled'});
  expect(answer.calls).toBe('prompt\n');
  expect(answer.argv.slice(0,5)).toEqual(['--mode','rpc','--no-session','--model','fixture/model']);
  expect(answer.argv.join(' ')).not.toMatch(/skip-permissions|--no-tools|--no-extensions|--resume|Bearer/);
});

test.skipIf(process.platform==='win32')('native Pi subprocess receives scoped Owner repair for both PM variants, reads/writes/rechecks its local fixture and retains native permissions',async()=>{
  expect(localPmSystemPrompt()).not.toContain(PM_OWNER_LOCAL_MAINTENANCE);
  expect(pmSystemPrompt()).not.toContain(PM_OWNER_LOCAL_MAINTENANCE);
  for(const prompt of [localPmSystemPrompt(true),pmSystemPrompt(true)]){
    const result=await runFake('repair',()=>true,prompt);
    expect(result.result).toMatchObject({outcome:'completed',cleanup:'confirmed'});
    expect(result.observation).toEqual({status:'ready'});expect(result.calls).toBe('prompt\n');
    expect(result.argv.join(' ')).not.toMatch(/skip-permissions|--no-tools|--no-extensions|--resume|Bearer/);
  }
});

test.skipIf(process.platform==='win32')('model mismatch and unobserved PM tool binding never submit', async () => {
  for(const mode of ['wrong-model','no-list']){
    const answer=await runFake(mode);
    expect(answer.result.outcome).toBe('not_submitted');expect(answer.result.cleanup).toBe('confirmed');expect(answer.calls).toBe('');
  }
});

test.skipIf(process.platform==='win32')('revoked exact PM scope before submission does not send the native prompt', async () => {
  let checked = 0;
  const answer = await runFake('ok', () => { checked++; return false; });
  expect(checked).toBe(1);
  expect(answer.result).toEqual({ outcome: 'not_submitted', cleanup: 'confirmed', reply: '', reason: 'pm_scope_changed' });
  expect(answer.calls).toBe('');
});

test.skipIf(process.platform==='win32')('native prompt requiring a permission decision or model error remains unknown; no fabricated approval', async () => {
  for(const mode of ['permission','error']){
    const answer=await runFake(mode);
    expect(answer.result.outcome).toBe('unknown');expect(answer.result.cleanup).toBe('confirmed');expect(answer.calls).toBe('prompt\n');
    if(mode==='permission')expect(answer.result).toMatchObject({reason:'native_permission_pending',pending_permission:{request_id:'approval',method:'confirm'}});
  }
});


test.skipIf(process.platform==='win32')('Pi sends the selected snapshot bytes and refuses to certify a substituted image echo',async()=>{
  const exact=await runFake('ok',undefined,undefined,true);
  expect(exact.result).toEqual({outcome:'completed',cleanup:'confirmed',reply:'Observed reply',reason:'native_settled'});
  expect(exact.calls).toBe('prompt\n');
  const substituted=await runFake('image-mismatch',undefined,undefined,true);
  expect(substituted.result.outcome).toBe('unknown');
  expect(substituted.result.cleanup).toBe('confirmed');
  const oversized=await runFake('ok',undefined,undefined,true,true);
  expect(oversized.result).toMatchObject({outcome:'not_submitted',cleanup:'confirmed',reason:'pi_image_input_too_large'});
  expect(oversized.argv).toEqual([]);expect(oversized.calls).toBe('');
});

test.skipIf(process.platform==='win32')('native Pi subprocess reads only the named selected local document snapshot A after source changes to B',async()=>{
  expect(localPmSystemPrompt(true)).not.toContain(PM_OWNER_SELECTED_DOCUMENTS);
  const answer=await runFake('document',()=>true,localPmSystemPrompt(true,true));
  expect(answer.result).toEqual({outcome:'completed',cleanup:'confirmed',reply:'Selected original A',reason:'native_settled'});
  expect(answer.original).toBe('Changed original B');expect(answer.snapshot).toBe('Selected original A');
  expect(answer.calls).toBe('prompt\n');
  expect(answer.argv.join(' ')).not.toMatch(/skip-permissions|--no-tools|--no-extensions|--resume|Bearer/);
});
