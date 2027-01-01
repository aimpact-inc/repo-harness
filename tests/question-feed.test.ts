import { expect, test } from 'bun:test';
import { createQuestionFeed, type QuestionFeedSnapshot, type QuestionFeedScope } from '../desktop/app/features/questions/question-feed';
import { createAskQuestion, questionCard } from '../src/core/board/attention-inbox/ask-question';
import type { OperatorQuestionsV1 } from '../src/core/operator/questions';

const A='repo_a',B='repo_b';
const scope=(...registered:string[]):QuestionFeedScope=>({origin:'http://127.0.0.1:1',registered});
const card=(repo='101',id='ask-fixture')=>questionCard(createAskQuestion({question_id:id,repository_id:repo,thread_id:'fixture',issue:8,
  question:'Fixture question',boundary:'ordinary',choices:[{id:'yes',label:'Yes'}],created_at:'2027-01-01T00:00:00.000Z'}));
const ok=(id:string,questions= [card()]):{ok:true;data:OperatorQuestionsV1}=>({ok:true,data:{protocol:1,kind:'operator_questions',repository_id:id,questions}});
type Reply=ReturnType<typeof ok>|{ok:false};
const flush=async()=>{await Promise.resolve();await Promise.resolve();};
function fixture(){
  let latest:QuestionFeedSnapshot={scope:null,rows:new Map()};
  const reads:{id:string;signal:AbortSignal;resolve:(result:Reply)=>void}[]=[];
  const timers=new Set<{run:()=>void;interval:number}>();
  const feed=createQuestionFeed({read:(_origin,id,signal)=>new Promise(resolve=>reads.push({id,signal,resolve})),publish:value=>{latest=value;},
    schedule:(run,interval)=>{const timer={run,interval};timers.add(timer);return ()=>{timers.delete(timer);};}});
  const run=(interval:number)=>{const match=[...timers].find(timer=>timer.interval===interval);expect(match).toBeDefined();timers.delete(match!);match!.run();};
  return {feed,reads,timers,run,latest:()=>latest};
}

test('one shared question request for overlapping Home and thread demand, per-repo period and actual empty versus failed read',async()=>{
  const f=fixture(),host=scope(A,B);
  try{
    f.feed.update(host,[{id:A,interval:3000},{id:A,interval:30000},{id:B,interval:30000},{id:'unregistered',interval:3000}]);
    expect(f.reads.map(r=>r.id)).toEqual([A,B]);
    expect(f.latest().rows.get(A)?.cards).toBeNull();expect(f.latest().rows.get(A)?.state).toBe('reading');
    f.feed.update(host,[{id:A,interval:3000},{id:A,interval:30000},{id:B,interval:30000}]);
    expect(f.reads).toHaveLength(2);
    f.reads[0]!.resolve(ok(A));f.reads[1]!.resolve(ok(B,[]));await flush();
    expect(f.latest().rows.get(A)).toEqual({state:'ready',cards:[card()]});
    expect(f.latest().rows.get(B)).toEqual({state:'ready',cards:[]});
    expect([...f.timers].map(t=>t.interval).sort((x,y)=>x-y)).toEqual([3000,30000]);
    f.run(3000);expect(f.reads.map(r=>r.id)).toEqual([A,B,A]);
    // Overlapping demand during in-flight read cannot make a second request.
    f.feed.update(host,[{id:A,interval:30000},{id:A,interval:3000},{id:B,interval:30000}]);expect(f.reads).toHaveLength(3);
    f.reads[2]!.resolve({ok:false});await flush();
    expect(f.latest().rows.get(A)).toEqual({state:'unavailable',cards:null});
    expect(f.latest().rows.get(B)).toEqual({state:'ready',cards:[]});
    f.feed.update(host,[{id:A,interval:30000}]);
    expect(f.latest().rows.has(B)).toBe(false);expect([...f.timers].map(t=>t.interval)).toEqual([30000]);
  }finally{f.feed.dispose();}
});

test('same-origin new verified registry epoch discards late old responses, rejects wrong envelope and mixed numeric repository cards',async()=>{
  const f=fixture(),old=scope(A,B),replacement=scope(A),next=scope(A,B);
  try{
    f.feed.update(old,[{id:A,interval:3000},{id:B,interval:3000}]);
    f.feed.update(replacement,[{id:A,interval:3000},{id:B,interval:3000}]);
    expect(f.reads.map(r=>r.id)).toEqual([A,B,A]);expect(f.reads[0]!.signal.aborted).toBe(true);expect(f.reads[1]!.signal.aborted).toBe(true);
    f.reads[0]!.resolve(ok(A));f.reads[1]!.resolve(ok(B));await flush();
    expect(f.latest().scope).toBe(replacement);expect(f.latest().rows.has(B)).toBe(false);expect(f.latest().rows.get(A)?.cards).toBeNull();
    f.reads[2]!.resolve(ok(B));await flush();expect(f.latest().rows.get(A)).toEqual({state:'unavailable',cards:null});
    f.feed.update(next,[{id:A,interval:3000}]);expect(f.reads).toHaveLength(4);
    f.reads[3]!.resolve(ok(A,[card('101'),card('202','ask-other')])) ;await flush();
    expect(f.latest().rows.get(A)).toEqual({state:'unavailable',cards:null});
    f.run(3000);expect(f.reads).toHaveLength(5);
    f.feed.update(null,[]);expect(f.reads[4]!.signal.aborted).toBe(true);
    f.reads[4]!.resolve(ok(A));await flush();expect(f.latest()).toEqual({scope:null,rows:new Map()});
  }finally{f.feed.dispose();}
});


test('an explicit card reread uses the same owner and cannot overlap a current project read',async()=>{
  const f=fixture(),host=scope(A);
  try{
    f.feed.update(host,[{id:A,interval:3000},{id:A,interval:30000}]);
    f.feed.reload(A);expect(f.reads).toHaveLength(1);
    f.reads[0]!.resolve(ok(A));await flush();expect(f.timers.size).toBe(1);
    f.feed.reload(A);f.feed.reload(A);expect(f.reads).toHaveLength(2);expect(f.timers.size).toBe(0);
    f.reads[1]!.resolve(ok(A,[]));await flush();expect(f.timers.size).toBe(1);
    expect(f.latest().rows.get(A)).toEqual({state:'ready',cards:[]});
  }finally{f.feed.dispose();}
});
