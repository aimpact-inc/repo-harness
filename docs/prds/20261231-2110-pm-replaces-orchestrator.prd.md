# The PM replaces the orchestrator

Each project has one persistent, configured PM Bot. Claude, Codex, Pi and Antigravity are execution harnesses for its conversation turns; a session is an execution instance, not the identity or the state of the PM. The PM keeps the intent of the user and the work of the agents in agreement. It splits and refines the intent, dispatches workers, reads their feedback, accepts results and reports. RH gives the PM state, tools and facts. RH does not decide the next step and does not supervise the runtime of a worker.

This plan records the owner's clarification of 2026-12-31: configure the PM once per project and compose the context for each conversation. It follows [bounded defenses](20261231-1130-bounded-defenses.prd.md) and owner decision [P35](https://github.com/aimpact-inc/repo-harness/issues/4636#issuecomment-8251994063). It contains no implementation.

## Problem

The facts below come from the code at `75f8de97e`. No live run was made.

| Fact | Effect |
| --- | --- |
| Two coordinators exist: the `orchestrator` seat in a terminal, and the PM chat in Desktop (#4716). | Each one has its own instructions, tools and view of the work. |
| The Desktop PM derives its open work from its own chat turns (`trackedIssues` in `src/core/operator/pm-dispatch.ts`). | It does not follow work that another conversation dispatched. A new turn of the same PM Bot cannot recover the list from project facts alone. |
| A new orchestrator assignment supersedes the `queued` mail of the old one. `acknowledged` mail stays with the old assignment (`registerAssignment` in `src/effects/board/mailbox-store.ts`). ADR-0008 decided this. | A later conversation of the PM Bot loses reports and questions that nobody handled if the recipient is tied to the old execution instance. |
| The Desktop PM types into the worker terminal, and `work-watch` starts PM turns directly. | Two paths do not use the mailbox, so they have no receipt and no retry record. |
| Dispatch refuses with `no_route`, `tier_mixed`, `over_limit` and `parked`. The Desktop PM tools need a parent issue. | RH makes scheduling decisions that belong to the PM. |
| The attention engine can merge by itself while auto-pilot is on (`src/effects/board/attention-inbox/attention-engine.ts`). | A second actor moves the project. |

## What we take from Alma

| Alma | RH |
| --- | --- |
| A lead can coordinate conversations. | A project owns a stable PM Bot; a configured harness executes its turns. |
| `attach` puts an existing conversation under a lead. | The PM can take over a worker that the user started. |
| When threads stop, the lead gets a report and wakes. | The watcher finds a change, and the mailbox wakes the PM. |
| A goal has acceptance criteria, tasks and dependencies. | Whiteboard, feature tree, issues and blocked-by links already hold these. Add no task store. |

Do not take the Alma hook that restricts the commands of a lead. RH removed the same kind of check in #4713. Do not take ranks or squads.

## Design

### Roles

- **PM Bot** is the persistent coordination identity configured for a project. The identity and configuration do not depend on a harness session, a conversation, or which entrance the user opens. The Bot may be idle without a running model. The existing owner-authorized configuration determines its harness and model; opening a page or a terminal does not change them.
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
| Which correction has each worker received? | The issue's recorded change reference and the corresponding per-recipient mailbox message and receipt | PM and worker |

The mailbox tells the PM Bot that something happened. It is not a second record of the state. After a wake, the PM reads the current state from its source. Chat history is never a source of project state.

### Compose context for every conversation

Each turn receives context composed from the configured PM Bot's instructions, the user's current request, the relevant whiteboard decisions and feature scenarios, current issues, claims, observed workers, pull requests and CI, and unhandled mail and correction acknowledgements. Read the current facts at the start of the turn. Include only what is relevant; retain source references and distinguish unavailable or partial data from a confirmed empty result. Prior conversation content may help explain the requested conversation, but it cannot establish the current work or prove that a worker acknowledged a change. Reuse the source readers. Do not add a second task database or make one long-lived session a requirement.

The stable project identity and durable configuration survive closing the conversation, ending a process and a later configured harness change. A new conversation recovers open work and pending acknowledgements without the user's repeating the project history. If a source is unavailable, the PM says what it cannot confirm.

When the user corrects the intent, the PM updates the whiteboard and the affected scenarios, updates the issues, and sends mail to the workers on those issues. Then it tells the user who acknowledged the change and who did not. Each correction must name its durable issue change reference and the intended worker recipient; correlate this with the existing message ID and receipt. An ACK for an earlier correction does not confirm a later correction. Do not infer an ACK from a reply in the PM's conversation.

### One persistent PM Bot, two entrances

- Desktop and terminal are two entrances to the same configured project PM Bot. They read the same project facts and submit requests to that Bot; they do not register separate PMs.
- The Bot can start another conversation when idle, retaining its identity. A new execution instance is not a takeover of the project. When two entrances submit work, preserve the order of accepted requests and coordinate them through the existing execution lifecycle so that there are not two competing PM writers.
- Changing the configured PM Bot or harness is an explicit authorized configuration action. Opening a page or terminal never changes the configuration or grants another session the PM's authority.
- PM mail belongs to the stable project PM identity, not a replaceable execution instance. If a conversation ends and another starts, mail that is `queued` or `acknowledged` but not `processed` remains outstanding, with its original message ID, sender and receipt history. An ACK proves receipt, not completion. A `processed` receipt remains final. An interrupted or unknown external action is not automatically repeated; reconcile the authoritative facts or surface uncertainty before acting.
- Keep the existing identity and authorization checks. A replaced or ended execution instance cannot act as the PM. This continuity applies to the PM identity only; a new worker dispatch still follows the existing worker redispatch rule. Amend ADR-0008 when the implementation changes this recipient lifecycle.

### Mailbox: one delivery path

Keep message IDs, ACK, `processed`, native wake, retry and delivery failure records.

- The attention watcher is the only observer. It absorbs the rules of `work-watch`, sends mail and performs no project action.
- PM instructions go to workers as mail. An ACK proves receipt. A separate GitHub comment for receipt is not necessary.
- Task changes stay on the issue, because GitHub is the durable record.
- The watcher reports events to the configured PM Bot's inbox. When an authorized turn is started, it composes the context again. Desktop and terminal do not need separate delivery paths, and an unavailable runtime does not silently discard mail.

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

**Dispatch.** Every dispatch belongs to an issue or a pull request. If none exists, the tool creates an issue from the brief. A task that exists only in a chat is lost when the conversation ends. Parent, `route`, `tier` and bundle become optional. Route lists, concurrency limits, quota, write overlap and recent launch failures are facts and suggestions.

**Refusals.** A tool reports invalid targets and infeasible actions: the issue is closed, another live worker holds the claim, the harness does not start, or the head changed. This design change does not authorize removing existing permission, safety or approval checks. I1 and I2 continue to apply to what RH itself reads, writes and deletes.

### Acceptance, review and merge

CI shows that the defined checks pass. It does not show that the user got the requested result. Before a merge, the PM checks:

1. Each scenario or completion condition has evidence.
2. The diff stays in scope, and no test was removed or weakened without a reason.
3. `Required / CI` passed on the current head.

The PM records the basis for acceptance on the pull request. The existing risk-based independent review and merge contract remains in force. Owner decision M9 on the [whiteboard](https://github.com/aimpact-inc/repo-harness/issues/4636), the root rules, `acceptor.md`, `agentic-development-flow.md` and `rh board merge` define the independent review requirement. The PM can additionally ask for review when the evidence is unclear.

The proposal to make independent review optional for Medium and High changes is **not approved**. Its cost is that high-risk changes could merge after only the PM has read them. Keep the exact-head, Required / CI, GitHub merge conditions, explicit no-merge instructions and all current review and authorization gates. Step 4 needs a separate owner decision before changing the contract.

Production deployments, npm releases, credentials and deletions that git cannot restore stay with the owner.

## Order

Each step is one or more separate pull requests. A step starts after the previous step meets its condition.

| Step | Change | Done when |
| --- | --- | --- |
| 1. Persistent PM and context recovery | Bind a project to one configured PM Bot. Compose context from issues, claims, terminals, pull requests, project direction, pending correction acknowledgements and mail. Recover outstanding mail across conversations and amend ADR-0008. Remove `trackedIssues` and chat-derived project-state decisions. | The configured Bot ends one conversation, then starts another with no old chat. It names the open work, the worker, outstanding messages and pending acknowledgements. A different authorized harness can run a turn of the same Bot without losing or duplicating work. |
| 2. One PM Bot | Give both entrances one Bot configuration, context composition, project state and mailbox address. Move `work-watch` into the watcher. Send PM instructions as mail. | Desktop and terminal show the same work and mail. Opening either does not start an independent PM or overwrite the Bot configuration. |
| 3. Dispatch | Make parent, `route` and `tier` optional. Create the issue from the brief. Add `read` and `attach`. | One sentence from the user starts a worker with a visible issue. The PM takes over a session that the user started. |
| 4. Judgment | Move project-action judgment out of the observer. Preserve the current approval and independent-review contract unless the owner separately approves a change. Keep input confirmation and restart safeguards intact until a safe replacement is agreed and verified. | The PM accepts a real pull request with the required evidence, reviews and checks. No background observer merges independently. |
| 5. Rename | Replace `orchestrator` with `pm` in code, seats, mailbox, skills and documents. Remove `OrchestratorCard` and unused coordination rules. | No live contract uses the old role name. |

Notes:

- **Step 4:** Input confirmation protects owner input from an automatic restart. Preserve the input and existing confirmation/review safeguards, and do not change them without a separate owner decision and verified replacement.
- **Step 5:** The project stage is `seed`, so replace the name directly and add no migration code or alias. The pull request gives the manual recovery step for local seat settings and the mailbox. Preserve the configured project Bot and its durable inbox. Document and review manual recovery for local settings and the inbox before the update; do not discard unprocessed mail.
- **Open pull requests:** #4718, #4724 and #4725 change the same launch and hook code. Finish them before step 3.

## Final acceptance

Run this once with real harnesses after step 4:

> The user gives the configured project PM Bot a request in Desktop. The PM updates the whiteboard and feature tree and dispatches one task to Claude and one to Codex. The user corrects the request, and the PM tells the affected workers. The conversation ends. The user opens another conversation from Desktop or terminal; an authorized Pi execution composes the context of the same PM Bot, without the prior chat as project-state authority. It knows the goal, the change, who works, who has not acknowledged, and which pull request can merge under the current review and CI contract. It continues until delivery, without duplicating work or losing mail.

## Verification and recovery

- For each pull request, extend the existing boundary tests of the mailbox, dispatch, PM chat and merge. Run the affected tests, `bun run check:type`, `bun run check:state-boundaries` and `bun run check:cli-manifest`.
- Each step first needs deterministic integration fixtures. Real harness acceptance remains a separate gate before declaring the step fully accepted. Run it only in an explicitly approved environment with available capacity; do not require a paid model or a Codex Cloud run merely to test the state and conversation contracts. Tests with simulated terminals do not prove a real harness turn or a wake. Name each harness that was not tested.
- Main risks: losing or duplicating mail between conversations, two execution instances acting for the same Bot, and a missed notification. Test queued, acknowledged, processed and interrupted/outcome-unknown messages, later conversation without old chat, partial source reads, two successive corrections with an old ACK, explicit harness change and concurrent entrances. Assert no duplicate external action or false completion and that worker redispatch still follows its existing rule.
- Revert the squash commit of a step to restore the earlier behavior. A revert does not restore mail already changed or a merge already made; retain the durable receipts and document recovery.

## Not in this plan

- A new task database, agent runtime, sandbox, command filter or review scheduler.
- More harnesses than Claude, Codex, Pi and Antigravity, or workers on other computers.
