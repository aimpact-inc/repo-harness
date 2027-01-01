# Bot onboarding for repo-harness

This guide is **repo-harness only** (open-source). Do not put personal machine
paths or other product checkout paths here.

## First harness connect (before assuming lanes)

On the **first** connect to repo-harness for a user or repository (or when
config is unknown):

1. Inventory the current agents and runtimes (Claude, Codex, Pi, Antigravity,
   and Herdr when present).
2. Confirm how roles map to your team before dispatching:
   - project PM Bot (owns planning, context, and coordination)
   - worker seats (implement issues/PRs in isolated worktrees)
   - review seats (perform independent read-only review when required by risk)
3. Persist the user's configuration; user settings win over templates.

## Init checklist (every connect)

1. Stay in your assigned role boundary. Do not take specialist work assigned
   to another seat.
2. Follow [agentic-development-flow.md](reference-configs/agentic-development-flow.md)
   for EDD verification and risk-based review.
3. Apply post-seat cleanup:
   - Worker seats: when a task reaches Done, close panes/agents opened for it
     and report PR, head SHA, and verification output.
   - Post-merge prune: remove only **merged / clean / unowned** worktrees;
     keep open Draft PR worktrees. Other deletions need Owner approval.
   - CI runners never touch local worktrees.
4. Keep owner gates explicit: `I1` credentials/secrets, `I2` irreversible
   deletion/overwrite, `npm` releases, and `production` deployments.

### Seat lifecycle and Event-wake

Seat states: **open -> running -> blocked -> done -> closed**.

1. **Primary:** Worker Done -> short report via `rh mail send-pm` with PR,
   head SHA, and evidence -> close its own panes/agents. Do not poll or
   babysit other seats in a loop.
2. **Sparse fallback:** scan open seats, leftover panes, and worktrees
   occasionally. Report only when something is wrong; stay silent when clean.

### Dispatch brief: mandatory fields

Every coding / Herdr seat brief must include:

- `product=` (this guide: `product=repo-harness`).
- Checkout (absolute path) and worktree root.
- Pane/agent ID when seated.
- Verify command.
- Done -> worker closes its own panes/agents.
- Merge report = prune result or `kept open Draft #N`.

For a PR that meets the Low accept-seat skip in
[Review by risk](reference-configs/agentic-development-flow.md#review-by-risk),
do not start a review seat or expect an acceptance record.

## Dispatch and merge modes

| Mode | Dispatch | Acceptance | Merge |
| --- | --- | --- | --- |
| Local Herdr | A Herdr pane | The worker produces check results locally; review seats review when required by risk | `rh publication merge` in the shell |
| Cloud only | GitHub issues and comments | CI and the `acceptance record` on the PR | Cloud sandbox with repo-harness, working `gh auth` and a checkout runs `rh publication merge` |

A Bot record does not grant merge permission. The executor merges unless
`publication.acceptance_merge` is `off` on the PR base. The executor requires
the base protection's required checks (and ruleset required checks); on a base
with neither, it requires every check that ran on the head. A red or pending
check blocks the merge. The executor merges by direct squash only. The owner
manages GitHub token permissions. See
[Control Bot integration boundary](control-bot-boundary.md#bot-modes-and-merge).

## Lean load and exclusions

Use [Control Bot integration boundary](control-bot-boundary.md) for lean
load/exclude rules. Exclude `repo-harness-herdr-portal` and
`review admit` / `review revoke` by default. Only workers managing Herdr load
the `herdr` skill.

## Worktree path convention

**Harness-managed task worktrees** (per `AGENTS.md`):

- Path: `/tmp/repo-harness-wt-<slug>` (Windows: `os.tmpdir()`).
- Checkout and any host-specific worktree roots must come from the dispatch
  brief, not hardcoded paths in this guide.

## Cleanup implementation status

**Orphan pane / worktree audit — report-only:** a sparse post-merge or
scheduled audit may list leftover panes/agents and orphan/merged worktrees. Do
not auto-close or delete them. Only **merged / clean / unowned** worktrees are
eligible for automatic prune after merge; keep open Drafts. Other deletions
need Owner approval.

## Task artifacts

The GitHub issue and PR hold task identity, claim, dependencies and status; PR
and CI hold proof; `docs/feature-tree.yaml` and `docs/prds/` hold confirmed and
proposed product intent; `tasks/lessons.md` holds lessons. Do not create local
plan, sprint, contract, notes, review, todo or workstream artifacts.
