# Harness Overview

The harness adds a workflow contract around an existing repository. Three
layers hold every workflow fact, and each fact has one source. The user-level
[harness workflow](harness-workflow.md) applies when the repository has
`.ai/harness/policy.json`. The repository's own instructions take precedence.

| Layer | Question | Source |
| --- | --- | --- |
| Flow | Who acts, when, and in what order | `repo-harness-issue-flow` skill |
| Roles | Which seat runs which model, and which sub-agents it may call | The `seats` section of `~/.repo-harness/config.json`; sub-agent roles in `agents/fleet/` |
| Tools | How an action runs | Herdr, the review and publication commands, `contract-worktree` |

## Flow

For a configured logical PM Bot, the PM is a stable project identity with fresh turns under the Supervisor. The same project source cycle returns verified note and work facts, including canonical checks and review results from earlier typed PM dispatches even when a Worker process is not observable. A source observation is not proof of process reclamation. The existing seat descriptions below apply to unconfigured legacy coordination; workers still own their individual work.

The GitHub issue and PR hold the task state. The issue holds the scope,
dependencies, boundaries and acceptance. The PR holds the change, checks,
risk and rollback. No plan, sprint, contract, review or notes file holds
task state.

- An orchestrator splits the goal into issues, dispatches work and
  integrates the results.
- A worker claims one issue and delivers one PR.
- An acceptor takes one review in one round of the PR.
- An integrator merges. Only `rh publication merge` runs this
  step.

The `repo-harness-issue-flow` skill owns the lifecycle, the seats, the
comment board and the templates. Read `SKILL.md` and its `references/`
files; this page does not repeat them.

Durable product intent lives in `docs/spec.md`. A PRD (`docs/prds/*.prd.md`) and
its parent issue hold the intent of one batch. The optional
[whiteboard](whiteboard.md) shows the current direction, assumptions and open
choices. The optional [feature tree](feature-tree.md), `docs/feature-tree.yaml`,
shows what the product does for its users. Durable architecture lives in the canonical ArchContext model and ADRs; `docs/architecture/archimap.html` is a human-facing projection and may be stale.
A repeated mistake lives in `tasks/lessons.md`.

An ordinary task records goal, scope, changes, verification, risk and
rollback in the PR description. A one-time decision goes in the issue.

## Roles

A seat is a process: the orchestrator, a worker or a review seat. A
sub-agent is an `agents/fleet/` role that runs inside a seat process. A
claim role (coordinator, writer, head owner, integrator, acceptor) is the
role that a GitHub claim gives on one issue or PR. The model choice is
advice, not a gate. Any host can fill a seat.

| Role | Suggested fit | Writes |
| --- | --- | --- |
| Orchestrator | Long-lived top-level session, strong reasoning model | Issues, comments and dispatch; no product code |
| Worker | Capable coding model | One issue's branch and PR |
| Acceptor | Fresh context, read-only. Use the issue-flow review rule below. | Review threads and the acceptance record |
| Gap reviewer | Different family from the orchestrator (optional, large batches) | Comments on drafts; no scope decision |

`rh seats argv <seat>` prints the launch argv of the
orchestrator, worker and review seats. `agents/fleet/` holds the sub-agent
roles that a seat may call; the installer projects each role to Claude and
Codex. For legacy issue-flow, [Review by risk](agentic-development-flow.md#review-by-risk)
and the acceptor SOP (§1 and §2.2) select the Low skip, one cross-family
review or two parallel reviews. High alone does not require two reviews.
Each review records `model_relation` in its receipt. A configured PM chooses review by evidence and risk for its exact verified continuation; the native publication verdict, holds and outstanding findings still decide.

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
  for a receipt written outside the seat flow. The native merge executor checks actual review threads and review-bot evidence; do not infer eligibility from account type.
- Merge: `rh publication merge` runs only when
  `publication.acceptance_merge` is not `off` on the PR base. Otherwise the
  owner merges.
- CI: run typecheck and the affected tests on the PR head. Run the full
  suite daily and before a release. A pending main-push run does not block
  the next merge.
- Architecture: read the relevant canonical model nodes and ADRs. Use the generated archimap as a human-facing view, not authority. Dispatch model and projection changes only for established work.

## Boundaries

- Main merge requires current-task authorization, passing checks on the
  exact head, real native review and hold requirements, and a current base.
- Delete automatically only merged, clean, unowned worktrees and branches.
  Ask the user for every other deletion.
- Credentials, tokens and secrets (I1) need user approval of the exact change.
- Release and production effects need user approval of the exact artifact
  and operation.

## Adoption and configuration

`rh init` writes `.ai/harness/policy.json` and the `.gitignore` block. A registry
repository also gets `.ai/context/capabilities.json`. The policy file opts the repository in.
The project owns its root instructions and `package.json`. Init leaves them alone.
After `rh update` installs both host blocks, `rh upgrade --apply` can remove
released root rules when Git HEAD and the index hold the same file bytes.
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
