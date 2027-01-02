import {expect,open,test} from "nsh/test";
import {projectPmConfigRevision,type ProjectPmSettingsView} from "@rh/core/board/pm-configuration";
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
