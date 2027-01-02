import type { BbsHomeV1 } from "@rh/core/board/bbs";
import type { DevActivityItem, DevActivitySnapshotV2 } from "@rh/core/dev-activity/types";

const observed = "2026-12-20T03:15:00.000Z";
const scheduled = "2027-01-01T08:30:00.000Z";

export const HOME_BOARD: BbsHomeV1 = {
  status: "2 repositories, 2 known owner waits",
  next_check_at: scheduled,
  repositories: [
    {
      repository_id: "42",
      operator_repository_id: "repo_0123456789abcdef",
      freshness: "fresh",
      parents: [{ parent: 120, observed_at: observed, freshness: "fresh" }],
      active_assignments: 3, held_slots: 2, unread: 1, open_issues: 7, owner_waits: 1,
      next_check_at: scheduled,
    },
    {
      repository_id: "77",
      operator_repository_id: "repo_fedcba9876543210",
      freshness: "stale",
      parents: [{ parent: 210, observed_at: observed, freshness: "stale" }],
      active_assignments: null, held_slots: 0, unread: null, open_issues: null, owner_waits: null,
      next_check_at: null,
    },
  ],
  owner_waits: [
    {
      kind: "wait", repository_id: "42", parent: 120, target_kind: "pull_request",
      target_number: 125, category: "deployment_request", id: "a".repeat(64), created_at: "2026-12-20T01:15:00.000Z",
    },
    {
      kind: "wait", repository_id: "77", parent: null, target_kind: "question",
      target_number: 213, category: "ordinary", id: "b".repeat(64), created_at: "2026-12-20T02:55:00.000Z",
    },
  ],
  recent_merges: [
    { kind: "merge", repository_id: "77", parent: 210, pr: 217, merged_at: observed },
    { kind: "merge", repository_id: "42", parent: 120, pr: 123, merged_at: null },
  ],
};

type Pull = Pick<NonNullable<DevActivityItem["pull_request"]>, "number" | "title" | "state" | "updated_at" | "merged_at">;

const pullItem = (repository_id: string, pull: Pull): DevActivityItem => ({
  id: `${repository_id}:pr-${pull.number}`, repository_id, branch: `pr-${pull.number}`, title: pull.title,
  column: pull.state === "merged" ? "shipped" : "building", column_since: null,
  hidden: pull.state === "closed" ? "closed_unmerged" : null, worktrees: [],
  pull_request: {
    ...pull, url: `https://github.com/aimpact-inc/sample/pull/${pull.number}`, is_draft: false, base_branch: "main",
    merge_state: "UNKNOWN", ci: pull.state === "open" ? "pending" : null, ci_at: null, review: "none", closed_at: pull.merged_at,
    head_sha: null, changed_files: pull.state === "open" ? { state: "ok", paths: [] } : null,
  },
});

/** Dev Activity of the two `HOME_BOARD` repositories: two PRs merged on the local day of `now`, one the day before. */
export function homeActivity(now: number): DevActivitySnapshotV2 {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const at = (seconds: number) => new Date(midnight + seconds * 1000).toISOString();
  const [first, second] = HOME_BOARD.repositories.map(card => card.operator_repository_id) as [string, string];
  const pull = (number: number, title: string, state: Pull["state"], seconds: number): Pull =>
    ({ number, title, state, updated_at: at(seconds), merged_at: state === "merged" ? at(seconds) : null });
  return {
    projection_version: "repo-harness.dev-activity.v2", status: "ready", collected_at: at(0), unreadable_registrations: 0,
    repositories: [[first, "repo-harness"] as const, [second, "repo-harness-page"] as const].map(([repository_id, display_name]) => ({
      repository_id, display_name, github: `aimpact-inc/${display_name}`, default_branch: "main",
      sources: [{ kind: "github", status: "ok", reason: null, observed_at: at(0) }],
    })),
    items: [
      pullItem(first, pull(119, "Older open change", "open", -7200)),
      pullItem(first, pull(125, "Ship the console", "open", 30)),
      pullItem(first, pull(118, "Abandoned change", "closed", 60)),
      pullItem(first, pull(123, "Retry the collector", "merged", 0)),
      pullItem(second, pull(217, "Fix the page header", "merged", 20)),
      pullItem(second, pull(216, "Yesterday's change", "merged", -60)),
    ],
    attention: [],
  };
}
