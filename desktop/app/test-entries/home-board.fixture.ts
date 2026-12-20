import type { BbsHomeV1 } from "@rh/core/board/bbs";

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
      target_number: 125, category: "deployment_request", id: "a".repeat(64),
    },
    {
      kind: "wait", repository_id: "77", parent: null, target_kind: "question",
      target_number: 213, category: "ordinary", id: "b".repeat(64),
    },
  ],
  recent_merges: [
    { kind: "merge", repository_id: "77", parent: 210, pr: 217, merged_at: observed },
    { kind: "merge", repository_id: "42", parent: 120, pr: 123, merged_at: null },
  ],
};
