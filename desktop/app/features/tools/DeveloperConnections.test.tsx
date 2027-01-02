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
  const app=await open("./DeveloperConnections.fixture.tsx",{width:800,height:720,
    network:{[PATH]:()=>{reads++;return {body:JSON.stringify(observed)};}}});
  await app.waitFor("id:developer-action-install_gh");
  expect(app.shows("id:developer-action-login_cf")).toBe(true);
  expect(app.shows("id:developer-action-install_cf")).toBe(false);
  expect(app.shows("id:developer-action-login_gh")).toBe(false);
  expect(app.texts("id:developer-github-remote")).toContain(translate("en","tools.developer.github.local"));
  await app.press("id:developer-action-install_gh");
  await app.waitUntil(()=>app.texts("id:developer-fixture-action").includes("install_gh"));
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
