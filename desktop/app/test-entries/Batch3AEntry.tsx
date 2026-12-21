import "../theme/fonts";
import { mount, setColorScheme, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import {
  RUNTIME_OVERLAY_VERSION,
  type RuntimeOverlay,
} from "@rh/core/operator/runtime-status";
import { Button } from "../ui";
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

type Tab = "switcher" | "switcher-cold" | "switcher-many" | "runtime";
const TABS: readonly Tab[] = ["switcher", "switcher-cold", "switcher-many", "runtime"];

function Batch3ATestRoot() {
  const tab = signal<Tab>("switcher");
  const selectedRepo = signal<string | null>(REPO_ID);
  const newProjectOpen = signal(false);
  const coldSwitcher = signal<ColdSwitcherState>("loading");
  const manySelected = signal("repo_many19");

  return (
    <Window id="main" title="Batch 3A Test Harness" titleBar={{ style: "hidden" }}>
      <View class="flex-1 flex-col bg-background">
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
        </View>

        <View class="flex-1">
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
