import "../theme/fonts";
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { AgentsSettingsV2 } from "@rh/core/board/seats-dispatch/agents-settings";
import {
  ENVIRONMENT_CHAT_ACCEPTED_KIND,
  ENVIRONMENT_CHAT_PROTOCOL,
  ENVIRONMENT_CHAT_VIEW_KIND,
  type EnvironmentChatViewV1,
  type EnvironmentChatDraftScopeV1,
} from "@rh/core/operator/environment-chat";
import type { SetupSnapshotV3 } from "@rh/core/setup/types";
import { EnvironmentPage } from "../features/environment/EnvironmentPage";
import { ToolsPage } from "../features/tools/ToolsPage";
import type { ToolTab } from "../api/location";
import {
  createEnvironmentChat,
  environmentChatRuntimes,
  type EnvironmentChatMessagePost,
  type EnvironmentChatPorts,
} from "../features/environment/environment-chat-api";
import { createAgentsSettingsForm, type AgentsSettingsForm } from "../features/settings/settings-api";
import { Button } from "../ui";
import { createEnvironmentDraftStore } from "../features/environment/environment-draft-store";

const CHAT_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CHAT_TURN_ID = "22222222-2222-4222-8222-222222222222";
const REPAIR_CHECK_ID = "status.adapter.claude";

const SETUP: SetupSnapshotV3 = {
  projection_version: "repo-harness.setup.v3",
  status: "ready",
  reason: null,
  collected_at: "2026-12-10T10:00:00.000Z",
  setup_status: "attention",
  summary: { ok: 3, warn: 1, fail: 0, na: 0, needs_agent: 2 },
  checks: [
    {
      id: REPAIR_CHECK_ID,
      status: "needs_agent",
      title: "Claude hooks drift",
      detail: "2 managed hooks differ",
      command: "rh install --target claude --location global",
    },
    {
      id: "doctor.skill-projection",
      status: "warn",
      title: "Skill projection link drift",
      detail: "One skill copy differs from source",
      command: "rh update",
    },
    {
      id: "status.adapter.codex",
      status: "needs_agent",
      title: "Codex hooks drift",
      detail: "1 managed hook differs",
      command: "rh install --target codex --location global",
    },
  ],
  hosts: [
    { host: "claude", reported: true, adapter_check: "needs_agent", detected: true, adapter: null, cli_version: null },
    { host: "antigravity", reported: true, adapter_check: "na", detected: false, adapter: null, cli_version: null },
  ],
  skills: [],
  skill_roots: [],
  huacnlee_cargo: null, native_tools: { codex_plugin_declarations:null, antigravity_plugins:null, claude_plugins: null, claude_mcp: null, codex_mcp: null, pi_mcp: null, antigravity_mcp: null },
  install_selection: "all",
  hooks: [],
  hook_usage: null,
  fleet: [],
};

const AGENTS: AgentsSettingsV2 = {
  protocol: 2,
  kind: "operator_agents_settings",
  config: {
    enabled: ["claude", "codex"],
    uses: { review: ["codex"] },
    revision: "absent",
  },
  runtimes: {
    status: "ready",
    reason: null,
    collected_at: "2026-12-10T10:00:00.000Z",
    entries: [
      {
        id: "claude",
        group: "default",
        installation: { kind: "available", via: "executable", version: "2.1.0" },
        review_supported: true,
      },
      {
        id: "codex",
        group: "default",
        installation: { kind: "available", via: "executable", version: "0.95.0" },
        review_supported: true,
      },
      {
        id: "antigravity",
        group: "default",
        installation: { kind: "available", via: "executable", version: "1.0.0" },
        review_supported: true,
      },
    ],
  },
};

function chatView(state: "running" | "aborted" | "pending"): EnvironmentChatViewV1 {
  return {
    protocol: ENVIRONMENT_CHAT_PROTOCOL,
    kind: ENVIRONMENT_CHAT_VIEW_KIND,
    session_id: CHAT_SESSION_ID,
    runtime: "claude",
    active_turn: state === "running" ? CHAT_TURN_ID : null,
    pending_seat_tiers_turn: state === "pending" ? CHAT_TURN_ID : null,
    turns: [
      {
        turn_id: CHAT_TURN_ID,
        source: "repair_prefill",
        action_id: state === "pending" ? "doctor.seat-tiers" : REPAIR_CHECK_ID,
        prompt: state === "pending" ? "Issue: Worker tiers" : "Issue: Claude hooks drift",
        state: state === "pending" ? "completed" : state,
        cleanup: state==="running"?"pending":"confirmed",
        launch:"confirmed",
        reply: state === "pending" ? "**Proposed table**\n\n| Tier | Worker |\n| --- | --- |\n| normal | lean |\n\nPlease confirm." : state === "running" ? "" : "I tried the hooks block.",
        tools: state === "pending" ? [{ name: "preview_seat_tiers", category: "read", state: "ok", file: null, refusal: null }] : [
          { name: "setup_check", category: "check", state: "ok", file: null, refusal: null },
          {
            name: "write_config_file",
            category: "write",
            state: state === "aborted" ? "failed" : "refused",
            file: null,
            refusal: state === "aborted" ? null : "outside_whitelist",
          },
        ],
        recheck: state !== "aborted" ? null : { action_id: REPAIR_CHECK_ID, state: "still_failing", collected_at: "2026-12-10T10:00:00.000Z" },
      },
    ],
  };
}

function EnvironmentChatTestRoot() {
  const posts = signal<readonly EnvironmentChatMessagePost[]>([]);
  const aborts = signal(0);
  // The next read cannot reach the server once; `recovered` counts the good reads after that.
  let dropNext = false;
  const dropped = signal(0);
  const recovered = signal(0);
  let current: EnvironmentChatViewV1 = chatView("running");
  let pendingFixture = false;
  let draftScopeEnabled=true, rejectDraftRemoval=false;
  const draftValues=new Map<string,string>();
  const draftCount=signal(0);
  const draftStorage={
    getItem:async(key:string)=>draftValues.get(key)??null,
    setItem:async(key:string,value:string)=>{draftValues.set(key,value);draftCount.set(draftValues.size);},
    removeItem:async(key:string)=>{if(rejectDraftRemoval)throw new Error("fixture removal failure");draftValues.delete(key);draftCount.set(draftValues.size);},
  };
  const scope=(sessionId:string|null):EnvironmentChatDraftScopeV1=>({protocol:1,kind:"repo-harness.environment-chat-draft-scope",profile:"a".repeat(64),thread:sessionId===null?null:"b".repeat(64),session_id:sessionId});


  const ports: EnvironmentChatPorts = {
    draftScope:async id=>draftScopeEnabled?scope(id):null,
    history: async () => ({ protocol: ENVIRONMENT_CHAT_PROTOCOL, kind: 'repo-harness.environment-chat-history',
      complete: true, sessions: [{session_id: CHAT_SESSION_ID,runtime:"claude"}, ...Array.from({length:30},(_,index)=>({
        session_id:`22222222-2222-4222-8222-${String(index).padStart(12,"0")}`,runtime:"claude" as const,
      }))] }),
    historyView: async (sid) => sid===CHAT_SESSION_ID?chatView("running"):null,
    send: async (body) => {
      posts.set([...posts(), body]);
      if (pendingFixture && posts().length === 1) current = chatView("pending");
      // The second message meets a turn that the server still counts as running.
      if (posts().length > 1) {
        return {
          state: "refused",
          status: 409,
          error: { code: "turn_active", message: "A turn is running.", next_action: "Wait or abort." },
        };
      }
      return {
        state: "ok",
        value: {
          protocol: ENVIRONMENT_CHAT_PROTOCOL,
          kind: ENVIRONMENT_CHAT_ACCEPTED_KIND,
          session_id: CHAT_SESSION_ID,
          turn_id: CHAT_TURN_ID,
        },
      };
    },
    abort: async () => {
      aborts.set(aborts() + 1);
      current = chatView("aborted");
      return {
        state: "ok",
        value: {
          protocol: ENVIRONMENT_CHAT_PROTOCOL,
          kind: ENVIRONMENT_CHAT_ACCEPTED_KIND,
          session_id: CHAT_SESSION_ID,
          turn_id: CHAT_TURN_ID,
        },
      };
    },
    read: async () => {
      if (dropNext) {
        dropNext = false;
        dropped.set(dropped() + 1);
        return { state: "unreachable" };
      }
      if (dropped() > 0) recovered.set(recovered() + 1);
      return { state: "ok", view: current };
    },
  };

  const readForm = createAgentsSettingsForm(
    () => null,
    () => 0,
    signal(0),
    () => true,
    AGENTS,
  );
  // An rh of another version answers with settings that the app cannot decode.
  const unreadable = signal(false);
  const agentsForm: AgentsSettingsForm = {
    ...readForm,
    view: () => (unreadable() ? { kind: "unavailable", reason: "settings_invalid" } : readForm.view()),
  };
  const chat = createEnvironmentChat(ports, () => environmentChatRuntimes(agentsForm), draftStorage);
  const showTools = signal(false);
  const toolTab = signal<ToolTab>("skills");

  const last = () => {
    const list = posts();
    const post = list[list.length - 1];
    return post === undefined
      ? "none"
      : `${post.source}:${post.action_id ?? "none"}:${post.runtime ?? post.session_id ?? "none"}${post.model === undefined ? "" : `:${post.model}`}`;
  };

  return (
    <Window id="main" title="Environment Chat Test" titleBar={{ style: "hidden" }}>
      <View class="flex-1 bg-background">
        <View class="flex-row flex-wrap gap-2 p-2 border-b border-hairline">
          <Button testID="probe-switch-tools" size="sm" variant="ghost" onPress={() => showTools.set(!showTools())}>Switch tools</Button>
          <Text testID="probe-posts">{`posts:${posts().length}`}</Text>
          <Text testID="probe-last">{`last:${last()}`}</Text>
          <Text testID="probe-aborts">{`aborts:${aborts()}`}</Text>
          <Text testID="probe-draft">{`draft:${chat.draft().replaceAll("\n", " | ")}`}</Text>
          <Text testID="probe-saved-drafts">{`saved:${draftCount()}`}</Text>
          <Button testID="probe-seed-draft" size="sm" variant="ghost" onPress={()=>{
            draftScopeEnabled=true;void createEnvironmentDraftStore(draftStorage).retain(scope(null),"Restorable owner draft");
          }}>seed saved draft</Button>
          <Button testID="probe-toggle-draft-scope" size="sm" variant="ghost" onPress={()=>{draftScopeEnabled=!draftScopeEnabled;}}>toggle draft scope</Button>
          <Button testID="probe-toggle-draft-removal" size="sm" variant="ghost" onPress={()=>{rejectDraftRemoval=!rejectDraftRemoval;}}>toggle draft removal</Button>
          <Button testID="probe-drop-read" size="sm" variant="ghost" onPress={() => { dropNext = true; }}>
            drop-read
          </Button>
          <Button testID="probe-unreadable-settings" size="sm" variant="ghost" onPress={() => unreadable.set(true)}>
            unreadable-settings
          </Button>
          <Button testID="probe-pending-confirmation" size="sm" variant="ghost" onPress={() => { pendingFixture = true; }}>
            pending-confirmation
          </Button>
          <If when={dropped() > 0}>
            <Text testID="probe-dropped">{`dropped:${dropped()}`}</Text>
          </If>
          <If when={recovered() > 0}>
            <Text testID="probe-recovered">{`recovered:${recovered()}`}</Text>
          </If>
        </View>
        <View class="flex-1">
          <If when={!showTools()}><EnvironmentPage
            snapshot={SETUP}
            loading={false}
            failedReason={null}
            refreshFailed={false}
            repository={null}
            staleRegistrations={0}
            origin={null}
            refreshTick={0}
            agentsForm={agentsForm}
            chat={chat}
          /></If>
          <If when={showTools()}><ToolsPage snapshot={SETUP} loading={false} failedReason={null} refreshFailed={false} tab={toolTab()} onTab={(tab) => toolTab.set(tab)} /></If>
        </View>
      </View>
    </Window>
  );
}

mount(() => <EnvironmentChatTestRoot />);
