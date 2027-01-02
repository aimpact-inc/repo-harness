import { expect, open, test } from "nsh/test";
import { translate } from "../../i18n";
import type { RepositoryOnboardingFactsV1 } from "@rh/core/operator/repository-onboarding";

const ID="repo_0123456789abcdef";
const PATH=`http://127.0.0.1:43123/api/v1/repositories/${ID}/onboarding-facts`;
const facts:RepositoryOnboardingFactsV1={
  protocol:1,kind:"repository_onboarding_facts",repository_id:ID,
  github:"local_only",tools:{gh:"missing",cf:"present"},github_auth:"unknown",cf_auth:"unauthenticated",
  actions:["install_gh","login_cf"],
};

test("shows only available native actions and refreshes facts after return from Herdr",async()=>{
  let observed=facts, reads=0;
  const nativeCalls: [string, unknown][] = [];
  const app=await open("./DeveloperConnections.fixture.tsx",{width:800,height:720,
    network:{[PATH]:()=>{reads++;return {body:JSON.stringify(observed)};}},
    modules:{"repo-harness-native":{
      "OperatorHost.randomUuid":"request",
      "OperatorHost.postWrite":(path:string,body:string)=>{
        nativeCalls.push([path,JSON.parse(body)]);
        return {status:200,body:JSON.stringify(path.endsWith("/read")
          ? {protocol:3,kind:"operator_conversation",repository_id:ID,orchestrator:null,workers:[],shells:[]}
          : path.endsWith("/shell-open") ? {status:"opened",thread_id:`thread_${"c".repeat(32)}`} : {status:"closed"})};
      },
    }} });
  await app.waitFor("id:developer-action-install_gh");
  expect(app.shows("id:developer-action-login_cf")).toBe(true);
  expect(app.shows("id:developer-action-install_cf")).toBe(false);
  expect(app.shows("id:developer-action-login_gh")).toBe(false);
  expect(app.texts("id:developer-github-remote")).toContain(translate("en","tools.developer.github.local"));
  await app.press("id:developer-action-install_gh");
  await app.waitUntil(()=>app.texts("id:developer-fixture-action").includes("install_gh"));
  await app.waitUntil(()=>nativeCalls.length===3);
  expect(nativeCalls).toEqual([
    ["/api/v1/conversation/read",{repository_id:ID,mode:"open"}],
    ["/api/v1/conversation/shell-open",{repository_id:ID,request_id:"request",tool_action:"install_gh"}],
    ["/api/v1/conversation/close",{repository_id:ID}],
  ]);
  expect(reads).toBe(1);
  observed={...facts,tools:{gh:"present",cf:"present"},github_auth:"unauthenticated",actions:["login_gh","login_cf"]};
  await app.press("id:developer-fixture-return");
  await app.waitFor("id:developer-action-login_gh");
  expect(reads).toBe(2);
  expect(app.shows("id:developer-action-install_gh")).toBe(false);
  expect(app.texts("id:developer-auth-gh")).toContain(translate("en","tools.developer.unauthenticated"));
});
test("a failed read cannot advertise or launch any installer",async()=>{
  const app=await open("./DeveloperConnections.fixture.tsx",{width:800,height:720,
    network:{[PATH]:{status:503,body:JSON.stringify({error:{code:"unavailable"}})}}});
  await app.waitFor(`text:${translate("en","tools.developer.github.unknown")}`);
  expect(app.shows("id:developer-action-install_gh")).toBe(false);
  expect(app.shows("id:developer-action-login_cf")).toBe(false);
});


test("a rejected Connector lease cannot launch the tool shell",async()=>{
  const nativeCalls:string[]=[];
  const app=await open("./DeveloperConnections.fixture.tsx",{width:800,height:720,
    network:{[PATH]:{body:JSON.stringify(facts)}},
    modules:{"repo-harness-native":{
      "OperatorHost.randomUuid":"request",
      "OperatorHost.postWrite":(path:string,_body:string)=>{
        nativeCalls.push(path);
        return {status:403,body:JSON.stringify({error:{code:"conversation_access_ended"}})};
      },
    }} });
  await app.waitFor("id:developer-action-install_gh");
  await app.press("id:developer-action-install_gh");
  await app.waitFor(`text:${translate("en","tools.developer.openFailed")}`);
  await app.waitUntil(()=>nativeCalls.length===2);
  expect(nativeCalls).toEqual(["/api/v1/conversation/read","/api/v1/conversation/close"]);
});
