import {expect,open,test} from "nsh/test";
import {projectPmConfigRevision} from "@rh/core/board/pm-configuration";
import {pmDefaultBrainRevision} from "@rh/core/operator/pm-default-brain";
import {workerSeatId} from "@rh/core/board/worker-seat-id";
import {routeLine} from "../board/seat-words";
import {currentSeatsConfig, DEFAULT_SEATS_CONFIG, CURRENT_ROLE_SEAT_IDS, SEAT_RUNTIMES, SEAT_TOOLS} from "@rh/core/board/seats-settings";
const PATH="/api/v1/pm-default-brain";
const FIRST="repo_0123456789abcdef";
const nativeUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const choices=[{harness:"codex",model:"codex-model",preferred:true},{harness:"claude",model:"claude-model",preferred:false}];
const noPm={status:503,body:"{}"};
const ok=(value:unknown)=>({status:200,body:JSON.stringify(value)});
test("project selection precedes runtime discovery; real explicit nonpreferred model saved once and unknown reconciled by read",async()=>{
  let brain:null|{harness:string;model:string}=null;
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      if(path.endsWith("/pm-configuration/read"))return noPm;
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
  await app.waitFor("id:pm-onboard-brain-claude");
  expect(calls.length).toBe(2);
  // The runtime's own default is chosen at first, and a press on another card only changes the answer.
  expect(app.accessibility("id:pm-onboard-brain-codex")?.selected).toBe(true);
  await app.press("id:pm-onboard-brain-claude");
  expect(app.accessibility("id:pm-onboard-brain-claude")?.selected).toBe(true);
  expect(calls.length).toBe(2);
  await app.press("id:pm-onboard-brain-use");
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
      if(path.endsWith("/pm-configuration/read"))return noPm;
      if(path!==PATH+"/read")writes++;
      const discovering=JSON.parse(body).discover_brains===true;
      if(discovering)reads++;
      return ok({revision:"absent",brain:null,choices:discovering&&installed?choices:[],
        runtimes:discovering&&installed?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-environment");
  expect(reads).toBe(1);
  await app.press("id:pm-onboard-environment");
  await app.waitUntil(()=>app.texts("id:onboard-route").includes("environment"));
  installed=true;
  await app.press("id:pm-onboard-return-fixture");
  await app.waitFor("id:pm-onboard-brain-claude");
  expect(reads).toBe(2);
  expect(app.shows("id:pm-onboard-project-"+FIRST)).toBe(false);
  expect(app.shows("id:pm-onboard-brain-use")).toBe(true);
  expect(writes).toBe(0);
});
test("existing local default leaves every project unchanged",async()=>{
  let writes=0;
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string)=>{if(path.endsWith("/pm-configuration/read"))return noPm;if(path!==PATH+"/read")writes++;return ok({revision:pmDefaultBrainRevision({harness:"claude",model:"claude-model"}),brain:{harness:"claude",model:"claude-model"},choices:[],runtimes:[]});},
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
        if(path.endsWith("/pm-configuration/read"))return noPm;
      const input=JSON.parse(body);calls.push({path,body:input});
        if(path===PATH+"/read")return ok({revision:"absent",brain:null,choices:input.discover_brains?choices:[],runtimes:input.discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]});
        expect(typeof input.request_id==="string"&&nativeUuid.test(input.request_id)).toBe(true);
        if(path===PATH+"/apply")return ok({revision:pmDefaultBrainRevision(input.brain),brain:input.brain,changed:true});
        expect(path).toBe("/api/v1/settings/seats");expect(input.expected_revision).toBe("absent");
        const workerId=workerSeatId({runtime:"claude",model:"claude-model",effort:null});
        expect(input.seats.workers[workerId]).toMatchObject({runtime:"claude",model:"claude-model"});
        for(const tier of ["deep","normal","fast","frontend"])expect(input.seats.routing[tier]).toEqual([{seat:workerId,priority:1}]);
        expect(input.seats.gatekeeper).toMatchObject({runtime:"claude",model:"claude-model"});
        return ok({config_revision:"sha256:"+"a".repeat(64),changed_keys:["seats.workers","seats.routing"]});
      },
    }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-use");
  await app.waitFor("id:pm-onboard-team-writers");
  // One press saves what the rows show. Codex is off here, so no row offers it.
  const line=routeLine({runtime:"claude",model:"claude-model",effort:null});
  expect(app.texts("id:pm-onboard-team-writers").join(" ")).toContain(line);
  expect(app.texts("id:pm-onboard-team-gatekeeper").join(" ")).toContain(line);
  expect(app.texts("id:pm-onboard-seats").join(" ")).not.toContain("Codex ·");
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
        if(path.endsWith("/pm-configuration/read"))return noPm;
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
  await app.waitFor("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-use");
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
      if(path.endsWith("/pm-configuration/read"))return noPm;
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
  await app.waitFor("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-claude");
  await app.press("id:pm-onboard-brain-use");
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

test("a newer sidebar project wins when the preceding discovery finishes late",async()=>{
  const SECOND="repo_fedcba9876543210";
  const inventory=(brain:null|{harness:string;model:string})=>ok({revision:pmDefaultBrainRevision(brain),brain,choices,
    runtimes:choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]}))});
  let release:(value:ReturnType<typeof ok>)=>void=()=>{};
  let looks=0,writes=0;
  const waiting=new Promise<ReturnType<typeof ok>>(resolve=>{release=resolve;});
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      if(path.endsWith("/pm-configuration/read"))return noPm;
      const input=JSON.parse(body);
      if(path===PATH+"/read")return input.discover_brains===true?(++looks===1?waiting:inventory(null)):ok({revision:"absent",brain:null,choices:[],runtimes:[]});
      if(path===PATH+"/apply"){writes++;return ok({revision:pmDefaultBrainRevision(input.brain),brain:input.brain,changed:true});}
      return {status:503,body:"{}"};
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-open-first-fixture");
  await app.waitUntil(()=>looks===1);
  await app.press("id:pm-onboard-open-second-fixture");
  release(inventory(null));
  await app.waitUntil(()=>app.texts("id:pm-onboarding").join(" ").includes("Second"));
  await app.waitFor("id:pm-onboard-brain-use");
  expect(looks).toBe(1); // The inventory belongs to the host, not to project A.
  expect(writes).toBe(0);
  await app.press("id:pm-onboard-brain-use");
  await app.waitFor("id:pm-onboard-seats-skip");
  await app.press("id:pm-onboard-seats-skip");
  await app.waitUntil(()=>app.texts("id:onboard-connected").includes(SECOND));
  expect(writes).toBe(1);
});

test("a delayed discovery from a replaced host epoch cannot populate the choices of the next one",async()=>{
  const inventory=(list:typeof choices)=>ok({revision:"absent",brain:null,choices:list,runtimes:list.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]}))});
  let release:(value:ReturnType<typeof ok>)=>void=()=>{};
  let looks=0,writes=0;
  const waiting=new Promise<ReturnType<typeof ok>>(resolve=>{release=resolve;});
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      if(path.endsWith("/pm-configuration/read"))return noPm;
      if(path!==PATH+"/read")writes++;
      if(JSON.parse(body).discover_brains===true)return ++looks===1?waiting:inventory([choices[0]!]);
      return ok({revision:"absent",brain:null,choices:[],runtimes:[]});
    },
  }}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitUntil(()=>looks===1);
  await app.press("id:pm-onboard-host-fixture");
  // The project is open now, so the new host asks about it again with its own look.
  await app.waitFor("id:pm-onboard-brain-codex");
  release(inventory(choices));
  await app.wait(50);
  expect(app.shows("id:pm-onboard-brain-claude")).toBe(false);
  expect(app.shows("id:pm-onboard-brain-codex")).toBe(true);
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
        if(path.endsWith("/pm-configuration/read"))return noPm;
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
  await app.waitFor("id:pm-onboard-brain-claude");
  expect(calls.filter(call=>call.path==="/api/v1/repositories/create").length).toBe(1);
  expect(calls.filter(call=>call.path===PATH+"/read"&&call.body.discover_brains===true).length).toBe(1);
  expect(calls.filter(call=>call.path.includes("shell-open")).length).toBe(0);
});

const quiet={"repo-harness-native":{"OperatorHost.postWrite":(path:string,body:string)=>path===PATH+"/read"
  ?ok({revision:"absent",brain:null,choices:JSON.parse(body).discover_brains?choices:[],runtimes:JSON.parse(body).discover_brains?choices.map(choice=>({harness:choice.harness,installation:"installed",pm_connectable:true,seat_runtime:choice.harness,seat_models:[choice.model]})):[]})
  :{status:500,body:"{}"}}};
test("a project that is already open is the answer: the page asks for its PM and follows the sidebar",async()=>{
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:quiet});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-open-first-fixture");
  await app.waitFor("id:pm-onboard-brain-use");
  expect(app.shows("id:pm-onboard-projects")).toBe(false);
  expect(app.texts("id:pm-onboarding").join(" ")).toContain("First");
  await app.press("id:pm-onboard-open-second-fixture");
  await app.waitUntil(()=>app.texts("id:pm-onboarding").join(" ").includes("Second"));
  // Another project is a quiet press away, and its card moves the title bar with it.
  await app.press("id:pm-onboard-back");
  await app.waitFor("id:pm-onboard-projects");
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitFor("id:pm-onboard-brain-use");
  expect(app.texts("id:pm-onboarding").join(" ")).toContain("First");
  // A restart lands on the open project at once.
  await app.press("id:pm-onboard-restart-fixture");
  await app.waitFor("id:pm-onboard-brain-use");
  expect(app.shows("id:pm-onboard-projects")).toBe(false);
});
test("many projects show the first nine, and the rest with a search after one press",async()=>{
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:quiet});
  await app.press("id:pm-onboard-many-fixture");
  await app.waitFor("id:pm-onboard-all-projects");
  const cards=()=>app.texts("id:pm-onboard-projects").join(" ").match(/First|Second|project-\d+/gu)??[];
  expect(cards()).toHaveLength(9);
  await app.press("id:pm-onboard-all-projects");
  expect(cards()).toHaveLength(20);
  await app.type("id:pm-onboard-search","project-17");
  expect(cards()).toEqual(["project-17"]);
});
test("the page owns the screen until Later",async()=>{
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:quiet});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  expect(app.texts("id:onboard-shown")).toEqual(["true"]);
  await app.press("id:pm-onboard-defer");
  await app.waitUntil(()=>app.texts("id:onboard-shown").includes("false"));
  expect(app.shows("id:pm-onboarding")).toBe(false);
});
test("a project that has its own PM keeps its page, and the next one without a PM is asked",async()=>{
  const reads:string[]=[];
  const pm={repository:"example/first",repository_database_id:101,pm_id:"pm",bot_id:null,brains:[{harness:"claude",model:"claude-model"}]};
  const app=await open("./PmOnboarding.fixture.tsx",{width:900,height:720,modules:{"repo-harness-native":{"OperatorHost.postWrite":(path:string,body:string)=>{
    if(path.endsWith("/pm-configuration/read")&&path.includes(FIRST))return ok({registration_id:FIRST,repository_id:"101",github:"example/first",pm,
      pm_config_revision:projectPmConfigRevision(pm as never),config_revision:"sha256:"+"a".repeat(64)});
    if(path===PATH+"/read"&&JSON.parse(body).discover_brains===true)reads.push(path);
    return quiet["repo-harness-native"]["OperatorHost.postWrite"](path,body);
  }}}});
  await app.waitFor("id:pm-onboard-project-"+FIRST);
  await app.press("id:pm-onboard-project-"+FIRST);
  await app.waitUntil(()=>app.texts("id:onboard-shown").includes("false"));
  expect(app.texts("id:onboard-route")).toEqual(["pm"]);
  expect(reads).toEqual([]);
  await app.press("id:pm-onboard-open-second-fixture");
  await app.waitFor("id:pm-onboard-brain-use");
  expect(app.texts("id:pm-onboarding").join(" ")).toContain("Second");
  expect(reads).toHaveLength(1);
});
