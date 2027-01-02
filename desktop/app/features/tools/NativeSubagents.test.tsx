import { expect, open, test } from "nsh/test";
import { parseWorkspaceLocation, workspaceHash } from "../../api/location";
import { translate } from "../../i18n";

const ORIGIN="http://127.0.0.1:43210";
const FIRST="repo_0123456789abcdef",SECOND="repo_fedcba9876543210";
const en=(key:Parameters<typeof translate>[1])=>translate("en",key);
const row=(id:string,model:string|null,source:"agent_file"|"config_declaration",configured_state:"enabled"|"disabled"|"unknown")=>({id,model,source,configured_state,description_configured:true});
const global={protocol:1,kind:"native_subagents",scope:"global",repository_id:null,claude:[row("global-reviewer","sonnet","agent_file","unknown")],codex:null,parameters:{claude:{agent_tool_denied:false,deny_sources:[],agent_teams_enabled:null,agent_teams_source:null},codex:null}};
const project={protocol:1,kind:"native_subagents",scope:"project",repository_id:FIRST,claude:[row("project-tester",null,"agent_file","disabled")],codex:[row("project-explorer","gpt-5","config_declaration","enabled")],parameters:{claude:{agent_tool_denied:true,deny_sources:["settings.local.json"],agent_teams_enabled:true,agent_teams_source:"settings.local.json"},codex:{enabled:true,max_concurrent_threads_per_session:3,max_threads:null,default_subagent_model:"gpt-5",default_subagent_reasoning_effort:"high"}}};

test("Sub-agents tab has a canonical route and inspects native declarations without setup readiness or invented execution controls",async()=>{
  expect(workspaceHash(parseWorkspaceLocation("#tools/subagents"))).toBe("#tools/subagents");
  let second=project; // deliberately stale first response for a different same-label checkout
  const app=await open("./NativeSubagents.fixture.tsx",{width:1120,height:850,network:{
    [`${ORIGIN}/api/v1/settings/native-subagents`]:{body:global},
    [`${ORIGIN}/api/v1/repositories/${FIRST}/native-subagents`]:{body:project},
    [`${ORIGIN}/api/v1/repositories/${SECOND}/native-subagents`]:()=>({body:second}),
  }});
  await app.waitFor("id:native-subagent-claude-global-reviewer");
  const globalRow=app.texts("id:native-subagent-claude-global-reviewer").join(" ");
  expect(globalRow).toContain("sonnet");
  expect(globalRow).toContain(en("tools.subagents.source.agent_file"));
  expect(globalRow).toContain(en("tools.subagents.state.unknown"));
  expect(app.texts("id:native-subagents-codex-declarations-status")).toContain(en("tools.subagents.unknown"));
  expect(app.texts("id:native-subagents-parameters-claude").join(" ")).toContain(en("tools.subagents.claude.noDeny"));
  expect(app.texts("id:native-subagents-parameters-codex").join(" ")).toContain(en("tools.subagents.parametersUnknown"));
  expect(app.count("id:native-subagent-claude-global-reviewer >> role:button")).toBe(0);
  expect(app.texts()).toContain(en("tools.subagents.note"));
  expect(app.texts()).toContain(en("tools.subagents.other"));
  expect(app.shows("id:project-tool-declarations")).toBe(false);

  await app.press("id:tools-scope-project");
  await app.waitFor("id:native-subagent-claude-project-tester");
  expect(app.shows("id:native-subagent-claude-global-reviewer")).toBe(false);
  const tester=app.texts("id:native-subagent-claude-project-tester").join(" ");
  expect(tester).toContain(en("tools.subagents.state.disabled"));
  expect(tester).toContain(en("tools.subagents.modelUnknown"));
  expect(app.texts("id:native-subagent-codex-project-explorer").join(" ")).toContain(en("tools.subagents.source.config_declaration"));
  expect(app.texts("id:native-subagent-codex-project-explorer").join(" ")).toContain(en("tools.subagents.state.enabled"));
  expect(app.texts("id:native-subagents-parameters-claude").join(" ")).toContain("settings.local.json");
  expect(app.texts("id:native-subagents-parameters-claude").join(" ")).toContain(en("tools.subagents.claude.teams"));
  expect(app.texts("id:native-subagents-parameters-claude").join(" ")).toContain(en("tools.subagents.parameterOn"));
  expect(app.texts("id:native-subagents-parameters-codex").join(" ")).toContain("3");
  expect(app.texts("id:native-subagents-parameters-codex").join(" ")).toContain("gpt-5");
  expect(app.texts("id:native-subagents-parameters-codex").join(" ")).toContain("high");
  expect(app.texts("id:native-subagents-parameters-codex").join(" ")).toContain(en("tools.subagents.notConfigured"));

  await app.press("id:native-subagents-select-other");
  await app.waitFor("id:native-subagents-status");
  await app.waitUntil(()=>app.texts("id:native-subagents-status").includes(en("tools.subagents.unavailable")));
  expect(app.shows("id:native-subagent-claude-project-tester")).toBe(false);
  second={...project,repository_id:SECOND,claude:[],codex:[]};
  await app.press("id:native-subagents-refresh");
  await app.waitUntil(()=>app.texts("id:native-subagents-claude-declarations-status").includes(en("tools.subagents.empty")));
  expect(app.texts("id:native-subagents-codex-declarations-status")).toContain(en("tools.subagents.empty"));

  await app.press("id:native-subagents-select-none");
  expect(app.texts()).toContain(en("tools.project.none"));
  await app.press("id:tools-scope-machine");
  await app.waitFor("id:native-subagent-claude-global-reviewer");
});
