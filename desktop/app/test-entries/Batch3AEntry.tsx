import "../theme/fonts";
import { mount, setColorScheme, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { ArchitectureMapV1 } from "@rh/core/operator/architecture-map";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import type { SetupSnapshotV2 } from "@rh/core/setup/types";
import {
  RUNTIME_OVERLAY_VERSION,
  type RuntimeOverlay,
} from "@rh/core/operator/runtime-status";
import { Button } from "../ui";
import type { ArchitectureMapRead } from "../features/architecture/architecture-api";
import { HomePage } from "../features/home/HomePage";
import { fetchBbsHome } from "../api/client";
import { workspaceHash } from "../api/location";
import { setOperatorLocale } from "../i18n";
import { decodeBbsHome } from "@rh/core/board/bbs";
import { HOME_BOARD } from "./home-board.fixture";
import { NewProjectDialog } from "../shell/NewProjectDialog";
import { RepositorySwitcher } from "../shell/RepositorySwitcher";
import { RuntimeBadges } from "../shell/RuntimeBadges";

const REPO_ID = "repo_0123456789abcdef";
const OTHER_REPO_ID = "repo_fedcba9876543210";
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const COMMIT_C = "c".repeat(40);

const SAMPLE_REPOS: readonly OperatorRepositoryV1[] = [
  {
    repository_id: REPO_ID,
    display_name: "repo-harness",
    access_mode: "read_write",
  },
  {
    repository_id: OTHER_REPO_ID,
    display_name: "repo-harness-page",
    access_mode: "read_only",
  },
];

/** More rows than the switcher shows at one time. */
const MANY_REPOS: readonly OperatorRepositoryV1[] = Array.from({ length: 20 }, (_, index) => ({
  repository_id: `repo_many${index}`,
  display_name: `project-${index}`,
  access_mode: "read_only",
}));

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
        {
          kind: "github",
          status: "ok",
          reason: null,
          observed_at: "2026-12-04T09:58:00.000Z",
        },
        {
          kind: "git",
          status: "ok",
          reason: null,
          observed_at: "2026-12-04T09:59:00.000Z",
        },
      ],
    },
  ],
  items: [
    {
      id: "item-pr-101",
      repository_id: REPO_ID,
      title: "Fix Operator Protocol 4 write token",
      column: "ready_to_merge",
      column_since: "2026-12-04T09:40:00.000Z",
      hidden: null,
      branch: "fix/op-p4",
      worktrees: [],
      pull_request: {
        number: 101,
        title: "Fix Operator Protocol 4 write token",
        url: "https://github.com/aimpact-inc/repo-harness/pull/101",
        state: "open",
        is_draft: false,
        base_branch: "main",
        merge_state: "CLEAN",
        ci: "success",
        review: "approved",
        updated_at: "2026-12-04T09:50:00.000Z",
        merged_at: null,
        closed_at: null,
        head_sha: "abc1234",
        changed_files: {
          state: "ok",
          paths: ["src/effects/operator/server.ts"],
        },
      },
    },
    {
      id: "item-pr-102",
      repository_id: REPO_ID,
      title: "Building worktree UI",
      column: "building",
      column_since: "2026-12-04T09:45:00.000Z",
      hidden: null,
      branch: "feat/worktree-ui",
      worktrees: [],
      pull_request: {
        number: 102,
        title: "Building worktree UI",
        url: "https://github.com/aimpact-inc/repo-harness/pull/102",
        state: "open",
        is_draft: false,
        base_branch: "main",
        merge_state: "BLOCKED",
        ci: "pending",
        review: "review_required",
        updated_at: "2026-12-04T09:55:00.000Z",
        merged_at: null,
        closed_at: null,
        head_sha: "def5678",
        changed_files: {
          state: "ok",
          paths: ["app/features/home/HomePage.tsx"],
        },
      },
    },
  ],
  attention: [
    {
      kind: "ready_to_merge",
      subject_id: "item-pr-101",
      repository_id: REPO_ID,
      summary: "PR #101 is ready to merge",
      waiting_since: "2026-12-04T09:50:00.000Z",
      url: "https://github.com/aimpact-inc/repo-harness/pull/101",
      command: null,
    },
  ],
};

/** The switcher's snapshot: the second repository has a record and no GitHub remote. */
const SWITCHER_DEV_ACTIVITY: DevActivitySnapshotV2 = {
  ...SAMPLE_DEV_ACTIVITY,
  repositories: [
    ...SAMPLE_DEV_ACTIVITY.repositories,
    {
      repository_id: OTHER_REPO_ID,
      display_name: "repo-harness-page",
      github: null,
      default_branch: "main",
      sources: [{ kind: "git", status: "ok", reason: null, observed_at: "2026-12-04T09:59:00.000Z" }],
    },
  ],
};

/**
 * The switcher's Dev Activity read before it has a record of each registered repository: the first read is in
 * progress, the read failed, or the snapshot has no record of the second repository.
 */
type ColdSwitcherState = "loading" | "failed" | "partial";
const COLD_SWITCHER_STATES: readonly ColdSwitcherState[] = ["loading", "failed", "partial"];

/** The PR merged at load time counts as merged today; the open PR with failed checks counts as a failed check. */
const MERGED_NOW = new Date().toISOString();
const HOME_DEV_ACTIVITY: DevActivitySnapshotV2 = {
  ...SAMPLE_DEV_ACTIVITY,
  items: [
    ...SAMPLE_DEV_ACTIVITY.items,
    {
      id: "item-pr-103",
      repository_id: REPO_ID,
      title: "Retry the dev activity collector",
      column: "verifying",
      column_since: "2026-12-04T09:55:00.000Z",
      hidden: null,
      branch: "fix/collector-retry",
      worktrees: [],
      pull_request: {
        number: 103,
        title: "Retry the dev activity collector",
        url: "https://github.com/aimpact-inc/repo-harness/pull/103",
        state: "open",
        is_draft: false,
        base_branch: "main",
        merge_state: "BLOCKED",
        ci: "failure",
        review: "review_required",
        updated_at: "2026-12-04T09:56:00.000Z",
        merged_at: null,
        closed_at: null,
        head_sha: "fed9876",
        changed_files: { state: "ok", paths: ["src/effects/dev-activity/collect.ts"] },
      },
    },
    {
      id: "item-pr-104",
      repository_id: REPO_ID,
      title: "Ship the title bar switch",
      column: "shipped",
      column_since: MERGED_NOW,
      hidden: null,
      branch: "feat/title-bar-switch",
      worktrees: [],
      pull_request: {
        number: 104,
        title: "Ship the title bar switch",
        url: "https://github.com/aimpact-inc/repo-harness/pull/104",
        state: "merged",
        is_draft: false,
        base_branch: "main",
        merge_state: "UNKNOWN",
        ci: null,
        review: "approved",
        updated_at: MERGED_NOW,
        merged_at: MERGED_NOW,
        closed_at: MERGED_NOW,
        head_sha: null,
        changed_files: null,
      },
    },
  ],
};

const SAMPLE_SETUP: SetupSnapshotV2 = {
  projection_version: "repo-harness.setup.v2",
  status: "ready",
  reason: null,
  collected_at: "2026-12-04T10:00:00.000Z",
  setup_status: "blocked",
  summary: { ok: 4, warn: 1, fail: 1, na: 0, needs_agent: 0 },
  checks: [
    { id: "doctor.skill-projection", status: "warn", title: "Skill projection link drift", detail: "", command: "rh update" },
    { id: "status.adapter.codex", status: "fail", title: "Codex adapter missing", detail: "", command: null },
  ],
  hosts: [],
  skills: [],
  skill_roots: [],
  install_selection: null,
  hooks: [],
  hook_usage: null,
  fleet: [],
};

const SETUP_TIMEOUT: SetupSnapshotV2 = {
  ...SAMPLE_SETUP,
  status: "unavailable",
  reason: "setup_check_timeout",
  collected_at: null,
  setup_status: null,
  summary: null,
  checks: [],
};

/** A map whose changes layer has two commits today, both in one capability. */
const HOME_MAP: ArchitectureMapV1 = {
  schema_version: "repo-harness.architecture-map.v7",
  repository_id: REPO_ID,
  commit: COMMIT_A,
  head_ref: "main",
  archctx_version: "0.9.0",
  collected_at: "2026-12-04T10:00:00.000Z",
  nodes: [
    {
      id: "capability.core.a",
      kind: "capability",
      name: "Alpha",
      status: "active",
      layer: "interface",
      parent: null,
      summary: "Alpha cap",
      domain: "core",
      namespace: null,
      mount: null,
    },
  ],
  relations: [],
  flows: [],
  flow_evidence: [],
  sizes: { state: "ok", nodes: [{ id: "capability.core.a", files: 2, lines: 300 }] },
  dependencies: { state: "ok", edges: [] },
  layer_order: { state: "ok", layers: ["interface"] },
  layers: {
    changes: {
      state: "ok",
      since: "2026-12-04T00:00:00.000Z",
      base: COMMIT_C,
      commits: [
        { sha: COMMIT_A, subject: "feat: alpha two", nodes: ["capability.core.a"] },
        { sha: COMMIT_B, subject: "feat: alpha one", nodes: ["capability.core.a"] },
      ],
      model: [],
      paths: [{ path: "src/alpha.ts", added: 3, deleted: 1, owners: ["capability.core.a"], reason_codes: [] }],
      unowned_paths: [],
      nodes: [{ id: "capability.core.a", files: 1 }],
      dependents: [],
      dependency_coverage: "complete",
      flow_steps: { status: "known", reason_codes: [], items: [] },
      truncated: { paths: false, nodes: false, relations: false, flow_steps: false, dependents: false, model: false },
    },
    violations: {
      debt: { state: "ok", items: [] },
      flows: { state: "ok", selectors: 0, proven: 0, unproven: 0, used_unproven: 0, evidence: [], unprovable: [] },
      anchors: { state: "ok", citations: 0, nodes: [] },
      dependencies: { state: "ok", edges: [] },
      layer_direction: { state: "ok", imports: 0, edges: [] },
    },
    pull_requests: { state: "ok", observed_at: "2026-12-04T10:00:00.000Z", pull_requests: [] },
    tests: { state: "unavailable", reason: "no_daily_run" },
    decisions: { state: "ok", items: [] },
  },
};

const SAMPLE_RUNTIME: RuntimeOverlay = {
  projection_version: RUNTIME_OVERLAY_VERSION,
  status: "unavailable",
  reason: {
    code: "hc_version_mismatch",
    expected: { min_version: "0.9.1" },
    actual: { version: "0.8.0" },
  },
  observed_at: "2026-12-04T10:00:00.000Z",
  source_epoch: 1,
  unclaimed: 2,
  badges: [],
  native_sources: [],
};

type Tab = "home" | "home-live" | "home-bridge" | "switcher" | "switcher-cold" | "switcher-many" | "runtime";
const TABS: readonly Tab[] = ["home", "home-live", "switcher", "switcher-cold", "switcher-many", "runtime", "home-bridge"];

function Batch3ATestRoot() {
  const tab = signal<Tab>("home");
  const homeErrorFirst = signal(true);
  const setupTimedOut = signal(false);
  // When set, the next map read answers `architecture_map_pending` once. A plain
  // variable, not a signal: the Home read effect must not track it.
  let mapPendingOnce = false;
  const selectedRepo = signal<string | null>(REPO_ID);
  const newProjectOpen = signal(false);
  const coldSwitcher = signal<ColdSwitcherState>("loading");
  const manySelected = signal("repo_many19");
  const tick = signal(1);
  const registry = signal<readonly OperatorRepositoryV1[] | null>(SAMPLE_REPOS);
  const route = signal("");
  const preview = signal(false);
  const homeReads = signal<readonly string[]>([]);
  const record = async (read: string) => {
    await Promise.resolve();
    homeReads.update((reads) => [...reads, read]);
  };
  const readArchitectureMap = async (_origin: string, repositoryId: string): Promise<ArchitectureMapRead> => {
    if (mapPendingOnce) {
      mapPendingOnce = false;
      await record(`architecture_map_pending:${repositoryId}`);
      return { state: "unavailable", reason: "architecture_map_pending" };
    }
    await record(`architecture_map:${repositoryId}`);
    return { state: "ok", map: HOME_MAP };
  };
  const readBbsHome = async () => {
    await record("bbs");
    return decodeBbsHome(HOME_BOARD);
  };
  // A pending native-module stand-in blocks the NSH test driver. Hold the decoded reply inside the app.
  let delayNext = false;
  let release: (() => void) | undefined;
  const readBridge = async () => {
    const hold = delayNext;
    delayNext = false;
    const reply = await fetchBbsHome();
    if (hold) await new Promise<void>(resolve => { release = resolve; });
    return reply;
  };

  return (
    <Window id="main" title="Batch 3A Test Harness" titleBar={{ style: "hidden" }}>
      <View class="flex-1 flex-col bg-background">
        <If when={!preview()}>
          <View class="flex-row flex-wrap gap-2 p-3 border-b border-border bg-recessed">
            {TABS.map((k) => (
              <Button
                testID={`switch-${k}`}
                size="sm"
                variant={tab() === k ? "default" : "outline"}
                onPress={() => tab.set(k)}
              >
                {k}
              </Button>
            ))}
            <Button
              testID="toggle-home-state"
              size="sm"
              variant="ghost"
              onPress={() => homeErrorFirst.set(!homeErrorFirst())}
            >
              toggle-home
            </Button>
            <Button
              testID="toggle-setup-timeout"
              size="sm"
              variant="ghost"
              onPress={() => setupTimedOut.set(!setupTimedOut())}
            >
              toggle-setup
            </Button>
            <Button
              testID="toggle-map-pending"
              size="sm"
              variant="ghost"
              onPress={() => { mapPendingOnce = true; }}
            >
              map-pending
            </Button>
            <Button size="sm" testID="many-repos" onPress={() => registry.set(Array.from({ length: 7 }, (_, n) => ({
              repository_id: `repo_000000000000000${n}`, display_name: `project-${n}`, access_mode: "read_only" as const,
            })))}>
              many
            </Button>
            <If when={tab() === "home-live"}>
              <Button size="sm" testID="preview-zh" onPress={() => { setOperatorLocale("zh"); preview.set(true); }}>
                中文
              </Button>
              <Button size="sm" testID="preview-dark" onPress={() => setColorScheme("dark")}>dark</Button>
              <Button size="sm" testID="preview-light" onPress={() => setColorScheme("light")}>light</Button>
            </If>
            <If when={tab() === "home-bridge"}>
              <Button size="sm" testID="delay-bbs" onPress={() => { delayNext = true; tick.update(n => n + 1); }}>delay</Button>
              <Button size="sm" testID="release-bbs" onPress={() => release?.()}>release</Button>
              <Button size="sm" testID="refresh-bbs" onPress={() => tick.update(n => n + 1)}>refresh</Button>
              <Button size="sm" testID="remove-repo" onPress={() => registry.set(SAMPLE_REPOS.slice(1))}>remove</Button>
              <Button size="sm" testID="registry-error" onPress={() => registry.set(null)}>error</Button>
            </If>
          </View>
        </If>

        <View class="flex-1">
          <If when={tab() === "home"}>
            <HomePage
              repositories={SAMPLE_REPOS}
              devActivity={homeErrorFirst() ? null : SAMPLE_DEV_ACTIVITY}
              devActivityError={homeErrorFirst() ? "network_error" : null}
              setup={null}
              setupLoading={true}
              setupFailedReason={null}
              repositoryId={null}
              origin={null}
              refreshTick={0}
              onNavigate={() => {}}
            />
          </If>

          <If when={tab() === "home-live" || tab() === "home-bridge"}>
            <View class="flex-1">
              <If when={route()}><Text>{route()}</Text></If>
              <If when={!preview()}>
                <View testID="home-reads" class="flex-row gap-2 px-3">
                  <Each of={homeReads()} key={(read) => read}>
                    {(read) => <Text testID={`home-read-${read().split(":")[0]}`}>{`read ${read()}`}</Text>}
                  </Each>
                </View>
              </If>
              <HomePage
                repositories={registry()}
                devActivity={tab() === "home-live" ? HOME_DEV_ACTIVITY : null}
                devActivityError={tab() === "home-live" ? null : "network_error"}
                setup={setupTimedOut() ? SETUP_TIMEOUT : SAMPLE_SETUP}
                setupLoading={false}
                setupFailedReason={setupTimedOut() ? "setup_check_timeout" : null}
                repositoryId={tab() === "home-live" ? REPO_ID : null}
                origin="http://127.0.0.1:43123"
                refreshTick={tick()}
                onNavigate={(next) => route.set(workspaceHash(next))}
                readBbsHome={tab() === "home-live" ? readBbsHome : readBridge}
                readArchitectureMap={readArchitectureMap}
              />
            </View>
          </If>

          <If when={tab() === "switcher"}>
            <View class="flex-row items-center gap-2 p-3">
              <RepositorySwitcher
                repositories={SAMPLE_REPOS}
                selectedRepoId={selectedRepo()}
                devActivity={SWITCHER_DEV_ACTIVITY}
                devActivityError={null}
                onSelect={(id) => selectedRepo.set(id)}
                onNewProject={() => newProjectOpen.set(true)}
                now={Date.parse("2026-12-04T10:05:00.000Z")}
              />
              <NewProjectDialog open={newProjectOpen()} onOpenChange={(open) => newProjectOpen.set(open)} />
              <Text testID="switcher-selected">{selectedRepo() ?? ""}</Text>
            </View>
          </If>

          <If when={tab() === "switcher-many"}>
            <View class="flex-row items-center gap-2 p-3">
              <RepositorySwitcher
                repositories={MANY_REPOS}
                selectedRepoId={manySelected()}
                devActivity={null}
                devActivityError={null}
                onSelect={(id) => manySelected.set(id)}
                onNewProject={() => {}}
              />
            </View>
          </If>

          <If when={tab() === "switcher-cold"}>
            <View class="flex-row items-center gap-2 p-3">
              {COLD_SWITCHER_STATES.map((state) => (
                <Button
                  testID={`switcher-cold-${state}`}
                  size="sm"
                  variant={coldSwitcher() === state ? "default" : "outline"}
                  onPress={() => coldSwitcher.set(state)}
                >
                  {state}
                </Button>
              ))}
              <RepositorySwitcher
                repositories={SAMPLE_REPOS}
                selectedRepoId={REPO_ID}
                devActivity={coldSwitcher() === "partial" ? SAMPLE_DEV_ACTIVITY : null}
                devActivityError={coldSwitcher() === "failed" ? "network_error: fetch failed" : null}
                onSelect={() => {}}
                onNewProject={() => {}}
                now={Date.parse("2026-12-04T10:05:00.000Z")}
              />
            </View>
          </If>

          <If when={tab() === "runtime"}>
            <View class="flex-row justify-end p-3">
              <RuntimeBadges
                origin={null}
                refreshTick={0}
                initialOverlay={SAMPLE_RUNTIME}
                now={Date.parse("2026-12-04T10:05:00.000Z")}
              />
            </View>
          </If>
        </View>
      </View>
    </Window>
  );
}

mount(() => <Batch3ATestRoot />);
