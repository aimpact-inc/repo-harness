import "../theme/fonts";
import { cleanup, mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import type { ToolTab, WorkspaceLocation } from "../api/location";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { BotAccessSnapshotV1 } from "@rh/core/operator/bot-access";
import type { SetupSnapshotV3 } from "@rh/core/setup/types";
import type { AgentsSettingsV2 } from "@rh/core/board/seats-dispatch/agents-settings";
import { DEFAULT_SEATS_CONFIG, CURRENT_ROLE_SEAT_IDS, currentSeatsConfig, newWorkerSeat, type SeatsConfigV1, type SeatsSettingsV1 } from "@rh/core/board/seats-settings";
import type { SeatOverridesResponseV1 } from "@rh/core/board/seats-dispatch/seat-overrides";
import type { QuotaReport } from "@rh/core/board/seats-dispatch/quota";
import { BOARD_PROTOCOL, type BoardV1 } from "@rh/core/board/board-contract";
import type { BoardParentsV1, BoardSeatsV1 } from "@rh/core/board/board-snapshot/parents";
import { Button } from "../ui";
import { BoardPage } from "../features/board/BoardPage";
import { ToolsPage } from "../features/tools/ToolsPage";
import { EnvironmentPage } from "../features/environment/EnvironmentPage";
import { createEnvironmentChat, environmentChatPorts, environmentChatRuntimes } from "../features/environment/environment-chat-api";
import { createQuotaController } from "../features/board/quota-api";
import type { MachinesReport } from "@rh/core/operator/machines";
import { createMachinesController } from "../features/environment/MachinesSection";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
} from "../features/board/seats-api";
import { createAgentsSettingsForm } from "../features/settings/settings-api";

const REPO_ID = "repo_0123456789abcdef";

const SAMPLE_REPOS: readonly OperatorRepositoryV1[] = [
  {
    repository_id: REPO_ID,
    display_name: "repo-harness",
    access_mode: "read_write",
  },
];

const SAMPLE_SETUP: SetupSnapshotV3 = {
  projection_version: "repo-harness.setup.v3",
  status: "ready",
  reason: null,
  collected_at: "2026-12-04T10:00:00.000Z",
  setup_status: "attention",
  summary: { ok: 4, warn: 1, fail: 0, na: 0, needs_agent: 0 },
  checks: [
    {
      id: "doctor.skill-projection",
      status: "warn",
      title: "Skill projection link drift",
      detail: "One skill copy differs from source",
      command: "rh update",
    },
  ],
  hosts: [
    {
      host: "claude",
      reported: true,
      adapter_check: "ok",
      detected: true,
      adapter: {
        configured: true,
        managed_entries: 5,
        expected_entries: 5,
        projection: "consistent",
        projection_error: null,
        mismatches: [],
      },
      cli_version: "2.1.0",
    },
    {
      host: "codex",
      reported: true,
      adapter_check: "ok",
      detected: true,
      adapter: {
        configured: true,
        managed_entries: 3,
        expected_entries: 3,
        projection: "consistent",
        projection_error: null,
        mismatches: [],
      },
      cli_version: "0.95.0",
    },
    {
      host: "pi",
      reported: true,
      adapter_check: "ok",
      detected: true,
      package_check: "ok",
      adapter: {
        configured: true,
        managed_entries: 2,
        expected_entries: 2,
        projection: "consistent",
        projection_error: null,
        mismatches: [],
      },
      cli_version: "1.4.0",
    },
    {
      host: "antigravity",
      reported: true,
      adapter_check: "na",
      detected: false,
      adapter: null,
      cli_version: null,
    },
  ],
  skills: [
    {
      name: "think",
      summary: "Structured planning workflow",
      catalog_hosts: ["claude", "codex", "pi"],
      hosts: {
        claude: { state: "ok link", ok: true },
        codex: { state: "ok link", ok: true },
        pi: { state: "ok link", ok: true },
        antigravity: null,
      },
    },
  ],
  skill_roots: [
    { host: "claude", other_skills: [{ name: "shared-fixture", source: "shared_staged" }, { name: "unknown-fixture", source: "unknown" }] },
    { host: "codex", other_skills: [{ name: "shared-fixture", source: "shared_staged" }] },
    { host: "pi", other_skills: [{ name: "shared-fixture", source: "host_directory" }] },
    { host: "antigravity", other_skills: null },
  ],
  huacnlee_cargo: { status: "present", version: "0.103.0-5", upgrade: true },
  native_tools: { codex_plugin_declarations:[{id:"codex-user@market",enabled:true}], antigravity_plugins:[{id:"agy-user",version:"1.2.3"}], claude_plugins: [{ id: "fixture-off@market", version: null, configured_enabled: false }, { id: "fixture-unknown@market", version: null, configured_enabled: null }, { id: "fixture@market", version: "1.2.3", configured_enabled: true }], claude_mcp: [{ id: "claude-user-docs", hostname: "claude.example.com" }], codex_mcp: [{ id: "docs", hostname: "docs.example.com" }], pi_mcp: [{ id: "pi-docs", hostname: "pi.example.com" }], antigravity_mcp: [{ id: "agy-docs", hostname: "agy.example.com" }] },
  install_selection: "all",
  hooks: [
    {
      event: "SessionStart",
      routes: [
        {
          route_id: "session-start-context",
          matcher: null,
          hosts: ["claude", "codex"],
        },
      ],
    },
  ],
  hook_usage: null,
  fleet: [
    {
      name: "explorer",
      description: "Read-only codebase survey",
      model: "haiku",
      effort: "high",
      hosts: { claude: "installed", codex: "installed", pi: "installed", antigravity: null },
    },
  ],
};

const SAMPLE_AGENTS_SETTINGS: AgentsSettingsV2 = {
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
    collected_at: "2026-12-04T10:00:00.000Z",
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
    ],
  },
};

const ALL_SEAT_RANGES = Object.fromEntries(
  CURRENT_ROLE_SEAT_IDS.map((id) => [
    id,
    {
      models: [{ runtime: "claude" as const, model: "opus" }],
      fleet: ["explorer"],
      tools: ["read" as const, "edit" as const, "shell" as const],
    },
  ]),
) as unknown as SeatsSettingsV1["ranges"]["seats"];

const SAMPLE_SEATS: SeatsConfigV1 = {
  ...DEFAULT_SEATS_CONFIG,
  // Historic hidden control used a now-disabled host; only the current worker should block save.
  orchestrator: { runtime: "agy", model: "gemini-4-neon-high", effort: null, advisor_model: null, fleet: [], tools: ["gh", "mcp", "net", "read", "shell", "tasks"] },
  workers: {
    "worker-opus-high": newWorkerSeat({ runtime: "claude", model: "opus", effort: "high" }),
    "worker-astra-medium": newWorkerSeat({ runtime: "codex", model: "gpt-6.3-astra", effort: "medium" }),
    "worker-neon-high": newWorkerSeat({ runtime: "agy", model: "gemini-4-neon-high", effort: null }),
  },
  routing: {
    ...DEFAULT_SEATS_CONFIG.routing,
    deep: [{ seat: "worker-opus-high", priority: 1 }],
    normal: [{ seat: "worker-opus-high", priority: 1 }, { seat: "worker-astra-medium", priority: 1 }, { seat: "worker-neon-high", priority: 2 }],
    frontend: [{ seat: "worker-neon-high", priority: 1 }],
  },
};

const SAMPLE_SEATS_SETTINGS: SeatsSettingsV1 = {
  protocol: 1,
  kind: "operator_seats_settings",
  config: { ...currentSeatsConfig(SAMPLE_SEATS), revision: "absent" },
  defaults: currentSeatsConfig(DEFAULT_SEATS_CONFIG),
  ranges: {
    runtimes: [
      { id: "claude", enabled: true, effort: true, fleet: true },
      { id: "codex", enabled: true, effort: true, fleet: true },
      { id: "pi", enabled: false, effort: false, fleet: true },
      { id: "agy", enabled: false, effort: false, fleet: false },
    ],
    efforts: ["low", "medium", "high"],
    agy_models: null,
    roles: [{ name: "explorer", writable: false }],
    seats: ALL_SEAT_RANGES,
    worker: {
      models: [{ runtime: "claude" as const, model: "opus" }],
      fleet: ["explorer"],
      tools: ["read", "edit", "shell"],
    },
  },
};

const SAMPLE_OVERRIDES: SeatOverridesResponseV1 = {
  protocol: 1,
  kind: "operator_seat_overrides",
  config_revision: "absent",
  overrides: {
    reviewer: {runtime:"claude",model:"opus",effort:"high",authorized_at:"2026-12-04T09:00:00.000Z"},

  },
};

const SAMPLE_QUOTA: QuotaReport = {
  protocol: "repo-harness.quota.v1",
  read_at: "2026-12-04T10:00:00.000Z",
  accounts: [
    {
      account: "claude",
      source: "claude_capture_file",
      observed_at: "2026-12-04T09:55:00.000Z",
      state: "normal",
      reason: null,
      windows: [
        {
          window: "seven_day",
          window_minutes: 10080,
          used_percent: 32,
          resets_at: "2026-12-08T00:00:00.000Z",
          elapsed_percent: 45,
          pace: 0.71,
          state: "normal",
          reason: null,
        },
      ],
      day: { share_percent: 17, left_percent: 12, next_at: "2026-12-05T00:00:00.000Z" },
    },
  ],
};

const SAMPLE_BOT_ACCESS: BotAccessSnapshotV1 = {
  protocol: 2,
  kind: "operator_bot_access",
  observed_at: "2026-12-04T10:00:00.000Z",
  hc: { state: "unavailable", reason: "hc_missing" },
  notify: { state: "unavailable", reason: "notify_status_pending" },
};

const SAMPLE_PARENTS: BoardParentsV1 = {
  protocol: 5,
  kind: "repo-harness.board-parents",
  observed_at: "2026-12-04T10:00:00.000Z",
  repository: "aimpact-inc/repo-harness",
  parents: [
    {
      number: 500,
      title: "Rewrite Operator UI on NSH",
      url: "https://github.com/aimpact-inc/repo-harness/issues/500",
      updated_at: "2026-12-04T09:50:00.000Z",
      sub_issues: { total: 4, completed: 2 },
    },
  ],
};

const SAMPLE_SEATS_BOARD: BoardSeatsV1 = {
  protocol: 1,
  kind: "repo-harness.board-seats",
  observed_at: "2026-12-04T10:00:00.000Z",
  repository_id: "123456",
  seats: [],
};

const SAMPLE_BOARD: BoardV1 = {
  protocol: BOARD_PROTOCOL,
  kind: "repo-harness.board",
  observed_at: "2026-12-04T10:00:00.000Z",
  repository: "aimpact-inc/repo-harness",
  default_branch: "main",
  acceptance_merge: "on",
  parent: {
    number: 500,
    title: "Rewrite Operator UI on NSH",
    url: "https://github.com/aimpact-inc/repo-harness/issues/500",
    state: "open",
    labels: ["batch"],
    milestone: null,
  },
  plan: { status: "absent", truncated: false },
  merge_hold: { status: "none" },
  items: [
    {
      number: 501,
      title: "Port Batch 3B native pages",
      url: "https://github.com/aimpact-inc/repo-harness/issues/501",
      state: "open",
      labels: ["tier:medium"],
      tier: "medium",
      milestone: null,
      blocked_by: [],
      claim: { status: "active", role: "worker", url: "https://github.com/aimpact-inc/repo-harness/issues/501#issuecomment-1", created_at: "2026-12-04T09:00:00.000Z", bundle: null, branch: "feat/batch-3b" },
      claim_status: { status_kind: "none" },
      writer_completion: null,
      open_questions: { status: "observed", questions: [] },
      pull_requests: [601],
      merge_hold: { status: "none" },
    },
    {
      number: 502,
      title: "Validate 中英文排版",
      url: "https://github.com/aimpact-inc/repo-harness/issues/502",
      state: "open",
      labels: [],
      tier: null,
      milestone: null,
      blocked_by: [{ number: 501, state: "open" }],
      claim: { status: "none" },
      claim_status: { status_kind: "none" },
      writer_completion: null,
      open_questions: { status: "observed", questions: [] },
      pull_requests: [],
      merge_hold: { status: "none" },
    },
  ],
  pull_requests: [
    {
      number: 601,
      url: "https://github.com/aimpact-inc/repo-harness/pull/601",
      state: "open",
      is_draft: false,
      base_ref: "main",
      base_sha: "0".repeat(40),
      head_ref: "feat/batch-3b",
      head_sha: "1".repeat(40),
      head_committed_at: "2026-12-04T09:50:00.000Z",
      merged_at: null,
      closes: [501],
      refs: [],
      files: ["app/features/board/BoardPage.tsx"],
      cleared_hazard_paths: [],
      required_check: {
        status: "success",
        completed_at: "2026-12-04T09:55:00.000Z",
        contexts: [{ name: "Required / CI", status: "success" }],
      },
      acceptance: { status: "not_accepted" },
      review_fail: null,
      review_records: {
        status: "observed",
        gatekeeper: null,
        reviewer: null,
        head: { gatekeeper: false, reviewer: false },
      },
      open_questions: { status: "observed", questions: [] },
      merge_readiness: null,
      merge_readiness_observed_at: null,
      tier: "medium",
      dual_review: false,
      second_review: "not_required",
      gatekeeper_review: "none",
      writer_models: ["gpt-6.2-sol"],
      writer_family: "codex",
      merge_hold: { status: "none" },
    },
  ],
  path_owners: { status: "observed", owners: [] },
  execution: { status: "observed", terminals: [] },
  seat_liveness: { status: "observed", probes: [] },
  daily_run: { status: "observed", run_url: "https://github.com/aimpact-inc/repo-harness/actions/runs/2", conclusion: "success", created_at: "2026-12-04T06:00:00.000Z", open_repair_issues: [] },
  tooling: { hc: { status: "unavailable", reason: "hc_missing" }, herdr_app: { status: "not_pinned" } },
};

const SAMPLE_MACHINES: MachinesReport = {
  protocol: "repo-harness.machines.v1",
  read_at: "2026-12-04T12:00:00.000Z",
  local: {
    host: "studio", cpu: "Apple M3 Max", cores: 16, cpu_percent: 45,
    memory: { used_bytes: 61 * 1024 ** 3, total_bytes: 64 * 1024 ** 3 },
    disk: { used_bytes: 1_498e9, total_bytes: 2_000e9 }, seats: 2,
  },
  herdr: {
    state: "ready",
    machines: [
      { name: "mini", host: "mac-mini", state: "connected", version: "0.1.23", since: null, seats: 1,
        load: {
          cores: 10, cpu_percent: 12, memory: { used_bytes: 9 * 1024 ** 3, total_bytes: 32 * 1024 ** 3 },
          disk: { used_bytes: 940e9, total_bytes: 1_000e9 }, read_at: "2026-12-04T11:40:00.000Z",
        } },
      { name: "box", host: "build-box", state: "needs_login", version: "0.1.23", since: new Date(Date.now() - 180_000).toISOString(), seats: 0, load: null },
    ],
  },
};

type Tab = "environment" | "board" | "tools";

function Batch3BTestRoot() {
  const tab = signal<Tab>("environment");
  const toolsProject = signal(REPO_ID);
  const toolsTab = signal<ToolTab>("skills");
  const toolsReceipt = signal<"a" | "empty-b">("a");
  const setupReady = signal(false);
  const boardItem = signal<string | null>(null);
  const seatsUnavailable = signal(false);

  const sharedSaves = signal(0);
  const agentsForm = createAgentsSettingsForm(
    () => null,
    () => 0,
    sharedSaves,
    () => true,
    SAMPLE_AGENTS_SETTINGS,
  );
  const seatsForm = createSeatsSettingsForm(
    () => null,
    () => 0,
    sharedSaves,
    () => true,
    SAMPLE_SEATS_SETTINGS,
  );
  const seatOverrides = createSeatOverridesController(
    () => null,
    () => 0,
    sharedSaves,
    () => true,
    SAMPLE_OVERRIDES,
  );
  const quota = createQuotaController(
    () => null,
    () => null,
    SAMPLE_QUOTA,
  );

  const machines = createMachinesController(() => null, () => null, SAMPLE_MACHINES);

  const chat = createEnvironmentChat(environmentChatPorts(() => null), () => environmentChatRuntimes(agentsForm));
  cleanup(() => chat.dispose());

  const handleOpen = (next: WorkspaceLocation) => {
    if (next.workspace === "board") {
      boardItem.set(next.item);
    }
  };

  return (
    <Window id="main" title="Batch 3B Test" titleBar={{ style: "hidden" }}>
      <View class="flex-1 bg-background">
        <View class="flex-row flex-wrap gap-2 p-2 border-b border-hairline">
          <Button testID="switch-environment" variant="outline" size="sm" onPress={() => tab.set("environment")}>Environment</Button>
          <Button testID="switch-tools" variant="outline" size="sm" onPress={() => tab.set("tools")}>Tools</Button>
          <Button testID="switch-board" variant="outline" size="sm" onPress={() => tab.set("board")}>Board</Button>
          <Button
            testID="toggle-seats-unavailable"
            size="sm"
            variant="outline"
            onPress={() => seatsUnavailable.set(!seatsUnavailable())}
          >
            Seats unavailable
          </Button>
          <Button
            testID="toggle-setup-state"
            size="sm"
            variant="outline"
            onPress={() => setupReady.set(!setupReady())}
          >
            Toggle Setup
          </Button>
        </View>

        <View class="flex-1">
          <If when={tab() === "environment"}>
            <EnvironmentPage
              snapshot={setupReady() ? SAMPLE_SETUP : null}
              loading={!setupReady()}
              failedReason={null}
              refreshFailed={false}
              repository={{ id: REPO_ID, label: "repo-harness" }}
              staleRegistrations={1}
              origin={null}
              refreshTick={0}
              onOpenTools={() => { toolsTab.set("skills"); tab.set("tools"); }}
              chat={chat}
              agentsForm={agentsForm}
              seatsForm={seatsForm}
              seatOverrides={seatOverrides}
              quota={quota}
              machines={machines}
              initialReportingHosts={[{ host: "claude", state: "managed-current", preset: "follow" }]}
              initialBotAccess={SAMPLE_BOT_ACCESS}
              initialDocumentationLanguage="zh-CN"
              initialProjectProfile={{ status: "set", profile: { users: "seed", confirmed_on: "2026-12-04" }, due: false }}
            />
          </If>

          <If when={tab() === "tools"}>
            <View class="flex-row gap-2">
              <Button testID="tools-select-b" variant="outline" size="sm" onPress={() => toolsProject.set("repo_b")}>Select B</Button>
              <Button testID="tools-read-b" variant="outline" size="sm" onPress={() => toolsReceipt.set("empty-b")}>B response</Button>
            </View>
            <ToolsPage snapshot={setupReady() ? SAMPLE_SETUP : null} loading={!setupReady()} failedReason={null}
              refreshFailed={false} repository={{id:toolsProject(),label:"repo-harness"}}
              projectDeclarations={toolsReceipt() === "a" ? {protocol:1,kind:"project_tool_declarations",repository_id:REPO_ID,codex_plugin_declarations:[{id:"codex-project@market",enabled:false}],claude_plugin_declarations:[{id:"fixture@market",enabled:false},{id:"project-off@fixture-market",enabled:false},{id:"project-on@fixture-market",enabled:true}],claude_skill_folders:["project-only-skill"],claude_mcp:[{id:"project-mcp",hostname:"project.example.com"}],agent_skill_folders:["codex-project-skill"],codex_mcp:[{id:"codex-project-mcp",hostname:"codex.example.com"}],pi_skill_folders:["pi-project-skill"],pi_mcp:[{id:"pi-project-mcp",kind:"definition",hostname:"pi-project.example.com"},{id:"pi-project-override",kind:"override",hostname:null}],antigravity_mcp:[{id:"agy-project-mcp",hostname:"agy-project.example.com"}]} : {protocol:1,kind:"project_tool_declarations",repository_id:"repo_b",codex_plugin_declarations:[],claude_plugin_declarations:[],claude_skill_folders:[],claude_mcp:[],agent_skill_folders:[],codex_mcp:[],pi_skill_folders:[],pi_mcp:[],antigravity_mcp:[]}}
              tab={toolsTab()} onTab={(next) => toolsTab.set(next)} />
          </If>

          <If when={tab() === "board"}>
            <BoardPage
              locationItem={boardItem()}
              repositories={SAMPLE_REPOS}
              selectedRepoId={REPO_ID}
              origin={null}
              refreshTick={0}
              questions={{scope:()=>null,rows:()=>new Map(),reload:()=>{}}}
              onOpen={handleOpen}
              initialParents={{ state: "ok", list: SAMPLE_PARENTS }}
              initialSeats={
                seatsUnavailable()
                  ? { state: "unavailable", reason: "parents_hc_failed" }
                  : { state: "ok", seats: SAMPLE_SEATS_BOARD }
              }
              initialBoard={{ state: "ok", board: SAMPLE_BOARD }}
            />
          </If>
        </View>
      </View>
    </Window>
  );
}

mount(() => <Batch3BTestRoot />);
