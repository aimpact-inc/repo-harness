import {expect,open,test} from "nsh/test";
import {pmDefaultBrainRevision} from "@rh/core/operator/pm-default-brain";
import {workerSeatId} from "@rh/core/board/worker-seat-id";
import {routeLine} from "../board/seat-words";
import {currentSeatsConfig, DEFAULT_SEATS_CONFIG, CURRENT_ROLE_SEAT_IDS, SEAT_RUNTIMES, SEAT_TOOLS} from "@rh/core/board/seats-settings";
const PATH="/api/v1/pm-default-brain";
const FIRST="repo_0123456789abcdef";
const nativeUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const choices=[{harness:"codex",model:"codex-model",preferred:true},{harness:"claude",model:"claude-model",preferred:false}];
const ok=(value:unknown)=>({status:200,body:JSON.stringify(value)});
test("project selection precedes runtime discovery; real explicit nonpreferred model saved once and unknown reconciled by read",async()=>{
  let brain:null|{harness:string;model:string}=null;
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      const input=JSON.parse(body);calls.push({path,body:input});
      if(path===PATH+"/read")return ok({revision:pmDefaultBrainRevision(brain),brain,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
      expect(path).toBe(PATH+"/apply");expect(input.brain).toEqual({harness:"claude",model:"claude-model"});expect(typeof input.request_id==="string"&&nativeUuid.test(input.request_id)).toBe(true);
      brain=input.brain;
      return {status:409,body:JSON.stringify({error:{code:"reconcile_required",message:"Unknown",next_action:"Check"}})};
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  expect(calls).toEqual([{path:PATH+"/read",body:{}}]);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  expect(calls.length).toBe(2);
  await app.press("id:pm-onboard-brain-claude-claude-model");
  await app.waitFor("id:pm-onboard-retry");
  await app.press("id:pm-onboard-retry");
  await app.waitFor("id:pm-onboard-seats-skip");
  await app.press("id:pm-onboard-seats-skip");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(FIRST));
  await app.waitFor("id:pm-onboard-connectors");
  await app.press("id:pm-onboard-connectors");
  await app.waitUntil(()=>app.texts("id:onboard-route").includes("tools")&&app.texts("id:onboard-route-item").includes("connectors"));
  expect(calls.filter(c=>c.path===PATH+"/apply").length).toBe(1);
  expect(calls.filter(c=>c.path===PATH+"/read"&&c.body.discover_brains===true).length).toBe(1);
});
test("no installed runtime offers Environment; returning refreshes choices for the same project without writing",async()=>{
  let writes=0,reads=0,installed=false;
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      if(path!==PATH+"/read")writes++;
      const discovering=JSON.parse(body).discover_brains===true;
      if(discovering)reads++;
      return ok({revision:"absent",brain:null,
        choices:discovering&&installed?choices:[],
        runtimes:discovering&&installed?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-refresh-brains");
  expect(reads).toBe(1);
  await app.press("id:pm-onboard-environment");
  await app.waitUntil(()=>app.texts("id:onboard-route").includes("environment"));
  installed=true;
  await app.press("id:pm-onboard-return-fixture");
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  expect(reads).toBe(2);
  expect(app.texts("id:pm-onboard-project-"+FIRST)).toEqual([]);
  expect(writes).toBe(0);
});
test("existing local default leaves every project unchanged",async()=>{
  let writes=0;
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string)=>{if(path!==PATH+"/read")writes++;return ok({revision:pmDefaultBrainRevision({harness:"claude",model:"claude-model"}),brain:{harness:"claude",model:"claude-model"},choices:[],runtimes:[]});},
  }}});
  await app.waitFor("id:onboard-route");
  expect(app.texts("id:pm-onboard-project-"+FIRST)).toEqual([]);
  expect(writes).toBe(0);
});

test("worker routing preferences use the existing settings write, only after an explicit save",async()=>{
  const calls:{path:string;body:Record<string,any>}[]=[];
  const seatConfig=currentSeatsConfig(DEFAULT_SEATS_CONFIG);
  const range={models:[{runtime:"claude",model:"claude-model"}],tools:SEAT_TOOLS};
  const settings={protocol:1,kind:"operator_seats_settings",config:{revision:"absent",...seatConfig},defaults:seatConfig,
    ranges:{runtimes:SEAT_RUNTIMES.map(id=>({id,enabled:id==="claude",effort:true})),efforts:["low","high"],agy_models:null,seats:Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id=>[id,range])),worker:range}};
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,
    network:{"http://127.0.0.1:43123/api/v1/settings/seats":{body:JSON.stringify(settings)}},
    modules:{"repo-harness-native":{
      "OperatorHost.postWrite":(path:string,body:string)=>{
        const input=JSON.parse(body);calls.push({path,body:input});
        if(path===PATH+"/read")return ok({revision:"absent",brain:null,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
        expect(typeof input.request_id==="string"&&nativeUuid.test(input.request_id)).toBe(true);
        if(path===PATH+"/apply")return ok({revision:pmDefaultBrainRevision(input.brain),brain:input.brain,changed:true});
        expect(path).toBe("/api/v1/settings/seats");expect(input.expected_revision).toBe("absent");
        const workerId=workerSeatId({runtime:"claude",model:"claude-model",effort:null});
        expect(input.seats.workers[workerId]).toMatchObject({runtime:"claude",model:"claude-model"});
        expect(input.seats.routing.normal[0]).toMatchObject({seat:workerId,priority:1});
        expect(input.seats.gatekeeper).toMatchObject({runtime:"claude",model:"claude-model"});
        return ok({config_revision:"sha256:"+"a".repeat(64),changed_keys:["seats.workers","seats.routing"]});
      },
    }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  await app.press("id:pm-onboard-brain-claude-claude-model");
  await app.waitFor("id:pm-onboard-seat-claude-claude-model");
  expect(app.texts("id:pm-onboard-seat-codex-codex-model")).toEqual([]);
  expect(app.texts("id:pm-onboard-seat-claude-claude-model").join(" ")).toContain(routeLine({runtime:"claude",model:"claude-model",effort:null}));
  await app.press("id:pm-onboard-seat-claude-claude-model");
  await app.waitFor("id:pm-onboard-blocked-gatekeeper");
  expect(app.accessibility("id:pm-onboard-seats-save")?.disabled).toBe(true);
  expect(calls.filter(call=>call.path==="/api/v1/settings/seats").length).toBe(0);
  await app.press("id:pm-onboard-replace-gatekeeper");
  await app.press("id:pm-onboard-seat-claude-claude-model");
  expect(calls.filter(call=>call.path==="/api/v1/settings/seats").length).toBe(0);
  await app.press("id:pm-onboard-seats-save");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(FIRST));
  expect(calls.filter(call=>call.path==="/api/v1/settings/seats").length).toBe(1);
  expect(new Set(calls.filter(call=>call.path.endsWith("/apply")||call.path==="/api/v1/settings/seats").map(call=>call.body.request_id)).size).toBe(2);
});

test("fresh local config offers an explicit enable for an actually installed Seat runtime, never auto-enables all",async()=>{
  const calls:{path:string;body:Record<string,any>}[]=[];
  const seatConfig=currentSeatsConfig(DEFAULT_SEATS_CONFIG);
  const range={models:[],tools:SEAT_TOOLS};
  const settings={protocol:1,kind:"operator_seats_settings",config:{revision:"absent",...seatConfig},defaults:seatConfig,
    ranges:{runtimes:SEAT_RUNTIMES.map(id=>({id,enabled:false,effort:true})),efforts:["low","high"],agy_models:null,seats:Object.fromEntries(CURRENT_ROLE_SEAT_IDS.map(id=>[id,range])),worker:range}};
  const agents={protocol:2,kind:"operator_agents_settings",config:{revision:"absent",enabled:[],uses:{review:[]}},
    runtimes:{status:"ready",reason:null,collected_at:"2027-01-02T00:00:00.000Z",entries:[
      {id:"claude",group:"default",installation:{kind:"available",via:"executable",version:null},review_supported:true},
      {id:"codex",group:"default",installation:{kind:"not_found"},review_supported:true}
    ]}};
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,
    network:{"http://127.0.0.1:43123/api/v1/settings/seats":{body:JSON.stringify(settings)},"http://127.0.0.1:43123/api/v1/settings/agents":{body:JSON.stringify(agents)}},
    modules:{"repo-harness-native":{
      "OperatorHost.postWrite":(path:string,body:string)=>{
        const input=JSON.parse(body);calls.push({path,body:input});
        if(path===PATH+"/read")return ok({revision:"absent",brain:null,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
        expect(typeof input.request_id==="string"&&nativeUuid.test(input.request_id)).toBe(true);
        if(path===PATH+"/apply")return ok({revision:pmDefaultBrainRevision(input.brain),brain:input.brain,changed:true});
        expect(path).toBe("/api/v1/settings/agents");expect(input.expected_revision).toBe("absent");
        expect(input.changes).toEqual([{runtime:"claude",enabled:true,uses:[]}]);
        return ok({config_revision:"sha256:"+"a".repeat(64),changed_keys:["agents.enabled"]});
      },
    }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  await app.press("id:pm-onboard-brain-claude-claude-model");
  await app.waitFor("id:pm-onboard-enable-claude");
  expect(calls.filter(call=>call.path==="/api/v1/settings/agents").length).toBe(0);
  await app.press("id:pm-onboard-enable-claude");
  await app.waitUntil(()=>calls.some(call=>call.path==="/api/v1/settings/agents"));
  expect(calls.filter(call=>call.path==="/api/v1/settings/agents").length).toBe(1);
  expect(new Set(calls.filter(call=>call.path.endsWith("/apply")||call.path==="/api/v1/settings/agents").map(call=>call.body.request_id)).size).toBe(2);
  expect(calls.filter(call=>call.path==="/api/v1/settings/seats").length).toBe(0);
});

test("after a lost acknowledgement, restarting the onboarding component re-reads the saved default and resumes Seats, then resumes intro without another config write",async()=>{
  let brain:null|{harness:string;model:string}=null;
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      const input=JSON.parse(body);calls.push({path,body:input});
      if(path===PATH+"/read")return ok({revision:pmDefaultBrainRevision(brain),brain,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
      expect(path).toBe(PATH+"/apply");
      expect(typeof input.request_id==="string"&&nativeUuid.test(input.request_id)).toBe(true);
      brain=input.brain;
      return {status:409,body:JSON.stringify({error:{code:"reconcile_required",message:"Unknown",next_action:"Check"}})};
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  await app.press("id:pm-onboard-brain-claude-claude-model");
  await app.waitFor("id:pm-onboard-retry");
  await app.press("id:pm-onboard-restart-fixture");
  await app.waitFor("id:pm-onboard-seats-skip");
  expect(calls.filter(call=>call.path===PATH+"/apply").length).toBe(1);
  await app.press("id:pm-onboard-seats-skip");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(FIRST));
  await app.press("id:pm-onboard-restart-fixture");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(FIRST));
  expect(calls.filter(call=>call.path===PATH+"/apply").length).toBe(1);
});

test("a delayed discovery from a replaced host epoch cannot populate choices or select a project",async()=>{
  let release:(value:ReturnType<typeof ok>)=>void=()=>{};
  let started=false,writes=0;
  const waiting=new Promise<ReturnType<typeof ok>>(resolve=>{release=resolve;});
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      if(path!==PATH+"/read")writes++;
      if(JSON.parse(body).discover_brains===true){started=true;return waiting;}
      return ok({revision:"absent",brain:null,choices:[],runtimes:[]});
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitUntil(()=>started);
  await app.press("id:pm-onboard-host-fixture");
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  release(ok({revision:"absent",brain:null,choices,runtimes:choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]}))}));
  expect(app.texts("id:pm-onboard-brain-claude-claude-model")).toEqual([]);
  expect(writes).toBe(0);
});


test("create local project chooses a parent, performs exactly one typed create, verifies registry and reaches brain even without developer tools",async()=>{
  const created="repo_1234567890abcdef";
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,
    network:{
      "http://127.0.0.1:43123/api/v1/repositories":{body:JSON.stringify({protocol:1,kind:"operator_repositories",repositories:[{repository_id:created,display_name:"my-app"}],stale_registrations:0})},
      [`http://127.0.0.1:43123/api/v1/repositories/${created}/onboarding-facts`]:{body:JSON.stringify({protocol:1,kind:"repository_onboarding_facts",repository_id:created,github:"local_only",tools:{gh:"missing",cf:"missing"},github_auth:"unknown",cf_auth:"unknown",actions:[]})}
    },
    modules:{"repo-harness-native":{
      "OperatorHost.chooseRepository":()=>({ok:true,cancelled:false,value:"/tmp/project-parent"}),
      "OperatorHost.postWrite":(path:string,body:string)=>{
        const input=JSON.parse(body);calls.push({path,body:input});
        if(path==="/api/v1/repositories/create"){
          expect(input).toMatchObject({parent:"/tmp/project-parent",name:"my-app"});
          expect(nativeUuid.test(input.request_id)).toBe(true);
          return ok({repository_id:created,path:"/tmp/project-parent/my-app"});
        }
        expect(path).toBe(PATH+"/read");
        return ok({revision:"absent",brain:null,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
      }
    }}});
  await app.waitFor("id:pm-onboard-create-project");
  await app.press("id:pm-onboard-create-project");
  await app.waitFor("id:new-project-create-local");
  expect(app.shows("id:new-project-plans")).toBe(false);
  await app.press("id:new-project-create-local");
  await app.waitFor("id:pm-onboard-brain-claude-claude-model");
  expect(calls.filter(call=>call.path==="/api/v1/repositories/create").length).toBe(1);
  expect(calls.filter(call=>call.path===PATH+"/read"&&call.body.discover_brains===true).length).toBe(1);
  expect(calls.filter(call=>call.path.includes("shell-open")).length).toBe(0);
});
