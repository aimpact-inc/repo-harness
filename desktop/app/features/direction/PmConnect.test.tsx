import {expect,open,test} from "nsh/test";
import {localProjectPmId,projectPmConfigRevision,type ProjectPmSettingsView} from "@rh/core/board/pm-configuration";
import {translate} from "../../i18n";

const PATH="/api/v1/repositories/repo_0123456789abcdef/pm-configuration";
const UUID_V4=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const brain={harness:"claude",model:"claude-sonnet",preferred:true};
const initial:ProjectPmSettingsView={registration_id:"repo_0123456789abcdef",repository_id:"42",github:"owner/repo",config_revision:`sha256:${"a".repeat(64)}`,pm_config_revision:null,pm:null};
const pm={repository:"owner/repo",repository_database_id:42,pm_id:"pm-42",bot_id:null,brains:[{harness:brain.harness,model:brain.model}]};
const configured:ProjectPmSettingsView={...initial,config_revision:`sha256:${"b".repeat(64)}`,pm,pm_config_revision:projectPmConfigRevision(pm)};
const ok=(value:unknown)=>({status:200,body:JSON.stringify(value)});
const refused=(code:string,status:number)=>({status,body:JSON.stringify({error:{code,message:"The project PM configuration request was refused.",next_action:"Read the selected project again."}})});

test("a recorded no-write refusal permits a fresh request after repair and discovery of the unchanged revision",async()=>{
  let repaired=false, present=false;
  const calls:{path:string;id:string|null}[]=[];
  const recorded=new Map<string,ReturnType<typeof refused>|ReturnType<typeof ok>>();
  const app=await open("./PmConnect.fixture.tsx",{width:920,height:620,modules:{"repo-harness-native":{
    // Leave the synchronous native UUID export intact; function stubs return promises in NSH test.
    "OperatorHost.postWrite":(path:string,body:string)=>{
      const request=JSON.parse(body);calls.push({path,id:request.request_id??null});
      if(path===`${PATH}/read`){expect(request).toEqual({discover_brains:true});return ok({settings:present?configured:initial,choices:[brain],default_brain:{harness:brain.harness,model:brain.model}});}
      expect(path).toBe(`${PATH}/apply`);expect(request.expected_revision).toBe(initial.config_revision);
      expect(request.brains).toEqual([{harness:brain.harness,model:brain.model}]);
      const previous=recorded.get(request.request_id);if(previous)return previous;
      const result=repaired?ok({...configured,changed:true}):refused("write_unavailable",503);
      if(repaired)present=true;
      recorded.set(request.request_id,result);return result;
    },
  }}});
  await app.press("id:pm-connect");
  await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  expect(app.texts("id:pm-connected-count")).toEqual(["0"]);
  repaired=true;
  await app.press("id:pm-connect");
  await app.waitUntil(()=>app.texts("id:pm-connected-count").includes("1"));
  const first=calls[1]?.id,second=calls[3]?.id;
  expect(first).toMatch(UUID_V4);expect(second).toMatch(UUID_V4);expect(second).not.toBe(first);
  expect(calls).toEqual([{path:`${PATH}/read`,id:null},{path:`${PATH}/apply`,id:first},{path:`${PATH}/read`,id:null},{path:`${PATH}/apply`,id:second}]);
  expect(recorded.size).toBe(2);
});

test("unknown outcome keeps the original request id and later live configuration readback resolves it without writing again",async()=>{
  let present=false;
  const calls:{path:string;id:string|null}[]=[];
  const app=await open("./PmConnect.fixture.tsx",{width:920,height:620,modules:{"repo-harness-native":{
    // Leave the synchronous native UUID export intact; function stubs return promises in NSH test.
    "OperatorHost.postWrite":(path:string,body:string)=>{
      const request=JSON.parse(body);calls.push({path,id:request.request_id??null});
      return path===`${PATH}/read`?ok({settings:present?configured:initial,choices:[brain],default_brain:{harness:brain.harness,model:brain.model}}):refused("reconcile_required",409);
    },
  }}});
  await app.press("id:pm-connect");await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  await app.press("id:pm-connect");await app.waitUntil(()=>calls.length===4);await app.waitFor(`text:${translate("en","pm.connect.recheck")}`);
  expect(app.texts("id:pm-connected-count")).toEqual(["0"]);
  const first=calls[1]?.id;
  expect(first).toMatch(UUID_V4);
  expect(calls.filter(call=>call.id!==null).map(call=>call.id)).toEqual([first,first]);
  present=true;
  await app.press("id:pm-connect");await app.waitUntil(()=>app.texts("id:pm-connected-count").includes("1"));
  expect(calls).toEqual([{path:`${PATH}/read`,id:null},{path:`${PATH}/apply`,id:first},{path:`${PATH}/read`,id:null},{path:`${PATH}/apply`,id:first},{path:`${PATH}/read`,id:null}]);
});

test("local setup is explicit, uses the owner-selected brain, and cannot replace a GitHub-bound PM",async()=>{
  const localId="local-"+ "a".repeat(64);
  const localPm={kind:"local" as const,repository:null,repository_database_id:null,local_repository_id:localId,pm_id:localProjectPmId(localId),bot_id:null,brains:[{harness:brain.harness,model:brain.model}]};
  const localInitial:ProjectPmSettingsView={...initial,repository_id:localId,github:null,pm:null,pm_config_revision:null};
  const localConfigured:ProjectPmSettingsView={...localInitial,pm:localPm,pm_config_revision:projectPmConfigRevision(localPm)};
  let present=false, existingRemote=true;
  const calls:{path:string;body:Record<string,unknown>}[]=[];
  const app=await open("./PmConnect.fixture.tsx",{width:920,height:620,modules:{"repo-harness-native":{
    "OperatorHost.postWrite":(path:string,body:string)=>{
      const request=JSON.parse(body);calls.push({path,body:request});
      if(path===`${PATH}/read`){
        if(!request.local_only)return refused("project_unverified",503);
        if(existingRemote)return refused("pm_identity_conflict",409);
        expect(request).toEqual({discover_brains:true,local_only:true});
        return ok({settings:present?localConfigured:localInitial,choices:[brain],default_brain:null});
      }
      expect(path).toBe(`${PATH}/apply`);expect(request.expected_revision).toBe(localInitial.config_revision);
      expect(request.local_only).toBe(true);expect(request.brains).toEqual([{harness:brain.harness,model:brain.model}]);
      present=true;
      return ok({...localConfigured,changed:true});
    },
  }}});
  await app.press("id:pm-connect");
  await app.waitFor(`text:${translate("en","pm.connect.failed")}`);
  expect(calls.map(call=>call.path)).toEqual([`${PATH}/read`]);
  await app.press("id:pm-connect-local");await app.waitFor(`text:${translate("en","pm.connect.configInvalid")}`);
  expect(calls.map(call=>call.path)).toEqual([`${PATH}/read`,`${PATH}/read`]);
  existingRemote=false;
  await app.press("id:pm-connect-local");
  await app.waitFor("id:pm-connect-scope");
  expect(app.texts("id:pm-connect-scope")).toEqual([translate("en","pm.scope.local")]);
  await app.press("id:pm-connect-brain-claude-claude-sonnet");
  await app.waitUntil(()=>app.texts("id:pm-connected-count").includes("1"));
  expect(calls.map(call=>call.path)).toEqual([`${PATH}/read`,`${PATH}/read`,`${PATH}/read`,`${PATH}/apply`]);
  expect(calls[3]?.body.request_id).toMatch(UUID_V4);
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
      return ok({thread:{repository_id,pm_id,thread_id:"main",mailbox_route:{state:"logical_active",legacy_active:0,legacy_queued:0,legacy_acknowledged:0,legacy_slots:0,legacy_wakes:0,legacy_relaunches:0},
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
