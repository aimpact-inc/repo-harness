# The PM replaces the orchestrator

Any Claude, Codex, Pi or Antigravity session can be the PM of a project. The PM keeps the intent of the user and the work of the agents in agreement. It splits and refines the intent, dispatches workers, reads their feedback, accepts results and reports. RH gives the PM state, tools and facts. RH does not decide the next step and does not supervise the runtime of a worker.

This plan follows [bounded defenses](20261231-1130-bounded-defenses.prd.md) and owner decision [P35](https://github.com/aimpact-inc/repo-harness/issues/4636#issuecomment-8251994063). It contains no implementation.

## Problem

The facts below come from the code at `75f8de97e`. No live run was made.

| Fact | Effect |
| --- | --- |
| Two coordinators exist: the `orchestrator` seat in a terminal, and the PM chat in Desktop (#4716). | Each one has its own instructions, tools and view of the work. |
| The Desktop PM derives its open work from its own chat turns (`trackedIssues` in `src/core/operator/pm-dispatch.ts`). | It does not follow work that another session dispatched. A new PM cannot recover the list. |
| A new orchestrator assignment supersedes the `queued` mail of the old one. `acknowledged` mail stays with the old assignment (`registerAssignment` in `src/effects/board/mailbox-store.ts`). ADR-0008 decided this. | The next PM loses reports and questions that nobody handled. |
| The Desktop PM types into the worker terminal, and `work-watch` starts PM turns directly. | Two paths do not use the mailbox, so they have no receipt and no retry record. |
| Dispatch refuses with `no_route`, `tier_mixed`, `over_limit` and `parked`. The Desktop PM tools need a parent issue. | RH makes scheduling decisions that belong to the PM. |
| The attention engine can merge by itself while auto-pilot is on (`src/effects/board/attention-inbox/attention-engine.ts`). | A second actor moves the project. |

## What we take from Alma

| Alma | RH |
| --- | --- |
| Any conversation can lead. | Any harness session can take the PM role. |
| `attach` puts an existing conversation under a lead. | The PM can take over a worker that the user started. |
| When threads stop, the lead gets a report and wakes. | The watcher finds a change, and the mailbox wakes the PM. |
| A goal has acceptance criteria, tasks and dependencies. | Whiteboard, feature tree, issues and blocked-by links already hold these. Add no task store. |

Do not take the Alma hook that restricts the commands of a lead. RH removed the same kind of check in #4713. Do not take ranks or squads.

## Design

### Roles

- **PM** is a role, not an agent that RH ships. Each project has at most one current PM.
- **Worker** is a role. The harness of the worker owns its permissions, sandbox, sub-agents and method.
- **Review** is a task that the PM can dispatch. It is not a permanent seat.

### One source for each fact

| Question | Source | Writer |
| --- | --- | --- |
| Why, and in which direction? | Whiteboard | PM |
| What can the user do when it is done? | Feature tree scenarios | PM |
| What is the task, and what waits for it? | Issue and blocked-by links | PM |
| Who works on it? | Claim comment and live terminal | Dispatch tool and worker |
| What is the result? | Pull request and CI | Worker and GitHub |
| What needs attention now? | Mailbox | Watcher, worker and PM |

The mailbox tells the PM that something happened. It is not a second record of the state. After a wake, the PM reads the current state from its source. Chat history is never a source of project state.

When the user corrects the intent, the PM updates the whiteboard and the affected scenarios, updates the issues, and sends mail to the workers on those issues. Then it tells the user who acknowledged the change and who did not.

### One PM, two entrances

- When a PM is current, the Desktop chat talks to that PM.
- When no PM is current, the Desktop chat can start one.
- A change of PM is an explicit takeover. Opening a page or a terminal never replaces the current PM.
- On takeover, mail that is `queued` or `acknowledged` but not `processed` moves to the new PM. It keeps its message ID, sender and receipt history. The old session can no longer read or send as the PM.
- This handover applies to the PM role only. A new dispatch of a worker still supersedes the mail of the old worker.

### Mailbox: one delivery path

Keep message IDs, ACK, `processed`, native wake, retry and delivery failure records.

- The attention watcher is the only observer. It absorbs the rules of `work-watch`, sends mail and performs no project action.
- PM instructions go to workers as mail. An ACK proves receipt. A separate GitHub comment for receipt is not necessary.
- Task changes stay on the issue, because GitHub is the durable record.
- A PM in Desktop has no terminal, so it needs one new wake route: mail starts a turn of its session.

### Tools

These are capabilities. Use the existing commands and code paths, and do not add a second dispatcher.

| Capability | Result |
| --- | --- |
| `status` | Goal, open work, holder, worker state, questions, pull requests, CI, unhandled mail, available harnesses and quota |
| `plan` | Change the whiteboard, feature tree, issues and dependencies |
| `dispatch` | Start a named harness and model on an issue or pull request, with a brief |
| `attach` | Record an existing session as the worker of an issue |
| `read` | Recent output of a worker |
| `send` | Mail a correction or an answer to a worker |
| `stop` | Stop one named worker |
| `merge` | Merge a named head and report the real result |

**Dispatch.** Every dispatch belongs to an issue or a pull request. If none exists, the tool creates an issue from the brief. A task that exists only in a chat is lost on takeover. Parent, `route`, `tier` and bundle become optional. Route lists, concurrency limits, quota, write overlap and recent launch failures are facts and suggestions.

**Refusals.** A tool refuses only when the action cannot work or has the wrong target: the issue is closed, another live worker holds the claim, the harness does not start, or the head changed. I1 and I2 continue to apply to what RH itself reads, writes and deletes.

### Acceptance, review and merge

CI shows that the defined checks pass. It does not show that the user got the requested result. Before a merge, the PM checks:

1. Each scenario or completion condition has evidence.
2. The diff stays in scope, and no test was removed or weakened without a reason.
3. `Required / CI` passed on the current head.

The PM records the basis for acceptance on the pull request in one line. It dispatches an independent review when it is not sure. Usual reasons are credentials, deletion, data migration, complex concurrency, an effect that is hard to bound, a report that does not match the result, or a request from the user. This list is advice for the PM, not a classifier in RH.

The merge tool checks the target, the exact head, `Required / CI`, the GitHub merge conditions and an explicit stop or no-merge instruction. It shows facts such as "no independent review" and does not refuse because of them.

This changes the current contract. Owner decision M9 on the [whiteboard](https://github.com/aimpact-inc/repo-harness/issues/4636) lets risk set the number of independent reviews. The root rules, `acceptor.md`, `agentic-development-flow.md` and `rh board merge` enforce it. The feature tree already accepts the PM as the party that did not write the code. **The owner must approve this change before step 4.** The cost is that a high-risk change can merge after only the PM read it.

Production deployments, npm releases, credentials and deletions that git cannot restore stay with the owner.

## Order

Each step is one or more separate pull requests. A step starts after the previous step meets its condition.

| Step | Change | Done when |
| --- | --- | --- |
| 1. Takeover | Hand unhandled mail to the next PM and amend ADR-0008. Derive open work from issues, claims, terminals and pull requests. Remove `trackedIssues`. | A Claude PM dispatches a worker and ends. A Pi session takes over. It names the open work, the worker, and the unhandled mail, without the old chat. |
| 2. One PM | Give both entrances one set of PM instructions, one state and one mailbox address. Move `work-watch` into the watcher. Send PM instructions as mail. | Desktop and terminal show the same work and mail. Opening one does not replace the PM of the other. |
| 3. Dispatch | Make parent, `route` and `tier` optional. Create the issue from the brief. Add `read` and `attach`. | One sentence from the user starts a worker with a visible issue. The PM takes over a session that the user started. |
| 4. Judgment | Change the merge and review contract. Stop automatic merges by the attention engine, and let auto-pilot only wake the PM. Remove cosign from the PM flow. Remove input confirmation and automatic restart together. | The PM accepts and merges a real pull request. No background process merges. |
| 5. Rename | Replace `orchestrator` with `pm` in code, seats, mailbox, skills and documents. Remove `OrchestratorCard` and unused coordination rules. | No live contract uses the old role name. |

Notes:

- **Step 4:** Input confirmation protects owner input from an automatic restart. If only the confirmation goes, a restart can lose what the user typed.
- **Step 5:** The project stage is `seed`, so replace the name directly and add no migration code or alias. The pull request gives the manual recovery step for local seat settings and the mailbox. Finish or read open mail before the update.
- **Open pull requests:** #4718, #4724 and #4725 change the same launch and hook code. Finish them before step 3.

## Final acceptance

Run this once with real harnesses after step 4:

> The user gives the PM a request in Desktop. The PM updates the whiteboard and the feature tree, and dispatches one task to Claude and one to Codex. The user corrects the request, and the PM tells the affected workers. The PM session closes, and a Pi session takes over. Without a new explanation from the user, Pi knows the goal, the change, who works, who has not acknowledged, and which pull request can merge. It continues until delivery.

## Verification and recovery

- For each pull request, extend the existing boundary tests of the mailbox, dispatch, PM chat and merge. Run the affected tests, `bun run check:type`, `bun run check:state-boundaries` and `bun run check:cli-manifest`.
- Steps 1 to 4 each need one live run. Tests with simulated terminals do not prove a wake or a takeover. Name each harness that was not tested.
- Main risks: mail that is delivered twice or lost at takeover, two sessions that both act as PM, and a wake that Desktop misses. Test takeover while mail is `queued`, `acknowledged` and in flight.
- Revert the squash commit of a step to restore the earlier behavior. A revert does not restore mail that a step already moved, or a merge that the PM already made.

## Not in this plan

- A new task database, agent runtime, sandbox, command filter or review scheduler.
- More harnesses than Claude, Codex, Pi and Antigravity, or workers on other computers.
