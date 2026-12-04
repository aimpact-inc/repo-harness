import "../theme/fonts";
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import type { DevActivitySnapshotV2 } from "../contracts/src/core/dev-activity/types";
import type { NotifyStatusV1 } from "../contracts/src/core/operator/notify-status";
import type { OperatorRepositoryV1 } from "../contracts/src/core/operator/repositories";
import {
  RUNTIME_OVERLAY_VERSION,
  type RuntimeOverlay,
} from "../contracts/src/core/operator/runtime-status";
import type { WorktreesSnapshot } from "../contracts/src/core/public-projections/worktrees";
import type { TestsRead } from "../api/reads";
import { RhButton } from "../ui";
import { HomePage } from "../features/home/HomePage";
import { RepositoriesPage } from "../features/repositories/RepositoriesPage";
import { SystemPage } from "../features/system/SystemPage";
import { TestsPage } from "../features/tests/TestsPage";
import { ToolsPage } from "../features/tools/ToolsPage";
import { WorktreesPage } from "../features/worktrees/WorktreesPage";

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
          paths: ["app/features/worktrees/WorktreesPage.tsx"],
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

const SAMPLE_WORKTREES: WorktreesSnapshot = {
  version: 1,
  status: "ready",
  collected_at: "2026-12-04T10:00:00.000Z",
  repositories: [
    {
      repository_id: REPO_ID,
      display_name: "repo-harness",
      status: "ready",
      worktrees: [
        {
          id: "wt_" + "a".repeat(64),
          repository_id: REPO_ID,
          directory: "wt-green-merged",
          branch: "feat/merged-ok",
          source: "contract",
          judgment: "green",
          reasons: [],
          size_bytes: 2 * 1024 * 1024,
          size_observed_at: "2026-12-04T10:00:00.000Z",
          process_count: 0,
          dirty_files: 0,
          ignored_entries: 0,
          unpushed_commits: 0,
          merge: "ancestor",
          record: null,
        },
        {
          id: "wt_" + "b".repeat(64),
          repository_id: REPO_ID,
          directory: "wt-yellow-dirty",
          branch: "feat/wip-branch",
          source: "manual",
          judgment: "yellow",
          reasons: ["dirty"],
          size_bytes: 1024 * 1024,
          size_observed_at: "2026-12-04T10:00:00.000Z",
          process_count: 0,
          dirty_files: 3,
          ignored_entries: 0,
          unpushed_commits: 1,
          merge: "unmerged",
          record: null,
        },
        {
          id: "wt_" + "c".repeat(64),
          repository_id: REPO_ID,
          directory: "main-checkout",
          branch: "main",
          source: "manual",
          judgment: "red",
          reasons: ["primary"],
          size_bytes: 4 * 1024 * 1024,
          size_observed_at: "2026-12-04T10:00:00.000Z",
          process_count: 1,
          dirty_files: 0,
          ignored_entries: 0,
          unpushed_commits: 0,
          merge: "ancestor",
          record: null,
        },
      ],
    },
  ],
  unassigned: [],
};

const SAMPLE_TESTS_OK: TestsRead = {
  state: "ok",
  snapshot: {
    protocol: 1,
    kind: "operator_tests",
    repository_id: REPO_ID,
    collected_at: "2026-12-04T09:50:00.000Z",
    run: {
      id: 4242,
      attempt: 1,
      head_sha: "0".repeat(40),
      created_at: "2026-12-04T09:40:00.000Z",
      conclusion: "failure",
      channel: "daily_full",
    },
    projection: {
      state: "ok",
      files: [
        {
          file: "tests/unit/operator.test.ts",
          command: "bun test tests/unit/operator.test.ts",
          capabilities: [{ id: "capability.operator.board", via: ["import"] }],
        },
      ],
    },
    results: {
      state: "ok",
      files: [
        {
          file: "tests/unit/operator.test.ts",
          duration_ms: 120,
          cases: [
            { name: "serves dev activity", suite: "operator", result: "passed", duration_ms: 40 },
            { name: "enforces write token", suite: "operator", result: "failed", duration_ms: 80 },
          ],
        },
      ],
    },
    repairs: {
      state: "ok",
      issues: [],
    },
  },
};

const SAMPLE_TESTS_UNAVAILABLE: TestsRead = {
  state: "unavailable",
  reason: "no_daily_run",
};

const SAMPLE_NOTIFY: NotifyStatusV1 = {
  protocol: 2,
  kind: "operator_notify_status",
  relay: "live",
  observed_at: "2026-12-04T10:00:00.000Z",
  config: {
    WEBHOOK_URL: "missing",
    WEBHOOK_KEY: "missing",
    SLACK_WEBHOOK_URL: "configured",
  },
  last_delivery: {
    at: "2026-12-04T09:59:00.000Z",
    result: "succeeded",
  },
};

const SAMPLE_RUNTIME: RuntimeOverlay = {
  projection_version: RUNTIME_OVERLAY_VERSION,
  status: "ready",
  reason: null,
  observed_at: "2026-12-04T10:00:00.000Z",
  source_epoch: 1,
  unclaimed: 0,
  badges: [],
  native_sources: [],
};

function Batch3ATestRoot() {
  const tab = signal<"tools" | "home" | "worktrees" | "repositories" | "tests" | "system">("tools");
  const selectedToolId = signal<string | null>(null);
  const homeErrorFirst = signal(true);
  const testsUnavailable = signal(false);
  const worktreesReloaded = signal(0);

  return (
    <Window id="main" title="Batch 3A Test Harness" titleBar={{ style: "hidden" }}>
      <View class="flex-1 flex-col bg-background">
        <View class="flex-row flex-wrap gap-2 p-3 border-b border-border bg-recessed">
          {(["tools", "home", "worktrees", "repositories", "tests", "system"] as const).map((k) => (
            <RhButton
              testID={`switch-${k}`}
              size="sm"
              variant={tab() === k ? "primary" : "outline"}
              label={k}
              onPress={() => tab.set(k)}
            />
          ))}
          <RhButton
            testID="toggle-home-state"
            size="sm"
            variant="ghost"
            label="toggle-home"
            onPress={() => homeErrorFirst.set(!homeErrorFirst())}
          />
          <RhButton
            testID="toggle-tests-state"
            size="sm"
            variant="ghost"
            label="toggle-tests"
            onPress={() => testsUnavailable.set(!testsUnavailable())}
          />
        </View>

        <View class="flex-1">
          <If when={tab() === "tools"}>
            <ToolsPage
              toolId={selectedToolId()}
              onOpen={(id) => selectedToolId.set(id)}
              onClose={() => selectedToolId.set(null)}
            />
          </If>

          <If when={tab() === "home"}>
            <HomePage
              devActivity={homeErrorFirst() ? null : SAMPLE_DEV_ACTIVITY}
              devActivityError={homeErrorFirst() ? "network_error" : null}
              worktrees={SAMPLE_WORKTREES}
              origin={null}
              refreshTick={0}
              onNavigate={() => {}}
            />
          </If>

          <If when={tab() === "worktrees"}>
            <WorktreesPage
              snapshot={SAMPLE_WORKTREES}
              loading={false}
              unreachable={false}
              refreshFailed={false}
              origin={null}
              onReload={() => worktreesReloaded.update((n) => n + 1)}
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

          <If when={tab() === "tests"}>
            <TestsPage
              repositoryId={REPO_ID}
              origin={null}
              refreshTick={0}
              initialRead={testsUnavailable() ? SAMPLE_TESTS_UNAVAILABLE : SAMPLE_TESTS_OK}
            />
          </If>

          <If when={tab() === "system"}>
            <SystemPage
              devActivity={SAMPLE_DEV_ACTIVITY}
              origin={null}
              version="0.38.4"
              refreshTick={0}
              initialNotifyStatus={SAMPLE_NOTIFY}
              initialRuntimeOverlay={SAMPLE_RUNTIME}
              initialReportingHosts={[
                { host: "claude", state: "configured", preset: "follow" },
              ]}
            />
          </If>
        </View>
      </View>
    </Window>
  );
}

mount(() => <Batch3ATestRoot />);
