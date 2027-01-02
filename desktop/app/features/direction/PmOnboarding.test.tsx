import {expect,open,test} from "nsh/test";
import {pmDefaultBrainRevision} from "@rh/core/operator/pm-default-brain";
import {workerSeatId} from "@rh/core/board/worker-seat-id";
import {routeLine} from "../board/seat-words";
import {currentSeatsConfig, DEFAULT_SEATS_CONFIG, CURRENT_ROLE_SEAT_IDS, SEAT_RUNTIMES, SEAT_TOOLS} from "@rh/core/board/seats-settings";

const PATH="/api/v1/pm-default-brain";
const O="http://127.0.0.1:43123";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
type Brain={harness:string;model:string};
const choices=[{harness:"codex",model:"codex-model",preferred:true},{harness:"claude",model:"claude-model",preferred:false}];
const ok=(value:unknown)=>({status:200,body:JSON.stringify(value)});
const inventory=(brain:Brain|null,list:typeof choices)=>ok({revision:pmDefaultBrainRevision(brain),brain,choices:list,
  runtimes:list.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]}))});
interface Call {path:string;body:Record<string,any>}
/** The stored PM of this computer, and the agents on it. `refuse` loses the answer of the first write. */
function service(input:{brain?:Brain|null;list?:()=>typeof choices;lost?:boolean;more?:(path:string,body:Record<string,any>)=>unknown}={}) {
  const state={brain:input.brain??null as Brain|null,calls:[] as Call[]};
  const modules={"repo-harness-native":{
    "OperatorHost.chooseRepository":()=>({ok:true,cancelled:false,value:"/tmp/project-parent"}),
    "OperatorHost.postWrite":(path:string,raw:string)=>{
      const body=JSON.parse(raw);state.calls.push({path,body});
      if(path===PATH+"/read")return inventory(state.brain,body.discover_brains?(input.list?.()??choices):[]);
      if(path===PATH+"/apply"){
        expect(UUID.test(body.request_id)).toBe(true);state.brain=body.brain;
        return input.lost?{status:409,body:JSON.stringify({error:{code:"reconcile_required",message:"Unknown",next_action:"Check"}})}
          :ok({revision:pmDefaultBrainRevision(body.brain),brain:body.brain,changed:true});
      }
      return input.more?.(path,body)??{status:503,body:"{}"};
    }}};
  const to=(path:string)=>state.calls.filter(call=>call.path===path);
  return {state,modules,to,looks:()=>to(PATH+"/read").filter(call=>call.body.discover_brains===true).length};
}
const page=(modules:object,network:object={})=>open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules,network} as never);
const seatConfig=currentSeatsConfig(DEFAULT_SEATS_CONFIG);
const seatSettings=(enabled:readonly string[],models:readonly Brain[])=>{
  const range={models:models.map(({harness,model})=>({runtime:harness,model})),tools:SEAT_TOOLS};
  return {protocol:1,kind:"operator_seats_settings",config:{revision:"absent",...seatConfig},defaults:seatConfig,
    ranges:{runtimes:SEAT_RUNTIMES.map(id=>({id,enabled:enabled.includes(id),effort:true})),efforts:["low","high"],agy_models:null,seats:Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id=>[id,range])),worker:range}};
};

test("the first use asks for the PM, then the team, then the first project, and writes each answer once",async()=>{
  const own=service({more:(path,body)=>{
    if(path!=="/api/v1/settings/seats")return undefined;
    expect(body.expected_revision).toBe("absent");
    const worker=workerSeatId({runtime:"claude",model:"claude-model",effort:null});
    for(const tier of ["deep","normal","fast","frontend"])expect(body.seats.routing[tier]).toEqual([{seat:worker,priority:1}]);
    expect(body.seats.gatekeeper).toMatchObject({runtime:"claude",model:"claude-model"});
    return ok({config_revision:"sha256:"+"a".repeat(64),changed_keys:["seats.workers","seats.routing"]});
  }});
  const app=await page(own.modules,{[`${O}/api/v1/settings/seats`]:{body:JSON.stringify(seatSettings(["claude"],[{harness:"claude",model:"claude-model"}]))}});
  await app.waitFor("id:pm-onboard-brain-use");
  expect(app.texts("id:onboard-shown")).toEqual(["true"]);
  // The agent's own default stands first, and a press on another card only changes the answer.
  expect(app.accessibility("id:pm-brain-codex")?.selected).toBe(true);
  await app.press("id:pm-brain-claude");
  expect(app.accessibility("id:pm-brain-claude")?.selected).toBe(true);
  expect(own.to(PATH+"/apply")).toEqual([]);
  await app.press("id:pm-onboard-brain-use");
  await app.waitFor("id:pm-onboard-team-writers");
  expect(own.to(PATH+"/apply").map(call=>call.body.brain)).toEqual([{harness:"claude",model:"claude-model"}]);
  // Codex is off here, so no row offers it.
  expect(app.texts("id:pm-onboard-team-writers").join(" ")).toContain(routeLine({runtime:"claude",model:"claude-model",effort:null}));
  expect(own.to("/api/v1/settings/seats")).toEqual([]);
  await app.press("id:pm-onboard-seats-save");
  await app.waitFor("id:pm-onboard-open-folder");
  expect(own.to("/api/v1/settings/seats").length).toBe(1);
  expect(own.looks()).toBe(1);
});

test("with a project nothing is asked, whether a PM was chosen on this computer or not",async()=>{
  for(const fixture of ["project-fixture","stale-fixture"]){
    const own=service();
    const app=await page(own.modules);
    await app.waitFor("id:pm-onboard-brain-use");
    await app.press(`id:${fixture}`);
    await app.waitUntil(()=>app.texts("id:onboard-shown").includes("false"));
    expect(app.shows("id:pm-onboarding")).toBe(false);
    expect(own.to(PATH+"/apply")).toEqual([]);
  }
});

test("a lost answer is checked by a read, and a restart goes on from what is stored",async()=>{
  const own=service({lost:true});
  const app=await page(own.modules);
  await app.waitFor("id:pm-brain-claude");
  await app.press("id:pm-brain-claude");
  await app.press("id:pm-onboard-brain-use");
  await app.waitFor("id:pm-onboard-retry");
  // The answer that was sent cannot change before the check.
  expect(app.accessibility("id:pm-brain-codex")?.disabled).toBe(true);
  await app.press("id:pm-onboard-retry");
  await app.waitFor("id:pm-onboard-seats-skip");
  expect(own.to(PATH+"/apply").length).toBe(1);
  await app.press("id:restart-fixture");
  await app.waitFor("id:pm-onboard-open-folder");
  expect(own.to(PATH+"/apply").length).toBe(1);
  expect(own.looks()).toBe(1);
});

test("without an agent the page leads to Environment, and looks again on the way back",async()=>{
  let installed=false;
  const own=service({list:()=>installed?choices:[]});
  const app=await page(own.modules);
  await app.waitFor("id:pm-onboard-environment");
  await app.press("id:pm-onboard-environment");
  await app.waitUntil(()=>app.texts("id:onboard-route").includes("environment"));
  expect(app.shows("id:pm-onboarding")).toBe(false);
  installed=true;
  await app.press("id:home-fixture");
  await app.waitFor("id:pm-onboard-brain-use");
  expect(own.looks()).toBe(2);
  expect(own.to(PATH+"/apply")).toEqual([]);
});

test("a runtime joins the team only on its own press",async()=>{
  const own=service({more:(path,body)=>{
    if(path!=="/api/v1/settings/agents")return undefined;
    expect(body.changes).toEqual([{runtime:"claude",enabled:true,uses:[]}]);
    return ok({config_revision:"sha256:"+"a".repeat(64),changed_keys:["agents.enabled"]});
  }});
  const agents={protocol:2,kind:"operator_agents_settings",config:{revision:"absent",enabled:[],uses:{review:[]}},
    runtimes:{status:"ready",reason:null,collected_at:"2027-01-02T00:00:00.000Z",entries:[
      {id:"claude",group:"default",installation:{kind:"available",via:"executable",version:null},review_supported:true},
      {id:"codex",group:"default",installation:{kind:"not_found"},review_supported:true}]}};
  const app=await page(own.modules,{[`${O}/api/v1/settings/seats`]:{body:JSON.stringify(seatSettings([],[]))},[`${O}/api/v1/settings/agents`]:{body:JSON.stringify(agents)}});
  await app.waitFor("id:pm-onboard-brain-use");
  await app.press("id:pm-onboard-brain-use");
  await app.waitFor("id:pm-onboard-enable-claude");
  expect(own.to("/api/v1/settings/agents")).toEqual([]);
  await app.press("id:pm-onboard-enable-claude");
  await app.waitUntil(()=>own.to("/api/v1/settings/agents").length===1);
  expect(own.to("/api/v1/settings/seats")).toEqual([]);
});

test("a slow look of the host before cannot fill the choices of the next one",async()=>{
  let release:(value:ReturnType<typeof ok>)=>void=()=>{};
  const waiting=new Promise<ReturnType<typeof ok>>(resolve=>{release=resolve;});
  let looks=0;
  const app=await page({"repo-harness-native":{"OperatorHost.postWrite":(_path:string,body:string)=>
    JSON.parse(body).discover_brains!==true?inventory(null,[]):++looks===1?waiting:inventory(null,[choices[0]!])}});
  await app.waitUntil(()=>looks===1);
  await app.press("id:host-fixture");
  await app.waitFor("id:pm-brain-codex");
  release(inventory(null,choices));
  await app.wait(50);
  expect(app.shows("id:pm-brain-claude")).toBe(false);
});

test("the first project is created once, and opens without a second question",async()=>{
  const created="repo_1234567890abcdef";
  const own=service({brain:{harness:"claude",model:"claude-model"},more:(path,body)=>{
    if(path!=="/api/v1/repositories/create")return undefined;
    expect(body).toMatchObject({parent:"/tmp/project-parent",name:"my-app"});
    return ok({repository_id:created,path:"/tmp/project-parent/my-app"});
  }});
  const app=await page(own.modules,{[`${O}/api/v1/repositories`]:{body:JSON.stringify({protocol:1,kind:"operator_repositories",repositories:[{repository_id:created,display_name:"my-app"}],stale_registrations:0})}});
  await app.waitFor("id:pm-onboard-create-project");
  await app.press("id:pm-onboard-create-project");
  await app.waitFor("id:new-project-create-local");
  expect(app.shows("id:new-project-pm")).toBe(false);
  await app.press("id:new-project-create-local");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(created));
  expect(own.to("/api/v1/repositories/create").length).toBe(1);
  expect(own.looks()).toBe(0);
  await app.waitFor("id:pm-onboard-connectors");
  await app.press("id:pm-onboard-connectors");
  await app.waitUntil(()=>app.texts("id:onboard-route").includes("tools/connectors"));
});

test("the page owns the screen until Later, also after a restart",async()=>{
  const app=await page(service().modules);
  await app.waitFor("id:pm-onboard-defer");
  await app.press("id:pm-onboard-defer");
  await app.waitUntil(()=>app.texts("id:onboard-shown").includes("false"));
  await app.press("id:restart-fixture");
  await app.wait(50);
  expect(app.shows("id:pm-onboarding")).toBe(false);
});
