---
name: repo-harness-cross-review
description: Route a cross-model acceptance review to rh board review for a PR of an issue-flow parent, or publish a review that a seat already did with rh review publish or rh review collect.
when_to_use: "cross review, second opinion, outside voice, codex review, independent review, 让 codex 审, 找外部意见, 二审"
---

# repo-harness-cross-review

Bot entrypoint. This Skill routes to live review commands and starts no review session.

## Mode Selection

- A PR of an issue-flow parent: run `rh board review` for the PR head, and read `repo-harness-issue-flow` for the board acceptance path.
- A review that a seat already did: run `rh review publish --seat gatekeeper|reviewer` with its receipt, or `rh review collect --seat <terminal>` for the last RECEIPT-JSON block of that seat session.
- Missing tools, stale evidence or a failing check: report the blocked step to the owner; do not start another reviewer.

## Boundaries

Attach the CI status of the head, the recorded evidence and the contract before review (`repo-harness-issue-flow`, `references/acceptor.md` §2.1). Review edits no code, never synthesizes PASS, and never bypasses a frozen reviewer policy or an OS sandbox. Review does not merge; the owner makes that decision.
