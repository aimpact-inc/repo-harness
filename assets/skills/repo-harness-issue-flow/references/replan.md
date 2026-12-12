# Replan (optional, large multi-PR batches)

A replan refreshes the board of a large multi-PR parent issue when an `advisor` seat is active. The orchestrator asks the advisor for a read-only proposal, then decides each row and updates the board. Replan requires a local Herdr `advisor` seat (`remote_only` on `cloud`). This file is the single authority for replan.

The advisor holds no claim role (`advisor.md`). With `gh` granted, it writes to GitHub only with `rh board post advisor-plan`, `rh board post decision`, `rh board post hold`, `rh board post release-set-go`, and `gh issue create` (raw `gh issue comment`, `gh pr comment`, and `gh api` are denied); it does not commit, push, merge, label, edit issue/PR bodies, review, release, decide, or message workers.

## 1. Triggers

Request a replan when an advisor is active and any holds:

- The owner asks for one.
- Three or more open issues or PRs fall outside the parent's latest `plan`.
- A claim has no `issue claim status` for one working session, or the lowest unmerged PR in `merge_order` is blocked.
- A PR still has a blocking finding after its round-3 fix check, or loses round-3 eligibility (`acceptor.md` §2.2).
- No PR merged for 4 hours while ready/accepted PRs sit in `merge_order` (detected externally by `advisor.md` §2 via `[rh-notice] replan #<parent>`).

## 2. Request (orchestrator → advisor)

Send links only via `hc send <advisor terminal> <text>` (the advisor reads GitHub directly):

```text
replan request
Parent: <parent issue URL>
Main: <current main SHA>
Plan: <URL of the latest plan comment, or the parent body>
Trigger: <trigger from §1>
Question: <what the orchestrator wants decided>
Proposal: <scratch file path>
```

## 3. Proposal (advisor → orchestrator)

Write one scratch file at `Proposal:` (never in the repository) citing evidence (file/symbol, comment URL, PR URL, or CI run) in five sections:

1. **Staleness map:** table `| Item | Recommendation (valid, fix body, close, duplicate of #m, blocked by #m, owner hold) | Evidence |`.
2. **Edges:** blocked-by links and file-overlap edges (overlapping writers cannot run in parallel).
3. **Lanes and merge order:** parallel lanes and proposed `merge_order` (`coordinator-gh.md` §9.2).
4. **Claim changes:** stalled claims to release/reassign with last status URL and branch head.
5. **Owner questions:** strictly `I1`/`I2`, release/deployment, or explicit product choices.

Notify the orchestrator with `[rh-notice] replan #<parent> <proposal path>`.

## 4. Decision (orchestrator)

Accept, modify, or reject each row and record the result on the board:

- Post a `decision` comment on the parent noting changed/rejected rows.
- Post a superseding `plan` comment (`rh board post plan`) if the batch uses a plan block.
- Apply `scope change` edits, close duplicates/stale issues with a decision link, and move claims only via `board.md` handoff rules.
- Ask the owner only owner-level questions; delete the scratch proposal file afterward.
