# Replan (optional, large multi-PR batches)

A replan refreshes the board of a large multi-PR parent issue. The orchestrator collects the evidence, decides each row and updates the board itself. This file is the single authority for replan.

## 1. Triggers

Replan when any of these holds:

- The owner asks for one.
- Three or more open issues or PRs fall outside the parent's latest `plan`.
- A claim has no `issue claim status` for one working session, or the lowest unmerged PR in `merge_order` is blocked.
- A PR still has a blocking finding after its round-3 fix check, or loses round-3 eligibility (`acceptor.md` §2.2).
- No PR merged for 4 hours while ready or accepted PRs sit in `merge_order`.

## 2. Evidence

Read the board, the open PRs, CI and the claims again. Use the read-only `explorer` for wide scans and keep the judgment yourself. Cite a file and symbol, a comment URL, a PR URL or a CI run for each row:

1. **Staleness map:** table `| Item | Recommendation (valid, fix body, close, duplicate of #m, blocked by #m, owner hold) | Evidence |`.
2. **Edges:** blocked-by links and file-overlap edges (overlapping writers cannot run in parallel).
3. **Lanes and merge order:** parallel lanes and the new `merge_order` (`coordinator-gh.md` §9.2).
4. **Claim changes:** stalled claims to release or reassign, with the last status URL and branch head.
5. **Owner questions:** strictly `I1`/`I2`, release or deployment, or explicit product choices.

When a technical trade-off stays contested, ask the council (`orchestrator.md` §3.1).

## 3. Decision

Record the result on the board:

- Post a `decision` comment on the parent with the changed rows and their evidence.
- Post a superseding `plan` comment (`rh board post plan`) if the batch uses a plan block.
- Apply `scope change` edits, close duplicates and stale issues with a decision link, and move claims only via `board.md` handoff rules.
- Ask the owner only owner-level questions.
