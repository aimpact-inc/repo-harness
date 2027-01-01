# Harness Overview

The harness adds a workflow contract around an existing repository. Three
layers hold every workflow fact, and each fact has one source. The user-level
[harness workflow](harness-workflow.md) applies when the repository has
`.ai/harness/policy.json`. The repository's own instructions take precedence.

| Layer | Question | Source |
| --- | --- | --- |
| Flow | Who acts, when, and in what order | [EDD](agentic-development-flow.md), with the project PM and BBS for collaborative work |
| Roles | Which seat runs which model, and which sub-agents it may call | The `seats` section of `~/.repo-harness/config.json`; sub-agent roles in `agents/fleet/` |
| Tools | How an action runs | Herdr, the review and publication commands, `contract-worktree` |

## Flow

The [EDD SOP](agentic-development-flow.md) owns the engineering lifecycle, including intent, evidence, work, verification, review, publication and reclaim. The GitHub issue and PR hold task identity, scope, evidence and status. Direct Development needs no coordination issue when no handoff or multi-writer ownership exists. The project PM and the retained `rh board` and `rh mail` commands coordinate actual work within their separate boundaries. The dedicated PM CLI/MCP and standalone Bot dispatch adapters are retired; the configured project PM executor remains distinct from those retired entrypoints.

Durable product behavior lives in `docs/spec.md` and the [feature tree](feature-tree.md). The optional [whiteboard](whiteboard.md) holds current direction, assumptions and choices, not a second history. ADRs hold durable decisions and the current architecture model holds structure. Repeated mistakes belong in `tasks/lessons.md`.

## Roles

The roles in the [EDD SOP](agentic-development-flow.md#bot-and-worker) are responsibilities, not permissions or a separate runtime. A Herdr seat is an actual process; a sub-agent runs inside a seat; a GitHub claim binds one task or PR. The PM coordinates; a Worker owns changes; a Verifier observes behavior; a Reviewer evaluates a candidate and its evidence. Model choice is advice, not a gate.

`rh seats argv <seat>` prints the launch arguments of actual worker and review seats. `agents/fleet/` holds the permitted sub-agent roles. The existing receipt-bearing board path uses [Review by risk](agentic-development-flow.md#review-by-risk), including Low skip or independent seat claims. High alone does not require two reviews. Each review records `model_relation` as evidence, not a merge condition. Old review launches must settle or reconcile under their actual binding before changing the launch packet; no alias revives old authority.

## Tools

- Worktree: create a task worktree at `{{system_tmp}}/{{repo}}-wt-{{slug}}`
  with `rh worktrees start --issue <number>`. Commit
  or push before a reboot or temp cleanup. Closeout removes only merged,
  clean and unowned worktrees.
- Dispatch: run peers in herdr-core (`hc`) terminals that Herdr.app shows
  as panes. Receipt-bearing acceptance
  uses `rh board review`; a read-only seat runs the reviewer. See
  [Herdr dispatch and notify](herdr-notify.md).
- Review: an acceptor returns one `AcceptanceReviewResult`. The session
  that runs the round publishes it with
  `rh review collect --seat <terminal> --pr <n>` from the receipt that a
  read-only review seat prints, or `rh review publish --pr <n> --receipt <path>`
  for a receipt written outside the seat flow. The merge
  executor refuses an unresolved review thread that a person started. A
  thread that a review bot (a GitHub App account) started is advisory.
- Merge: `rh publication merge` runs only when
  `publication.acceptance_merge` is not `off` on the PR base. Otherwise the
  owner merges.
- CI: run typecheck and the affected tests on the PR head. Run the full
  suite daily and before a release. A pending main-push run does not block
  the next merge.
- Architecture: read the model and declared contracts with `repo-harness-architecture`; RH.app presents the architecture. Update the architecture model only for a real
  responsibility change.

## Boundaries

- Main merge requires current-task authorization, passing checks on the
  exact head, no unresolved review threads that a person started and a
  current base. Review bot threads are advisory.
- Delete automatically only merged, clean, unowned worktrees and branches.
  Ask the user for every other deletion.
- Credentials, tokens and secrets (I1) need user approval of the exact change.
- Release and production effects need user approval of the exact artifact
  and operation.

## Adoption and configuration

`rh init` writes `.ai/harness/policy.json` and the `.gitignore` block. A registry
repository also gets `.ai/context/capabilities.json`. The policy file opts the repository in.
The project owns its root instructions and `package.json`. Init leaves them alone.
Install and update reconcile host blocks. The PM distils historical project intent
before retiring obsolete generated records; user-owned and unknown files stay.
`assets/workflow-contract.v1.json` is the contract.

- Reference docs: `docs/reference-configs/` is the canonical set.
  `package.json` lists the shipped subset. Run
  `bun scripts/sync-reference-configs.ts --check` after an edit.
- Install, update and package managers: [External tooling](external-tooling.md).
- Documentation profile: `minimal-agentic` by default. Required docs are
  `docs/spec.md` and the architecture entry. Create optional docs only
  with evidence or a user request; see [Document generation](document-generation.md).
- Capability context: the architecture model or the capability registry
  declares each capability. Validate with `rh arch validate` (under
  `archcontext`) or `rh run capability-resolver validate` (under
  `registry`).
- Evidence and retention: the PR and CI hold current proof.
  `rh retention` archives ignored local evidence after a window.
  `docs/researches/` and `tasks/lessons.md` are advisory memory.
- Hooks: [Hook operations](hook-operations.md). User-level rules:
  [Global working rules](global-working-rules.md) and [harness workflow](harness-workflow.md).
