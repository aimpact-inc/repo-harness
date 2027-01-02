import {expect,test} from "nsh/test";
import {drawLiveCampus,liveCampusHits,liveCampusLayout,pickLiveCampus} from "./campus-live-draw";
import type {FactoryLiveRow} from "./factory-live";
const at='2027-01-01T12:00:00.000Z';
const rows=Array.from({length:25},(_,i):FactoryLiveRow=>({repo:{id:`repo_${i}`,label:`Project ${i}`},observation:null,facts:null}));
test('live map fits all registered repositories and handles exact hit tests after zoom/pan/reset',()=>{
  for(const count of [13,25,52,128]) {
    const projects=Array.from({length:count},(_,i):FactoryLiveRow=>({repo:{id:`repo_${i}`,label:`Project ${i}`},observation:null,facts:null}));
    const hits=liveCampusHits(projects,1200,550,1,{x:0,y:0});
    expect(hits.length).toBe(count);
    for(const hit of hits){expect(hit.x>=0&&hit.x<=1200&&hit.y>=0&&hit.y<=550).toBe(true);expect(pickLiveCampus(hits,hit)).toBe(hit.id);}
    const zoomed=liveCampusHits(projects,1200,550,2,{x:30,y:-40});
    expect(pickLiveCampus(zoomed,zoomed[count-1]!)).toBe(projects[count-1]!.repo.id);
    expect(liveCampusHits(projects,1200,550,1,{x:0,y:0})).toEqual(hits);
  }
});
const fact:NonNullable<FactoryLiveRow['facts']>={repository_id:'1',operator_repository_id:'repo_0',pm:{state:'running',observed_at:at},workers_observed_at:at,workers:[
  {id:'actual',seat:'worker-codex',agent:'Codex',issue:7,status:'working',state:'observed',observed_at:at},
  {id:'assignment',seat:null,agent:'Claude',issue:8,status:null,state:'assigned',observed_at:null},
]};
function render(projects:readonly FactoryLiveRow[],zoom=1,pan={x:0,y:0}){
 const texts:string[]=[];
 const cx={fillStyle:'',strokeStyle:'',lineWidth:1,globalAlpha:1,font:'',textAlign:'',fillRect(){},beginPath(){},moveTo(){},lineTo(){},closePath(){},fill(){},stroke(){},save(){},restore(){},translate(){},scale(){},measureText(txt:string){return{width:txt.length*8};},fillText(txt:string){texts.push(txt);}};
 const hits=drawLiveCampus(cx as never,3200,2200,{rows:projects,zoom,pan,density:1,labels:{home:'You',other:'Other',unknown:'unknown',pm:s=>`PM ${s}`,workers:n=>n===null?'terminals unknown':`terminals ${n}`}});
 return {texts,hits};
}
test('live rendering updates from actual PM/terminal facts, never promotes assignment or missing source',()=>{
 const running=[{...rows[0]!,facts:fact},...rows.slice(1)];
 expect(liveCampusLayout(running).observed.map(job=>job.worker.id)).toEqual(['actual']);
 const before=render(running).texts;expect(before).toContain('PM running · terminals 1');expect(before).toContain('Codex · 1');expect(before).not.toContain('Claude · 1');
 expect(before).toContain('Project 24');expect(before).not.toContain('merged');
 const absent=[{...rows[0]!,facts:{...fact,pm:{state:'unobserved' as const,observed_at:null},workers_observed_at:null,workers:[]}},...rows.slice(1)];
 expect(liveCampusLayout(absent).observed).toEqual([]);
 const after=render(absent).texts;expect(after).toContain('PM unobserved · terminals unknown');expect(after).not.toContain('Codex · 1');expect(after).not.toContain('PM idle · terminals 0');
});

test('the painted frame returns exact hit targets without reclassifying observed workers',()=>{
 let classifications=0;
 const projects=Array.from({length:128},(_,i):FactoryLiveRow=>({repo:{id:`repo_${i}`,label:`Project ${i}`},observation:null,
  facts:{...fact,repository_id:String(i+1),operator_repository_id:`repo_${i}`,workers:[{...fact.workers[0]!,id:`worker_${i}`,get agent(){classifications++;return 'Codex';}}]}}));
 for(const [zoom,pan] of [[1,{x:0,y:0}],[2,{x:30,y:-40}],[0.5,{x:0,y:0}]] as const){
  const expected=liveCampusHits(projects,3200,2200,zoom,pan);
  classifications=0;
  const {hits}=render(projects,zoom,pan);
  expect(hits).toEqual(expected);
  expect(classifications).toBe(projects.length);
  expect(pickLiveCampus(hits,hits[72]!)).toBe(projects[72]!.repo.id);
 }
 expect(render([]).hits).toEqual([]);
});
