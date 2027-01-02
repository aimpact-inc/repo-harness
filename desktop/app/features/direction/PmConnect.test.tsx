import {expect,open,test} from "nsh/test";
import {localProjectPmId,projectPmConfigRevision,type ProjectPmSettingsView} from "@rh/core/board/pm-configuration";
import {pmDefaultBrainRevision} from "@rh/core/operator/pm-default-brain";
import {translate} from "../../i18n";

const PATH="/api/v1/repositories/repo_0123456789abcdef/pm-configuration";
const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const brain={harness:"claude",model:"claude-sonnet",preferred:true};
const initial:ProjectPmSettingsView={registration_id:"repo_0123456789abcdef",repository_id:"42",github:"owner/repo",config_revision:`sha256:${"a".repeat(64)}`,pm_config_revision:null,pm:null};
const pm={repository:"owner/repo",repository_database_id:42,pm_id:"pm-42",bot_id:null,brains:[{harness:brain.harness,model:brain.model}]};
const configured:ProjectPmSettingsView={...initial,config_revision:`sha256:${"b".repeat(64)}`,pm,pm_config_revision:projectPmConfigRevision(pm)};
const ok=(value:unknown)=>({status:200,body:JSON.stringify(value)});
const refused=(code:string,status:number)=>({status,body:JSON.stringify({error:{code,message:"The project PM configuration request was refused.",next_action:"Read the selected project again."}})});

const DEFAULTS="/api/v1/pm-default-brain";
const second={harness:"codex",model:"codex-model",preferred:false};
interface Call {path:string;body:Record<string,any>}
/** One project of the service. `stored` is its PM, `standing` the PM that this computer starts with. */
function service(input:{stored?:boolean;standing?:typeof brain|null;choices?:()=>readonly (typeof brain)[];apply?:(body:Record<string,any>,project:{stored:boolean})=>unknown;read?:(body:Record<string,any>)=>unknown}={}) {
  const project={stored:input.stored??false},calls:Call[]=[];
  const standing=input.standing===undefined?brain:input.standing;
  const plain=standing===null?null:{harness:standing.harness,model:standing.model};
  const modules={"repo-harness-native":{
    // Leave the synchronous native UUID export intact; function stubs return promises in NSH test.
    "OperatorHost.postWrite":(path:string,raw:string)=>{
      const body=JSON.parse(raw);calls.push({path,body});
      if(path===`${DEFAULTS}/read`)return ok({revision:pmDefaultBrainRevision(plain),brain:plain,choices:[],runtimes:[]});
      if(path===`${DEFAULTS}/apply`)return ok({revision:pmDefaultBrainRevision(body.brain),brain:body.brain,changed:true});
      if(path===`${PATH}/read`){
        const other=input.read?.(body);if(other)return other;
        const settings=project.stored?configured:initial;
        return ok(body.discover_brains?{settings,choices:input.choices?.()??[brain,second],default_brain:plain}:settings);
      }
      expect(path).toBe(`${PATH}/apply`);expect(body.request_id).toMatch(UUID_V4);
      const other=input.apply?.(body,project);if(other)return other;
      project.stored=true;return ok({...configured,changed:true});
    }}};
  return {modules,calls,project,applies:()=>calls.filter(call=>call.path===`${PATH}/apply`).map(call=>call.body),looks:()=>calls.filter(call=>call.body.discover_brains===true).length};
}
const page=(modules:object,network:object={})=>open("./PmConnect.fixture.tsx",{width:920,height:620,modules,network} as never);
const connected=(app:Awaited<ReturnType<typeof page>>)=>app.waitUntil(()=>app.texts("id:pm-connected-count").includes("1"));

test("a project without a PM gets the one of this computer without a question",async()=>{
  const own=service();
  const app=await page(own.modules);
  await connected(app);
  expect(own.applies().map(body=>[body.expected_revision,body.brains])).toEqual([[initial.config_revision,[{harness:brain.harness,model:brain.model}]]]);
  expect(app.shows("id:pm-brains")).toBe(false);
  expect(own.calls.some(call=>call.path.startsWith(DEFAULTS))).toBe(false);
});

test("a slow look at the agents writes nothing for a project that the reader has left",async()=>{
  let release=()=>{},looking=false;
  const own=service({read:body=>body.discover_brains?new Promise(resolve=>{looking=true;release=()=>resolve(ok({settings:initial,choices:[brain],default_brain:{harness:brain.harness,model:brain.model}}));}):undefined});
  const app=await page(own.modules);
  await app.waitUntil(()=>looking);
  await app.press("id:pm-leave");
  release();await app.wait(50);
  expect(own.applies()).toEqual([]);
  expect(app.texts("id:pm-connected-count")).toEqual(["0"]);
});

test("the PM that a project has is never replaced, and no agent is looked for",async()=>{
  const own=service({stored:true});
  const app=await page(own.modules);
  await connected(app);
  expect(own.applies()).toEqual([]);
  expect(own.looks()).toBe(0);
});

test("when nobody was chosen on this computer, one press chooses for this project and for the next ones",async()=>{
  const own=service({standing:null});
  const app=await page(own.modules);
  await app.waitFor("id:pm-connect-use");
  expect(own.applies()).toEqual([]);
  expect(app.accessibility("id:pm-brain-claude")?.selected).toBe(true);
  await app.press("id:pm-brain-codex");
  await app.press("id:pm-connect-use");
  await connected(app);
  expect(own.applies().map(body=>body.brains)).toEqual([[{harness:second.harness,model:second.model}]]);
  await app.waitUntil(()=>own.calls.some(call=>call.path===`${DEFAULTS}/apply`));
  expect(own.calls.filter(call=>call.path===`${DEFAULTS}/apply`).map(call=>call.body.brain)).toEqual([{harness:second.harness,model:second.model}]);
});

test("when the PM of this computer is gone, the project asks and the stored choice stays",async()=>{
  const own=service({choices:()=>[second]});
  const app=await page(own.modules);
  await app.press("id:pm-connect-use");
  await connected(app);
  expect(own.applies().map(body=>body.brains)).toEqual([[{harness:second.harness,model:second.model}]]);
  expect(own.calls.some(call=>call.path===`${DEFAULTS}/apply`)).toBe(false);
});

test("without an agent the page says so in one line and leads to Environment",async()=>{
  let installed=false;
  const own=service({choices:()=>installed?[brain]:[]});
  const app=await page(own.modules);
  await app.waitFor(`text:${translate("en","pm.onboard.nobodyTitle")}`);
  await app.press("id:pm-connect-environment");
  expect(app.texts("id:pm-connect-route")).toEqual(["environment"]);
  installed=true;
  await app.press("id:pm-connect");
  await connected(app);
});

test("a recorded no-write refusal permits a fresh request after repair and discovery of the unchanged revision",async()=>{
  let repaired=false;
  const own=service({apply:()=>repaired?undefined:refused("write_unavailable",503)});
  const app=await page(own.modules);
  await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  repaired=true;
  await app.press("id:pm-connect");
  await connected(app);
  const ids=own.applies().map(body=>body.request_id);
  expect(ids).toHaveLength(2);expect(ids[0]).not.toBe(ids[1]);
});

test("unknown outcome keeps the original request id and later live configuration readback resolves it without writing again",async()=>{
  const own=service({apply:()=>refused("reconcile_required",409)});
  const app=await page(own.modules);
  await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  await app.press("id:pm-connect");
  await app.waitUntil(()=>own.applies().length===2);
  await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  const ids=own.applies().map(body=>body.request_id);
  expect(ids[0]).toBe(ids[1]);
  own.project.stored=true;
  await app.press("id:pm-connect");
  await connected(app);
  expect(own.applies()).toHaveLength(2);
});

const localId="local-"+"a".repeat(64);
const localPm={kind:"local" as const,repository:null,repository_database_id:null,local_repository_id:localId,pm_id:localProjectPmId(localId),bot_id:null,brains:[{harness:brain.harness,model:brain.model}]};
const localInitial:ProjectPmSettingsView={...initial,repository_id:localId,github:null,pm:null,pm_config_revision:null};
const localConfigured:ProjectPmSettingsView={...localInitial,pm:localPm,pm_config_revision:projectPmConfigRevision(localPm)};
/** GitHub does not answer for this project. Only a local-only read does. */
const withoutGithub=()=>service({
  read:body=>!body.local_only?refused("project_unverified",503)
    :ok(body.discover_brains?{settings:localInitial,choices:[brain],default_brain:{harness:brain.harness,model:brain.model}}:localInitial),
  apply:body=>{expect(body.local_only).toBe(true);return ok({...localConfigured,changed:true});},
});
const facts=(github:string)=>({"http://127.0.0.1:43123/api/v1/repositories/repo_0123456789abcdef/onboarding-facts":{body:JSON.stringify({protocol:1,kind:"repository_onboarding_facts",
  repository_id:"repo_0123456789abcdef",github,tools:{gh:"present",cf:"missing"},github_auth:"unknown",cf_auth:"unknown",actions:[]})}});

test("a project without a remote connects as a local one by itself",async()=>{
  const own=withoutGithub();
  const app=await page(own.modules,facts("local_only"));
  await connected(app);
  expect(own.applies()).toHaveLength(1);
});

test("a project with a remote that does not answer becomes a local one only on a press",async()=>{
  const own=withoutGithub();
  const app=await page(own.modules,facts("configured"));
  await app.waitFor("id:pm-connect-local");
  expect(own.applies()).toEqual([]);
  await app.press("id:pm-connect-local");
  await connected(app);
  expect(own.applies()).toHaveLength(1);
});

test("local conversation reads and sends only through the selected project, labels GitHub actions unavailable",async()=>{
  const path="/api/v1/repositories/repo_0123456789abcdef/pm-chat";
  const repository_id="local-"+ "a".repeat(64),pm_id=localProjectPmId(repository_id);
  const moment="2027-01-01T00:00:00.000Z",prompt="Read the local project";
  const calls:string[]=[];
  let requestId:string|null=null;
  const app=await open("./PmLocalConversation.fixture.tsx",{width:920,height:620,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(url:string,body:string)=>{
      calls.push(url);const request=JSON.parse(body);
      if(url===`${path}/messages`){
        expect(request.text).toBe(prompt);expect(request.quotes).toEqual([]);
        expect(request.request_id).toMatch(UUID_V4);
        requestId=request.request_id;
        return ok({protocol:1,kind:"operator_pm_chat_accepted",turn_id:requestId});
      }
      expect(url).toBe(`${path}/read`);
      const receipt=requestId===null?null:{seq:1,repository_id,pm_id,request_id:requestId,state:"completed",
        attempt_id:"00000000-0000-4000-8000-000000000001",config_revision:`sha256:${"0".repeat(64)}`,
        blocked_reason:null,settlement:{state:"completed",reply:"Local project read.",cleanup:"confirmed",effects:{kind:"none"},distillation:{kind:"no_change"}},
        settled_at:moment,stop_requested_at:null};
      return ok({thread:{repository_id,pm_id,thread_id:"main",mailbox_route:{state:"logical_active"},
        registered_workers:null,entries:receipt?[{receipt,created_at:moment,source:"typed",prompt,worker_thread_id:null,quotes:[]}]:[],
        first_unresolved:null,blocked_by_other_identity:false,next_before_seq:null},approvals:[],...(request.pending?{pending_receipt:receipt}:{})});
    },
  }}});
  await app.waitFor("id:pm-local-scope");
  expect(app.texts("id:pm-local-scope")).toEqual([translate("en","pm.scope.local")]);
  expect(app.shows("id:pm-connect-local")).toBe(false);
  await app.type("id:pm-input",prompt);await app.press("id:pm-send");
  await app.waitFor("text:Local project read.");
  expect(calls.filter(url=>url===`${path}/messages`)).toHaveLength(1);
  expect(calls.every(url=>url===`${path}/messages`||url===`${path}/read`)).toBe(true);
});
