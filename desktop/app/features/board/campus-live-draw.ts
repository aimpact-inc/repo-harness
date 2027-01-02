import type { CanvasRenderingContext2D } from "nsh";
import { campus as c } from "../../theme/campus";
import { campusLayout, type Point, type Station } from "./campus-layout";
import { campusPainter, campusTransform } from "./campus-paint";
import { AGENTS, agentOf, platformName } from "./factory-agents";
import type { FactoryLiveRow } from "./factory-live";
import type { CampusHit } from "./campus-draw";

export const liveColors = {active:c.blue, waits:c.amber, running:c.green, stuck:c.danger, idle:c.roof, stale:c.slate, unobserved:c.steel, unknown:c.steel} as const;
export function liveCampusLayout(rows:readonly FactoryLiveRow[]) {
  const loads = new Map<Station,number>();
  const observed = rows.flatMap((row,i)=>(row.facts?.workers ?? []).filter(worker=>worker.state === "observed" && worker.observed_at !== null).map(worker=>{
    const station:Station=agentOf(worker.agent)?.art ?? "other";
    loads.set(station,(loads.get(station) ?? 0)+1);
    return {row,i,worker,station};
  }));
  return {layout:campusLayout(rows.length,loads),observed};
}

function frameHits(rows:readonly FactoryLiveRow[],layout:ReturnType<typeof campusLayout>,{scale,tx,ty}:ReturnType<typeof campusTransform>):CampusHit[] {
  return layout.factories.map((site,i)=>({id:rows[i]!.repo.id,x:tx+site.x*scale,y:ty+(site.y-5)*scale,radius:58*scale}));
}

export function liveCampusHits(rows:readonly FactoryLiveRow[],width:number,height:number,zoom:number,pan:Point):CampusHit[] {
  const {layout}=liveCampusLayout(rows);
  return frameHits(rows,layout,campusTransform(width,height,layout,zoom,pan));
}
export function pickLiveCampus(hits:readonly CampusHit[],point:Point):string|null {
  return hits.filter(h=>Math.abs(point.x-h.x)<=h.radius && Math.abs(point.y-h.y)<=h.radius)
    .sort((a,b)=>Math.hypot(point.x-a.x,point.y-a.y)-Math.hypot(point.x-b.x,point.y-b.y))[0]?.id ?? null;
}

/** Present-tense scene only. No PR stage, parcel, smoke, timer, flight or invented idle workers. */
export function drawLiveCampus(cx:CanvasRenderingContext2D,width:number,height:number,frame:{
  rows:readonly FactoryLiveRow[];zoom:number;pan:Point;density:number;
  labels:{home:string;other:string;unknown:string;pm:(state:string)=>string;workers:(count:number|null)=>string};
}):CampusHit[] {
  const {rows,labels}=frame;
  const {layout,observed}=liveCampusLayout(rows);
  const transform=campusTransform(width,height,layout,frame.zoom,frame.pan);
  const {scale,tx,ty}=transform;
  // Hit targets come from the same geometry and transform as the painted frame.
  const hits=frameHits(rows,layout,transform);
  cx.fillStyle=c.night;cx.fillRect(0,0,width,height);
  if(!rows.length||scale<=0)return hits;
  cx.save();cx.translate(tx,ty);cx.scale(scale,scale);
  const {rect,tile,block,sprite,plate,route,path,windows,backdrop}=campusPainter(cx,{scale,tx,ty,density:frame.density,home:layout.home});
  backdrop(layout.width,layout.height);
  const {home,factories,stations}=layout;
  for(const site of factories){const road=route(home,site);path(road,c.edge,28);path(road,c.road,23);}
  const color=(i:number)=>c.repositories[i%c.repositories.length]!;
  // Static route means an actually observed seat belonging to the repository, never a predicted or moving task.
  for(const job of observed)path(route(factories[job.i]!,stations.get(job.station)!),color(job.i),3);
  block(home.x,home.y,27,6,c.slate,c.road,c.shadow);block(home.x,home.y-6,19,26,c.wall,c.road,c.shadow);
  block(home.x,home.y-32,13,17,c.steel,c.shadow,c.slate);plate(labels.home,home.x,home.y+31);
  factories.forEach((site,i)=>{
    const row=rows[i]!,{x,y}=site;
    const bbs=row.observation?.state ?? "unknown";
    const pm=row.facts?.pm.state ?? "unobserved";
    const known=bbs!=="stale"&&bbs!=="unknown"&&bbs!=="unobserved";
    const roof=liveColors[bbs];
    block(x,y,27,5,c.slate,c.road,c.shadow);block(x,y-6,19,21,roof,c.wall,c.slate);
    // Only an observed running PM turn illuminates the PM as running; BBS active assignment count does not.
    windows(x,y-4,pm==="running");
    const pmColor=pm==="running"?c.green:pm==="queued"?c.blue:pm==="deferred"?c.amber:pm==="idle"?c.roof:c.steel;
    rect(c.edge,x-4,y-63,9,13);rect(pmColor,x-3,y-62,7,11);
    if(pm==="running"&&scale>=0.6)sprite("boss",x+26,y+19);
    // A distinct marked roof and label keep unavailable and measured zero visibly separate.
    if(!known)plate("?",x,y-48,c.steel);
    plate(row.repo.label,x,y+26,known?color(i):c.steel);
    if(scale>=0.5)plate(labels.pm(pm)+" · "+labels.workers(row.facts?.workers_observed_at?row.facts.workers.filter(w=>w.state==="observed").length:null),x,y+47,c.paper);
  });
  for(const [name,site] of stations){
    // Historical CI/launch stations are intentionally absent from live: no current source supports these facts.
    if(name==="dock"||name==="test")continue;
    const jobs=observed.filter(job=>job.station===name);
    const agent=AGENTS.find(a=>a.art===name);
    block(site.x,site.y,site.radius,6,c.shadow,c.ground,c.road);tile(site.x,site.y-7,site.radius-5,c.slate);
    const side=Math.ceil(Math.sqrt(jobs.length));
    jobs.forEach((job,j)=>{
      const u=(Math.floor(j/side)-(side-1)/2)*27,v=((j%side)-(side-1)/2)*27;
      const x=site.x+u-v,y=site.y+(u+v)/2+6;
      tile(x,y-10,13,color(job.i));
      if(agent&&scale>=0.6)sprite(agent.art,x,y);
      else if(scale>=0.6)plate("?",x,y-14,c.steel);
      // Herdr status is optional and its actual literal is preserved at high zoom; no presence-to-running inference.
      const status=job.worker.status;
      const dot=status==="working"?c.green:status==="waiting"?c.amber:status==="idle"?c.roof:c.steel;
      rect(c.edge,x-4,y-3,8,8);rect(dot,x-3,y-2,6,6);
      if(jobs.length===1&&scale>=0.8)plate(status??labels.unknown,x,y+13,c.paper);
    });
    // No count or idle claim for an unobserved/empty family. All visible sprites are real observations.
    plate((agent?platformName(agent):labels.other)+(jobs.length?` · ${jobs.length}`:""),site.x,site.y+site.radius+6,jobs.length?c.paper:c.steel);
  }
  cx.restore();
  return hits;
}
