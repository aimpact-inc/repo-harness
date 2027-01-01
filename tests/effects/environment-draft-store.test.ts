import { expect, test } from 'bun:test';
import { createEnvironmentDraftStore, decodeStoredEnvironmentDraft } from '../../desktop/app/features/environment/environment-draft-store';
import type { EnvironmentChatDraftScopeV1 } from '../../src/core/operator/environment-chat';

const fresh = (profile:string):EnvironmentChatDraftScopeV1=>({protocol:1,kind:'repo-harness.environment-chat-draft-scope',profile,session_id:null,thread:null});
const a=fresh('a'.repeat(64)), b=fresh('b'.repeat(64));
const thread={...a,session_id:'11111111-1111-4111-8111-111111111111',thread:'c'.repeat(64)};
const fixture=()=>{
  const values=new Map<string,string>();
  return {values,storage:{getItem:async(k:string)=>values.get(k)??null,setItem:async(k:string,v:string)=>{values.set(k,v);},removeItem:async(k:string)=>{values.delete(k);}}};
};

test('exact profile and thread restore only existing bounded draft; another scope is not overwritten or cleared',async()=>{
  const f=fixture(), writer=createEnvironmentDraftStore(f.storage);
  expect(await writer.retain(a,'my own text')).toBe(true);
  const reopened=createEnvironmentDraftStore(f.storage);
  expect((await reopened.inspect(a))?.text).toBe('my own text');
  expect(await reopened.inspect(b)).toBeNull();
  expect(await reopened.inspect(thread)).toBeNull();
  expect(await reopened.retain(thread,'different thread')).toBe(false);
  expect(await reopened.clear(thread)).toBe(true);
  expect((await reopened.inspect(a))?.text).toBe('my own text');
  expect(await reopened.retain(b,'other profile')).toBe(true);
  expect(await reopened.clear(a)).toBe(true);
  expect(await reopened.inspect(a)).toBeNull();
  expect((await reopened.inspect(b))?.text).toBe('other profile');
  expect(await reopened.retain(thread,'thread text')).toBe(true);
  expect(await reopened.inspect(a)).toBeNull();
  expect((await reopened.inspect(thread))?.text).toBe('thread text');
  expect(await reopened.retain(thread,'')).toBe(true);
  expect(await reopened.inspect(thread)).toBeNull();
});

test('serial durable remove waits behind pending save and refuses removal failure',async()=>{
  const f=fixture();let release!:()=>void;let saveEntered!:()=>void;
  const entered=new Promise<void>(r=>saveEntered=r), pending=new Promise<void>(r=>release=r);
  const store=createEnvironmentDraftStore({...f.storage,setItem:async(k,v)=>{saveEntered();await pending;await f.storage.setItem(k,v);}});
  const saving=store.retain(a,'text'); await entered;
  let cleared=false; const clearing=store.clear(a).then(v=>{cleared=true;return v;});
  await Promise.resolve();expect(cleared).toBe(false); release();
  expect(await saving).toBe(true);expect(await clearing).toBe(true);expect(await store.inspect(a)).toBeNull();
  const normal=createEnvironmentDraftStore(f.storage);await normal.retain(a,'saved');
  const failing=createEnvironmentDraftStore({...f.storage,removeItem:async()=>{throw new Error('fixture storage failure');}});
  await expect(failing.clear(a)).rejects.toThrow('fixture storage failure');
  expect((await normal.inspect(a))?.text).toBe('saved');
});

test('malformed and oversized records cannot be restored',async()=>{
  expect(decodeStoredEnvironmentDraft('broken')).toBeNull();
  expect(decodeStoredEnvironmentDraft(JSON.stringify({...a,text:'x',unexpected:1}))).toBeNull();
  expect(decodeStoredEnvironmentDraft(JSON.stringify({...a,text:'x',thread:'c'.repeat(64)}))).toBeNull();
  expect(decodeStoredEnvironmentDraft(JSON.stringify({...a,text:'x'.repeat(8001)}))).toBeNull();
  const f=fixture(),store=createEnvironmentDraftStore(f.storage);
  expect(await store.retain(a,'x'.repeat(8001))).toBe(false);expect(f.values.size).toBe(0);
});
