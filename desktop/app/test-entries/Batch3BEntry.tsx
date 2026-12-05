import "../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { rulesCandidateId, type WorkspaceLocation } from "../api/location";
import type { DevActivitySnapshotV2 } from "../contracts/src/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "../contracts/src/core/operator/repositories";
import type { AntigravityAcpStatusV1 } from "../contracts/src/core/operator/antigravity-acp";
import type { BotAccessSnapshotV1 } from "../contracts/src/core/operator/bot-access";
import type { SlackReviewsSnapshotV1 } from "../contracts/src/core/operator/slack-review";
import type { CliInventorySnapshotV1 } from "../contracts/src/core/setup/cli-inventory";
import type { SetupSnapshotV2 } from "../contracts/src/core/setup/types";
import type { AgentsSettingsV1 } from "../contracts/src/core/board/agents-settings";
import { DEFAULT_SEATS_CONFIG, SEAT_IDS, type SeatsSettingsV1 } from "../contracts/src/core/board/seats-settings";
import type { SeatOverridesResponseV1 } from "../contracts/src/core/board/seat-overrides";
import type { QuotaReport } from "../contracts/src/core/board/quota";
import type { RulesSnapshotV1 } from "../contracts/src/core/operator/rules";
import type { BoardV1 } from "../contracts/src/core/board/board";
import type { BoardParentsV1, BoardSeatsV1 } from "../contracts/src/core/board/parents";
import { RhButton } from "../ui";
import { AntigravityAcpPage } from "../features/antigravity-acp/AntigravityAcpPage";
import { BoardPage } from "../features/board/BoardPage";
import { createQuotaController } from "../features/board/quota-api";
import {
  createSeatOverridesController,
  createSeatsSettingsForm,
} from "../features/board/seats-api";
import { BotsPage } from "../features/bots/BotsPage";
import { CliPage } from "../features/cli/CliPage";
import { RulesPage, type RulesSegment } from "../features/rules/RulesPage";
import { createAgentsSettingsForm } from "../features/settings/settings-api";
import { AgentsPage, HooksPage, SkillsPage } from "../features/setup/SetupPages";

const REPO_ID = "repo_0123456789abcdef";

const SAMPLE_REPOS: readonly OperatorRepositoryV1[] = [
  {
    repository_id: REPO_ID,
    display_name: "repo-harness",
    access_mode: "read_write",
  },
];

const SAMPLE_DEV_ACTIVITY: DevActivitySnapshotV2 = {
  projection_version: "repo-harness.dev-activity.v2",
  collected_at: "2026-12-04T10:00:00.000Z",
  status: "ready",
  unreadable_registrations: 0,
  repositories: [
    {
      repository_id: REPO_ID,
      display_name: "repo-harness",
      github: "aimpact-inc/repo-harness",
      default_branch: "main",
      sources: [
        { kind: "github", status: "ok", reason: null, observed_at: "2026-12-04T09:58:00.000Z" },
        { kind: "git", status: "ok", reason: null, observed_at: "2026-12-04T09:59:00.000Z" },
      ],
    },
  ],
  items: [],
  attention: [],
};

const SAMPLE_SETUP: SetupSnapshotV2 = {
  projection_version: "repo-harness.setup.v2",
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
    {
      host: "claude",
      root: "~/.claude/skills",
      other_skills: [],
    },
  ],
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

const SAMPLE_AGENTS_SETTINGS: AgentsSettingsV1 = {
  protocol: 1,
  kind: "operator_agents_settings",
  config: {
    enabled: ["claude", "codex"],
    uses: { docs: ["claude"], review: ["codex"] },
    default_docs: "claude",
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
        docs_supported: true,
        capabilities: { stop: "available", steer: "session", withdraw: "session" },
      },
      {
        id: "codex",
        group: "default",
        installation: { kind: "available", via: "executable", version: "0.95.0" },
        review_supported: true,
        docs_supported: false,
        capabilities: { stop: "available", steer: "session", withdraw: "session" },
      },
    ],
  },
};

const ALL_SEAT_RANGES = Object.fromEntries(
  SEAT_IDS.map((id) => [
    id,
    {
      models: [{ runtime: "claude" as const, model: "opus" }],
      fleet: ["explorer"],
      tools: ["read" as const, "edit" as const, "shell" as const],
    },
  ]),
) as unknown as SeatsSettingsV1["ranges"]["seats"];

const SAMPLE_SEATS_SETTINGS: SeatsSettingsV1 = {
  protocol: 1,
  kind: "operator_seats_settings",
  config: { ...DEFAULT_SEATS_CONFIG, revision: "absent" },
  defaults: DEFAULT_SEATS_CONFIG,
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
    routing: {
      classes: ["important_deep", "important_fast", "simple_deep", "simple_fast", "frontend"],
      worker_seats: ["worker", "worker-deep", "worker-opus", "worker-neon", "worker-neon-deep", "worker-light"],
      frontend_seats: ["worker-opus", "worker-neon"],
    },
  },
};

const SAMPLE_OVERRIDES: SeatOverridesResponseV1 = {
  protocol: 1,
  kind: "operator_seat_overrides",
  config_revision: "absent",
  overrides: {},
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
    },
  ],
};

const SAMPLE_ACP: AntigravityAcpStatusV1 = {
  protocol: 1,
  package_url: "https://pi.dev/packages/pi-antigravity-acp-provider",
  pi: { installed: true, version: "1.4.0" },
  package: {
    installed: true,
    configured: true,
    version: "0.4.2",
    pinned_version: "0.4.2",
    source: "npm:pi-antigravity-acp-provider",
    configured_source: "npm:pi-antigravity-acp-provider",
    pin_matches: true,
    managed_by_rh: true,
  },
  acp_runtime: { installed: true, version: "2.0.0", source: "managed" },
  permission_mode: { configured: "yolo", effective: "yolo", recommended: "yolo" },
  tool_activity: { configured: "full", effective: "full", recommended: "full" },
  auth: {
    status: "authenticated",
    model_count: 2,
    models: ["gemini-4-neon", "gemini-4-carbon"],
    detail: null,
  },
  login: {
    herdr_available: true,
    commands: { install: "rh acp install", login: ["/login antigravity-acp"], setup: ["rh init"] },
  },
};

const SAMPLE_CLI: CliInventorySnapshotV1 = {
  projection_version: "repo-harness.cli-inventory.v1",
  status: "ready",
  reason: null,
  collected_at: "2026-12-04T10:00:00.000Z",
  entries: [
    {
      id: "npm:ripgrep-bin",
      source: "brew",
      package: "ripgrep",
      version: "14.1.0",
      commands: ["rg"],
      location: "~/homebrew/bin",
      size_bytes: 5_400_000,
      last_used_at: "2026-12-04T09:00:00.000Z",
      unused: false,
      github: {
        repo: "BurntSushi/ripgrep",
        candidates: [],
        monorepo: false,
        stars: 49000,
        archived: false,
        moved: false,
      },
      deprecated: false,
      uninstall: null,
    },
  ],
};

const SAMPLE_BOT_ACCESS: BotAccessSnapshotV1 = {
  protocol: 2,
  kind: "operator_bot_access",
  observed_at: "2026-12-04T10:00:00.000Z",
  bots: {
    state: "ok",
    bots: [
      {
        bot_id: "dot-bot",
        name: "Dot",
        host: "claude",
        slack_bot_id: "U0123DOT",
        herdr_agent: "claude",
      },
    ],
  },
  mcp: {
    state: "ok",
    doctor: {
      status: "ready_local",
      package_version: "0.40.0",
      config_version_ok: true,
      capabilities: {
        workspace_reader: true,
        workflow_planner: true,
        workflow_executor: true,
      },
      registered_repo_count: 1,
      allowed_root_count: 2,
      unsafe_allowed_root_count: 0,
      legacy_full_disk_read: false,
    },
  },
  registry: {
    state: "ok",
    authorization_revision: 3,
    registry_revision: "rev-3",
    repos: [
      {
        repo_id: REPO_ID,
        label: "repo-harness",
        access_mode: "read_write",
        last_audit: {
          state: "ok",
          entry: {
            at: "2026-12-04T09:50:00.000Z",
            tool: "architecture.map",
            status: "ok",
            bot: { state: "registered", bot_id: "dot-bot" },
          },
        },
      },
    ],
  },
  hc: { state: "unavailable", reason: "hc_missing" },
  notify: { state: "unavailable", reason: "notify_status_pending" },
};

const SAMPLE_REVIEWS: SlackReviewsSnapshotV1 = {
  protocol: 1,
  kind: "operator_bot_reviews",
  reason: null,
  stale: false,
  truncated: false,
  collected_at: "2026-12-04T10:00:00.000Z",
  threads: [],
};

const CANDIDATE_ID = "c".repeat(64);
const SAMPLE_RULES: RulesSnapshotV1 = {
  protocol: 1,
  kind: "operator_rules",
  repository_id: REPO_ID,
  collected_at: "2026-12-04T10:00:00.000Z",
  herdr: "ready",
  routes: [
    { class: "important_deep", seat: "worker-deep", runtime: "codex", model: "gpt-6.2-sol" },
  ],
  prompts: [
    {
      candidate_id: CANDIDATE_ID,
      route: "important_deep",
      prompt: "Enforce no-silent-catch guard in operator handlers",
    },
  ],
  status: {
    kind: "repo-harness.rules.status",
    protocol: 1,
    repository_id: REPO_ID,
    ledger: {
      head: "a".repeat(40),
      blob: "b".repeat(40),
      dirty: false,
      path: "tasks/lessons.md",
      valid: true,
      entries: 2,
      field_errors: [],
      evidence_errors: [],
    },
    themes: [
      {
        key: "theme-no-silent-catch",
        theme: "no-silent-catch",
        name: "No silent catches",
        prevention_rule: "Surface structured error codes on decode failures",
        why: "Silent catches hide contract drift",
        correction_sources: ["review"],
        seen: 2,
        enforced_by: "judgment",
        promoted: null,
        lines: [12, 34],
        governance: "judgment_unpromoted",
        actions: [{ kind: "enforce", candidate_id: CANDIDATE_ID, task: null }],
      },
    ],
  },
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
  protocol: 16,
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
      files: ["app/features/rules/RulesPage.tsx"],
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

type Tab = "agents" | "skills" | "hooks" | "acp" | "cli" | "bots" | "rules" | "board";

function Batch3BTestRoot() {
  const tab = signal<Tab>("agents");
  const setupReady = signal(false);
  const rulesSegment = signal<RulesSegment>("candidates");
  const rulesCandidate = signal<string | null>(null);
  const boardItem = signal<string | null>(null);
  const seatsUnavailable = signal(false);
  const openedTools = signal(0);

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

  const handleOpen = (next: WorkspaceLocation) => {
    if (next.workspace === "rules") {
      rulesSegment.set(next.item === "ledger" ? "ledger" : "candidates");
      rulesCandidate.set(rulesCandidateId(next.item));
    } else if (next.workspace === "board") {
      boardItem.set(next.item);
    }
  };

  return (
    <Window id="main" title="Batch 3B Test" titleBar={{ style: "hidden" }}>
      <View class="flex-1 bg-background">
        <View class="flex-row flex-wrap gap-2 p-2 border-b border-hairline">
          <RhButton testID="switch-agents" label="Agents" size="sm" onPress={() => tab.set("agents")} />
          <RhButton testID="switch-skills" label="Skills" size="sm" onPress={() => tab.set("skills")} />
          <RhButton testID="switch-hooks" label="Hooks" size="sm" onPress={() => tab.set("hooks")} />
          <RhButton testID="switch-acp" label="ACP" size="sm" onPress={() => tab.set("acp")} />
          <RhButton testID="switch-cli" label="CLI" size="sm" onPress={() => tab.set("cli")} />
          <RhButton testID="switch-bots" label="Bots" size="sm" onPress={() => tab.set("bots")} />
          <RhButton testID="switch-rules" label="Rules" size="sm" onPress={() => tab.set("rules")} />
          <RhButton testID="switch-board" label="Board" size="sm" onPress={() => tab.set("board")} />
          <RhButton
            testID="toggle-seats-unavailable"
            label="Seats unavailable"
            size="sm"
            variant="outline"
            onPress={() => seatsUnavailable.set(!seatsUnavailable())}
          />
          <RhButton
            testID="switch-board-office-room"
            label="Office room"
            size="sm"
            variant="outline"
            onPress={() => boardItem.set(`office/${REPO_ID}`)}
          />
          <RhButton
            testID="toggle-setup-state"
            label="Toggle Setup"
            size="sm"
            variant="outline"
            onPress={() => setupReady.set(!setupReady())}
          />
        </View>

        <View class="flex-1">
          <If when={tab() === "agents"}>
            <AgentsPage
              snapshot={setupReady() ? SAMPLE_SETUP : null}
              loading={!setupReady()}
              failedReason={null}
              refreshFailed={false}
              origin={null}
              refreshTick={0}
              onOpen={handleOpen}
              agentsForm={agentsForm}
              seatsForm={seatsForm}
              seatOverrides={seatOverrides}
              quota={quota}
              initialReportingHosts={[{ host: "claude", state: "configured", preset: "follow" }]}
            />
          </If>

          <If when={tab() === "skills"}>
            <SkillsPage
              snapshot={SAMPLE_SETUP}
              loading={false}
              failedReason={null}
              refreshFailed={false}
              onOpenTool={() => openedTools.update((n) => n + 1)}
            />
          </If>

          <If when={tab() === "hooks"}>
            <HooksPage
              snapshot={SAMPLE_SETUP}
              loading={false}
              failedReason={null}
              refreshFailed={false}
            />
          </If>

          <If when={tab() === "acp"}>
            <AntigravityAcpPage origin={null} refreshTick={0} initialStatus={SAMPLE_ACP} />
          </If>

          <If when={tab() === "cli"}>
            <CliPage
              origin={null}
              refreshTick={0}
              initialSnapshot={SAMPLE_CLI}
              onOpenTool={() => openedTools.update((n) => n + 1)}
            />
          </If>

          <If when={tab() === "bots"}>
            <BotsPage
              origin={null}
              refreshTick={0}
              initialAccess={SAMPLE_BOT_ACCESS}
              initialReviews={SAMPLE_REVIEWS}
            />
          </If>

          <If when={tab() === "rules"}>
            <RulesPage
              repositoryId={REPO_ID}
              origin={null}
              refreshTick={0}
              segment={rulesSegment()}
              candidateId={rulesCandidate()}
              onOpen={handleOpen}
              initialRead={{ state: "ok", snapshot: SAMPLE_RULES }}
            />
          </If>

          <If when={tab() === "board"}>
            <BoardPage
              locationItem={boardItem()}
              repositories={SAMPLE_REPOS}
              selectedRepoId={REPO_ID}
              devActivity={SAMPLE_DEV_ACTIVITY}
              devActivityError={null}
              repositoriesError={null}
              setupSnapshot={SAMPLE_SETUP}
              origin={null}
              refreshTick={0}
              onSelectRepo={() => {}}
              onOpen={handleOpen}
              initialParents={{ state: "ok", list: SAMPLE_PARENTS }}
              initialSeats={
                seatsUnavailable()
                  ? { state: "unavailable", reason: "parents_hc_failed" }
                  : { state: "ok", seats: SAMPLE_SEATS_BOARD }
              }
              initialBoard={{ state: "ok", board: SAMPLE_BOARD }}
              initialBotAccess={SAMPLE_BOT_ACCESS}
            />
          </If>
        </View>
      </View>
    </Window>
  );
}

mount(() => <Batch3BTestRoot />);
