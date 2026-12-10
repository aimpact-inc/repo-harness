import "../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import type { DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";
import type { OperatorRepositoryV1 } from "@rh/core/operator/repositories";
import {
  RUNTIME_OVERLAY_VERSION,
  type RuntimeOverlay,
} from "@rh/core/operator/runtime-status";
import { Button } from "../ui";
import { HomePage } from "../features/home/HomePage";
import { RepositoriesPage } from "../features/repositories/RepositoriesPage";
import { RuntimeBadges } from "../shell/RuntimeBadges";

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

function Batch3ATestRoot() {
  const tab = signal<"home" | "repositories" | "runtime">("home");
  const homeErrorFirst = signal(true);

  return (
    <Window id="main" title="Batch 3A Test Harness" titleBar={{ style: "hidden" }}>
      <View class="flex-1 flex-col bg-background">
        <View class="flex-row flex-wrap gap-2 p-3 border-b border-border bg-recessed">
          {(["home", "repositories", "runtime"] as const).map((k) => (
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
        </View>

        <View class="flex-1">
          <If when={tab() === "home"}>
            <HomePage
              devActivity={homeErrorFirst() ? null : SAMPLE_DEV_ACTIVITY}
              devActivityError={homeErrorFirst() ? "network_error" : null}
              origin={null}
              refreshTick={0}
              onNavigate={() => {}}
            />
          </If>

          <If when={tab() === "repositories"}>
            <RepositoriesPage
              repositories={SAMPLE_REPOS}
              staleCount={1}
              devActivity={SAMPLE_DEV_ACTIVITY}
              origin={null}
              refreshTick={0}
              error={null}
              onSelectRepo={() => {}}
            />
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
