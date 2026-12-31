# The PM replaces the orchestrator

Each project has one persistent, configured PM Bot. The configured eligible harness runs its conversation turns; Claude, Codex, Pi and Antigravity form the initial acceptance matrix; a session is an execution instance, not the identity or the state of the PM. The PM keeps the intent of the user and the work of the agents in agreement. It splits and refines the intent, dispatches workers, reads their feedback, accepts results and reports. RH gives the PM state, tools and facts. RH does not decide the next step and does not supervise the runtime of a worker.

This plan records the owner's clarification of 2026-12-31: configure the PM once per project and compose the context for each conversation. It follows [bounded defenses](20261231-1130-bounded-defenses.prd.md) and owner decision [P35](https://github.com/aimpact-inc/repo-harness/issues/4636#issuecomment-8251994063). It contains no implementation.

## Problem

RH has evolved from a local development harness into a developer workstation that saves the owner's attention. Its job is to maintain project continuity and coordinate authorized work, not to become another model runtime or duplicate the permission system of each native Brain.

### Product outcomes

- Make the best productive use of the owner's existing machines, subscriptions and compute across concurrent projects, within the authorized resource and reserve policy. Reuse one shared resource observation and allocation scope for each real machine, account or allowance pool; do not allocate the same capacity independently to each project. Each project PM interprets these observations against its own project intent and constraints. The shared resource layer supplies facts and applies the owner's resource policy; it does not become a global project manager or determine project priorities.
- Give the owner a precise, current and distilled view of material changes, results, risks, resource constraints and decisions, with source evidence. When a decision is needed, present a constructive recommendation, viable alternatives and their tradeoffs, including relevant capacity and delivery implications. Refresh through events and reconcile with authoritative observations; mark stale, partial or unavailable readings as such rather than inventing status or free capacity. Routine progress should not interrupt the owner.
- Measure success by useful accepted outcomes and the owner's decision quality and attention saved, not by model turns, agent count or busy time. Observe productive resource utilization and contention, quota use against its actual shared scope, time from material event to accurate evidence-backed status, time to an owner decision, avoidable clarification/approval interruptions, and completion against accepted scenarios. Establish measured baselines before setting targets; a high utilization figure alone is not a reason to start unnecessary work.

The facts below come from the code at `75f8de97e`. No live run was made.

| Fact | Effect |
| --- | --- |
| Two coordinators exist: the `orchestrator` seat in a terminal, and the PM chat in Desktop (#4716). | Each one has its own instructions, tools and view of the work. |
| The Desktop PM derives its open work from its own chat turns (`trackedIssues` in `src/core/operator/pm-dispatch.ts`). | It does not follow work that another conversation dispatched. A new turn of the same PM Bot cannot recover the list from project facts alone. |
| A new orchestrator assignment supersedes the `queued` mail of the old one. `acknowledged` mail stays with the old assignment (`registerAssignment` in `src/effects/board/mailbox-store.ts`). ADR-0008 decided this. | A later conversation of the PM Bot loses reports and questions that nobody handled if the recipient is tied to the old execution instance. |
| The Desktop PM types into the worker terminal, and `work-watch` starts PM turns directly. | Two paths do not use the mailbox, so they have no receipt and no retry record. |
| Dispatch refuses with `no_route`, `tier_mixed`, `over_limit` and `parked`. The Desktop PM tools need a parent issue. | RH makes scheduling decisions that belong to the PM. |
| The attention engine can merge by itself while auto-pilot is on (`src/effects/board/attention-inbox/attention-engine.ts`). | A second actor moves the project. |
| The Desktop PM opens only a Claude session that has no built-in tools (`pmChatClaudeLaunchArgs` in `src/core/operator/pm-chat.ts`). Its harness and model are not a project setting. | No other harness can run the PM, and all projects get the same setup. |
| The PM runs in the operator process that Desktop starts and stops. | When Desktop closes, the PM stops. |
| The Desktop PM refuses a message while a turn runs (`turn_active`). After its process ends, an open turn becomes `failed`. | The user must send the message again, and nobody continues the interrupted work. |

## What we take from Alma

| Alma | RH |
| --- | --- |
| A lead can coordinate conversations. | A project owns a stable PM Bot; a configured harness executes its turns. |
| A bot has its own profile and model, and gets the goal and the new messages in each turn. | The project configures the PM Bot, and each turn gets composed context. |
| One layer drives all agent CLIs. A lost session starts again with the bounded history. | Each harness gets the same context and tools. A native session is never needed. |
| `attach` puts an existing conversation under a lead. | The PM can take over a worker that the user started. |
| When threads stop, the lead gets a report and wakes. | The watcher finds a change, and the mailbox wakes the PM. |
| A goal has acceptance criteria, tasks and dependencies. | Whiteboard, feature tree, issues and blocked-by links already hold these. Add no task store. |

Do not take the Alma hook that restricts the commands of a lead. RH removed the same kind of check in #4713. Do not take ranks or squads.

## What we take from Mingle

Source: [Mingle at `8760f444d69c`](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/docs/spec.md#12-一等对象是-agent不是会话). This is a source-level comparison, not a test of Mingle or its harnesses.

| Mingle reference | RH adaptation |
| --- | --- |
| A named Agent stays the same across entrances and replacement sessions ([spec](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/docs/spec.md#41-一个-agent一个长期会话), [runtime](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/core/runtime.ts#L279-L350)). | The configured project PM Bot is the identity; ignore late events from retired execution instances and recover from project facts plus outstanding operational records. |
| An explicit inbound transition table rejects late or repeated events from the wrong prior state ([inbound](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/core/inbound.ts#L69-L98)). | Reuse RH's mailbox and input lifecycle; separate receipt, delivery, processing and unknown external effects. Reconcile an interrupted effect before retrying; never replay a completed or unknown external action just because a session ended. |
| A fresh-session briefing and an idle memory tidy pass keep old chat out of new context ([cold](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/core/cold.ts#L187-L239), [home](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/core/home.ts#L86-L131)). | Compose the authoritative briefing every turn, distill into whiteboard, feature tree, architecture model and ADR, and retire settled transitional records under RH's policy. Do not introduce a parallel MEMORY.md or task archive. |
| A uniform harness contract reports delivery outcomes, runtime capability and allowance windows rather than assuming success ([harness](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/harness/harness.ts#L57-L89), [delivery](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/harness/harness.ts#L161-L184), [allowance](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/harness/harness.ts#L211-L247)). | Reuse RH's existing harness and capability readers; distinguish an unavailable pre-submission candidate, a definitive refusal and an unknown outcome. A known shared account allowance is not a separate budget per Bot or seat. Only group resource observations when the current authoritative runtime identifies the same allowance scope; a late report from a retired execution must not clear newer facts. Preserve weekly/monthly windows and unknown data. |
| Isolated one-turn checks avoid filling the main conversation ([rounds](https://github.com/earayu/Mingle/blob/8760f444d69cb46e06ebf7ee677e26c4ef3c42c9/src/core/rounds.ts#L6-L16)). | Reuse the existing deterministic watcher; only actionable changes wake the PM through its mailbox. Do not start an additional concurrent PM writer or invent a second scheduling/task layer. |

Do not adopt Mingle's default long-lived conversation, shared memory across all chats, automatic message replay after an interrupted turn, account heuristics, or dependency on the desktop daemon lifecycle. RH isolates projects, queues while busy, requires reconciliation, and runs the configured Bot in the existing local Supervisor independently of the Desktop window. RH adopts OAR as the PM harness execution layer by the owner's decision of 2026-12-31. The user's own Pi installation is an initial adapter choice in #4733, subject to the same contract and acceptance evidence. Mingle's README reports end-to-end core coverage for Claude Code, Codex, OpenCode and Kimi Code; it is not evidence that the four RH harnesses can call RH's PM tools. Keep the approved five-step order and all existing approval and review gates.

## Design

### Roles

- **PM Bot** is the persistent coordination identity and long-term maintainer configured for a project. The identity and configuration do not depend on a harness session, a conversation, or which entrance the user opens. The Bot may be idle without a running model. The existing owner-authorized configuration determines its harness and model; opening a page or a terminal does not change them.
- **Brain (大脑)** is the product term for the Bot's replaceable execution configuration: harness and model, with the selected settings and eligible configured alternatives. Discover all OAR-provided harnesses as candidate Brains; do not maintain a four-harness whitelist. Eligibility to start is a separate capability, allowance and authorization determination. Switching the Brain never changes the project PM identity, knowledge, task or mail lifecycle. Do not build a second store or expose native sessions as Brain identities.
- **Worker** is a role. The harness of the worker owns its permissions, sandbox, sub-agents and method.
- **Review** is a task that the PM can dispatch. It is not a permanent seat.

### Long-term stewardship and direct refactoring

The PM owns the continuing health of its project, not just the next dispatch. When a simpler structure or removal of duplicate mechanisms provides demonstrable long-term benefits, the PM should choose the most efficient end-to-end implementation, including decisive refactoring rather than accumulating patches around the old design. Prefer reducing code, duplicate state and maintenance burden over preserving legacy internal contracts. In the project's current seed stage, replace obsolete paths directly; do not add backward-compatibility adapters, aliases, permanent dual paths or migration programs just to preserve obsolete internal implementation. Update the callers, tests, feature scenarios, architecture model and ADRs that constitute the new contract; remove the retired path in the same coherent change.

A refactor proposal must identify the long-term gain, the actual affected boundary, the obsolete mechanism to remove and the acceptance evidence. Do not refactor for a numerical deletion target or a hypothetical benefit. Preserve authoritative project decisions, accepted deliverables, unresolved inputs/mail and work, and existing approval and review responsibilities. A breaking implementation change is not authorization to destroy user data or deployed work, or bypass a security/permission boundary. State the manual recovery or rollback implications in the pull request.

### One source for each fact

| Question | Source | Writer |
| --- | --- | --- |
| Why, and in which direction? | Whiteboard | PM |
| What can the user do when it is done? | Feature tree scenarios | PM |
| What is the task, and what waits for it? | Issue and blocked-by links | PM |
| Who works on it? | Claim comment and live terminal | Dispatch tool and worker |
| Where may the change belong, and what decisions constrain it? | Declared architecture model/tree and applicable ADRs; the existing architecture projection is a view | The project model and recorded decisions |
| Which execution choices can take this work? | Harness/model capability and quota reports, including weekly and monthly windows where reported, reset dates and the configured budget policies | Runtime observers and project configuration |
| What is the result? | Pull request and CI | Worker and GitHub |
| What needs attention now? | Mailbox | Watcher, worker and PM |
| What is the project doing, and what waits for the owner? | BBS / existing board projections backed by issues, claims, terminals, PRs, CI and questions | Observer; PM reads these facts |
| Which correction has each worker received? | The issue's recorded change reference and the corresponding per-recipient mailbox message and receipt | PM and worker |

The mailbox tells the PM Bot that something happened. It is not a second record of the state. After a wake, the PM reads the current state from its source. Chat history is never a source of project state.

### First-class, second-class and temporary state

Classify information by its role, authority and lifetime, not by whether it happens to be written to disk. First-class project knowledge survives individual tasks and conversations. Second-class records include both lifecycle-scoped operational facts (authoritative while unresolved) and rebuildable views; do not confuse the two. A temporary execution instance or file must never be the last copy of accepted project work.

| Class | Objects | Rule |
| --- | --- | --- |
| **First-class: project intent and identity** | Project registration and configured PM Bot (identity, instructions, default/eligible harness and model choices), whiteboard decisions, feature tree scenarios, declared architecture model/tree and ADRs | Persist explicitly; these state what the project is, why it exists and what is accepted. Change the owning source, not a copy. |
| **Second-class: lifecycle-scoped work and delivery** | GitHub issues, dependencies and scope changes, worker claims/assignments, PR head/CI and working acceptance evidence, accepted user inputs, mailbox messages and receipt/processing history | Authoritative for in-flight work, durable across restarts, but transitional rather than permanent project knowledge. Preserve request, message and issue-change correlation and unknown outcomes until reconciled. When settled, distill lasting outcomes into the owning first-class project records and retire eligible operational copies and receipt history. A worker's native session is not its task identity. |
| **First-class: resource policy and external facts** | Owner's model/harness configuration and capability declarations, allocated budget/reserve policy, the reporting provider's actual allowance and reset information | Treat the configured policy and the provider as their respective authorities. Missing information is unknown. Do not invent allowance, change policy or treat fallback as a way around a limit. |
| **Second-class: observations and derived views** | BBS, Board/Home, live seat/process observations, capability/weekly/monthly quota readbacks and their caches, architecture document/archimap projections and derived indexes, summaries | Include source, time and completeness; rebuild from the authoritative records or refresh from the reporting runtime. A stale view cannot close a task, prove a receipt, authorize a merge or establish quota. |
| **Second-class: conversation history** | Raw user-visible turns, replies and conversational summaries | Keep as short-term working memory, normally for 90 days. Extract lasting decisions and work facts into their owning first-class records before expiry; raw conversation and summaries are neither canonical project state nor a permanent archive. A new turn does not require a previous conversation. |
| **Temporary: execution** | Native harness sessions and child processes; composed context/prompt for one turn, in-memory cache, transient streams, explicit disposable test/work files and intermediate build outputs | A process or temporary file can be recreated or retired after its durable evidence is recorded. Never use this class to discard a user's uncommitted work, a lasting artifact, or pending mail. The current input/handoff records remain protected until their durable replacement is proven. |

The PM maintains first-class project knowledge and reads and updates the authoritative lifecycle-scoped work records through the existing sources. The Supervisor and observers maintain the read models and execution lifecycle. The Bot consumes second-class facts with their evidence and uses temporary context to run one turn, not as a new source of truth. Closing Desktop or losing a native session must not change any first-class identity or decision, or any unresolved input, task or receipt; rebuilding a view must not create new work. A generated architecture view never replaces the declared architecture model or accepted ADR. BBS is never a second mailbox.

### Extract project knowledge; retire completed operational records

The PM distills useful information as part of its normal work, not only when retention expires. Record decisions, goals and changes of direction on the whiteboard; durable user-visible behavior and acceptance scenarios in the feature tree; architecture decisions in the architecture model or ADR; active work, dependencies and working acceptance evidence on the relevant issues and pull requests. When work is accepted, record the lasting outcome and sufficient acceptance evidence in the feature scenario, and capture any changed product or architecture decision in the whiteboard, architecture model or ADR. Update the existing record rather than saving another chat summary. A durable record must stand on its own, with enough decision rationale and evidence to remain intelligible after its raw conversation is gone.

Keep raw conversation and its derived summaries for a rolling 90-day window by default. After that, eligible completed turns may be pruned together with their conversational caches and indexes. Do not turn transcripts into a parallel long-term memory store. Accepted inputs that are still outstanding, unresolved approvals or questions, unprocessed mail, unresolved effects and evidence required for open work are not eligible for pruning simply because of age. Preserve their minimal durable request, disposition, receipt and evidence independently of conversational history. Once resolved and recorded at the correct source, the duplicate conversation payload may expire. If durable extraction or verification fails, defer pruning the affected material rather than silently lose the user's intent. Project isolation and existing authorization, deletion and retention obligations continue to apply.

Mail and tasks are transitional workflow records, not a permanent project knowledge archive. Once the task is accepted or otherwise explicitly resolved, dependencies and unknown effects are settled, and lasting decisions and acceptance evidence are distilled, processed mail, settled receipt history, local task/claim projections and other eligible operational copies may be retired under the existing retention rules. Unhandled messages, active tasks, blocked dependencies, unresolved corrections or disputed outcomes remain authoritative until resolved regardless of age. Never create a permanent local archive of every task or message. GitHub issue/PR history remains at its existing source; this plan does not authorize deleting external records, changing Git history, removing required audit evidence, or discarding user work. 

Verify retention with clock-controlled fixtures before enabling cleanup: an old completed and distilled turn, processed message and settled task copy can disappear, while equally old unresolved requests, unhandled messages and open work survive. After pruning, reconstruct the PM from the enduring project knowledge and remaining live operational records: the project decisions, feature acceptance, active work and outstanding receipts are unchanged. Do not delete existing historical data merely by merging this PRD.

### Compose context for every conversation

Each turn receives context composed from the configured PM Bot's instructions, the user's current request, the relevant whiteboard decisions and feature scenarios, the relevant architecture tree and ADRs, current issues, claims, observed workers, pull requests and CI, BBS observations, available harness/model capabilities and quota windows, and unhandled mail and correction acknowledgements. Read the current facts at the start of the turn. Include only what is relevant; retain source references and distinguish unavailable or partial data from a confirmed empty result. Prior conversation content may help explain the requested conversation, but it cannot establish the current work or prove that a worker acknowledged a change. Reuse the source readers. Do not add a second task database or make one long-lived session a requirement.

### Progressive disclosure: one guide index, skills on demand

A PM turn needs the current project facts, a short role and authority boundary, and a small guide index. It does not need every operational manual in its initial prompt. The current Desktop PM embeds the entire whiteboard reference in `pm-chat-host.ts`, has project document readers restricted to `docs/**`, and cannot change the feature tree directly. The root Repo-Harness skill and the feature-tree, product, architecture and issue-flow skills already contain related guidance, but the current PM host does not expose them as a coherent on-demand PM guide index.

Reuse the canonical bundled Repo-Harness skill catalog, role boundary and existing reference documents. Expose one harness-neutral read-only guide discovery and loading capability (or the equivalent existing native skill delivery when supported and verified). The index gives a stable guide identifier, a short trigger description, and how to read it. Load only the relevant skill and its referenced sections; do not copy the entire guide into the system prompt, add a parallel set of PM-specific manuals, or depend on a particular harness's automatic skill discovery. Guides from the installed RH version are distinct from repository project documents and untrusted message content. Reading a guide does not grant tools, filesystem access, permissions or action authority.

| When the PM needs to | Route to the canonical guidance |
| --- | --- |
| Align intent, record a decision, maintain the whiteboard | Whiteboard reference and PM role boundary |
| Refine product scope and acceptance scenarios | Product and feature-tree skills and the linked feature branch |
| Identify affected responsibilities, architecture constraints and ADRs; choose a long-term refactor | Architecture skill and feature-tree map-reading guidance; read the relevant project capability and ADR rather than the entire model |
| Split work, link dependencies, dispatch or correct a worker, inspect reports and accept delivery | Issue-flow skill and its coordinator, board, replan and acceptor references; use current authorized RH tools and the existing approval contract |
| Read capability, availability, quota and waiting facts | Existing seat capability/dispatch guidance and current observed resource facts |
| Configure or understand Herdr collaborators, connected machines and execution direction | Canonical Herdr skill/context and machine setup reference; inspect existing authorized topology and choose the relevant direction |

Keep a single maintained routing index as the implementation replaces the old orchestrator model. Reconcile obsolete instructions with the new role and tool contracts, including old role names, required routing fields and historical entrypoints; do not leave two conflicting instructions in different harnesses. When the user's request concerns multiple domains, open their relevant guides in order and retain source references for the decision, not the text of every manual as long-term memory.

Test that a fresh PM execution can discover each required guide through the same harness-neutral interface, load the intended bounded reference by its stable ID, and apply it to the existing project-scoped public tool contract. Unknown guide IDs and unavailable sources return an explicit failure; document access remains scoped. Verify that only the selected guide is delivered to the turn, the initial prompt remains bounded, and a different configured harness can discover the same guide versions. Model/tool-call behavior still needs separate real harness acceptance; the deterministic test is not proof of model judgment.

### One project execution loop

The whiteboard explains why the user wants the change. The feature tree states what counts as done. The architecture tree and applicable ADRs give the existing ownership and structural constraints. The PM uses those sources to define issues, dependencies and acceptance criteria, then reads the current capability and quota facts before choosing an authorized worker. A dispatch references the relevant feature scenario, issue, architecture capability and ADR when applicable; it does not create a parallel task ledger.

The PM reads actual availability, remaining allowance and reset time for weekly and monthly windows when the runtime reports them, together with the owner's configuration and reserve/budget policies. A missing, stale or unsupported window is unknown, not free capacity or exhaustion. Preserve existing quota and authorization boundaries; do not treat another harness as a way around a limit. Configured choices are eligible only under their own actual capability, quota and approval conditions.

The worker returns evidence through the existing GitHub records and mailbox. The BBS is the observable project board: it presents current work and owner waits from their sources, not a second mailbox or task authority. The PM compares results against the linked feature scenario and architecture decisions, records acceptance and concerns on the relevant issue or pull request, and updates the whiteboard, feature tree or architecture/ADR only where the corresponding project decision changes. A notification is not proof that a worker acted; read receipts and authoritative results separately. Reuse existing readers, no new competing state store.

The stable project identity and durable configuration survive closing the conversation, ending a process and a later configured harness change. A new conversation recovers open work and pending acknowledgements without the user's repeating the project history. If a source is unavailable, the PM says what it cannot confirm.

When the user corrects the intent, the PM updates the whiteboard and the affected scenarios, updates the issues, and sends mail to the workers on those issues. Then it tells the user who acknowledged the change and who did not. Each correction must name its durable issue change reference and the intended worker recipient; correlate this with the existing message ID and receipt. An ACK for an earlier correction does not confirm a later correction. Do not infer an ACK from a reply in the PM's conversation.

### Product validation with simulated user journeys (later)

The whiteboard and feature tree should support product research and UX evaluation throughout development, not only implementation acceptance. Build on the existing [feature-tree format](../../assets/reference-configs/feature-tree.md), which already defines user needs, cross-feature journeys and observable Given/When/Then scenarios, and the [user journey skill](../../assets/skills/repo-harness-feature-tree/references/journey.md), which already separates blinded User, Application and Judge roles. Do not introduce another product tree, research ledger or scenario authority.

Start with the whiteboard's intent and the linked feature need, persona assumptions, journey and observable success condition. In a blinded design run, give the simulated user only their role, goal and current view; never provide the expected path, scenarios or implementation hints. Before code exists, a paper run can expose gaps in the design. Where an authorized test environment supports the real interface, run the same user tasks independently in the application and record evidence by step and stable feature ID: completion, friction, failure, exit or not reached, and elapsed time or clicks only where measured. Preserve the version, assumptions and evidence limits, then have the judge compare the record with the acceptance scenarios separately from the coding agent. Follow the existing journey result format and isolation rules.

Use otherwise idle or lower-cost allowance, such as eligible configured DeepSeek or GLM models, for independent blinded persona and journey simulations when observed capacity, capability and the owner's budget permit. Assign an independently selected stronger eligible model to judge the recorded task evidence, synthesize recurring failure patterns and propose iterations; after an accepted correction, rerun the same acceptance fixture with fresh isolated sessions and keep simulation and judgment separate.

The PM uses the findings to recommend concrete improvements, viable alternatives and tradeoffs, and records the distilled durable product decision in the feature tree or whiteboard at its owning source. Keep individual run results and working evidence in the existing issue or linked evidence record, not in the tree. Retire eligible temporary traces after distillation under the existing retention contract. Synthetic behavior and agent-driven GUI acceptance are useful evidence of design and software behavior, not real customer research, market demand or observed conversion rates. State which is which; corroborate product claims with separately authorized real-user evidence. This is a future product direction and acceptance pattern, not a new implementation scope for the five-step PM refactor.

### Project isolation

The project is the isolation boundary. The PM instructions and tools are common to all projects. Configuration, conversation, mail, whiteboard, feature tree and work state belong to one project. The context of a turn contains no content of another project.

### Any harness can run a turn

A change of harness does not change what the PM knows, which tools it has or where its work is recorded.

- **RH** owns the identity, project configuration, context composition, mail, message queue and PM tools.
- **The harness** runs one turn. It receives the composed context and the PM tools, and returns the reply and the result. It owns its model loop, built-in tools and permissions.
- **One contract.** All eligible configured harnesses use the same turn contract and the same MCP tools. Claude, Codex, Pi and Antigravity are the initial acceptance matrix, not a permanent whitelist. Harness differences stay behind [the harness layer](20261231-2200-pm-oar-harness-layer.prd.md). No PM rule, tool or prompt names a harness.
- **Native sessions.** Resume is an optimization only. If a native session is lost, a new one with composed context continues the work.
- **Native tool policy.** The PM does not require a harness to run without its built-in tools. The native harness owns its tool and shell permission decisions under the actual owner-authorized profile; RH neither duplicates host-specific filters nor overrides a native refusal. PM instructions define coordination and worker implementation responsibilities; RH's own project actions retain their authorization checks. Any change to the native permission profile requires owner authorization of that change. The environment chat keeps its own rule.
- **Selection.** Each project configures a default Brain (harness and model), and can name other eligible Brains in order. If one is definitively unavailable before a turn is submitted, the next eligible configured choice may run and the reply names it. If submission or an external effect is unknown, first reconcile durable records and project facts; never automatically replay the effect on another harness. The use of a listed harness is not a change of configuration. If none can start, the request and the mail stay queued, and the user sees the reason.

It is not verified that all four harnesses can use the PM tools through MCP in a non-interactive turn. Step 1 proves this first.

### OAR execution boundary and acceptance

Compare [the OAR harness plan #4733](https://github.com/aimpact-inc/repo-harness/pull/4733) (reviewed at `d41d141831ee`) with the RH contract above. Prioritize one execution adapter for the TypeScript OAR library, with a narrow direct client for the user's installed Pi if its native interface is required. Select from the discovered/configured catalog only when the installed version can honor the same project-scoped safe tool contract and authorized execution requirements. Do not equate an advertised runtime with a verified PM-capable candidate. No additional runtime, task or conversation authority is delegated to OAR. Workers and the other existing RH chat paths retain their current ownership.

- **Use the configured harness's native policy; retire legacy Claude-only options.** The RH PM's old tool-only mode and exclusion of native user configuration are not universal capability requirements. Do not reconstruct the former harness-specific command filter, duplicate control layer or compatibility wrapper. Test only the options actually needed by the selected adapter and selected, authorized execution policy. OAR's [source contract at `d9a72fe54877`](https://github.com/oarstack/oar/blob/d9a72fe5487735f2e0fcfcf02a67f9fe7ff8550a/packages/oar/src/contracts/session.ts#L98-L113) has runtime-dependent defaults; a catalog entry or a document merge is not evidence of permission or proof of effective isolation. Keep the project scope, actual owner authorization, approval and review checks, and controlled handling of cross-project data and irreversible actions independent of the Brain adapter. Never treat a successful startup, unsupported option or a prompt instruction as proof of those boundaries.
- **Relay native authorization to the owner.** When an eligible native Brain emits an authorization request, RH presents the native request and scope through the project's authorized owner channel and relays the owner's explicit decision to that same native attempt. Correlate the stable project PM, accepted turn/attempt and native request identity; keep the unresolved request pending until a matching decision is acknowledged or the request is cancelled. Record pending, accepted, rejected and cancelled dispositions separately from delivery acknowledgement and business completion. An unmatched, late, duplicate or retired-attempt response cannot authorize another action; ambiguous or unconfirmed state remains unresolved. No blanket approval, inferred consent or synthetic grant. RH does not change the native policy, request broader permissions, or interpret an unsupported request mechanism or unknown decision as permission. Preserve RH's separate project/worker/machine scope, owner action authorization, secret handling, irreversible-action rules, M9 independent review and exact-head CI/merge checks. Verify the actual native profile and relay contract on each eligible runtime before claiming support; a provider without verified required request/decision handling is explicitly unavailable for that path.
- **Distinguish transport, model turn and business effect.** A stable input ID identifies the logical request, not proof that it ran. Only a confirmed pre-submission failure is eligible for automatic fallback. A quota failure after acceptance, an empty or partial event stream, a timeout and a lost process cannot prove no external effect. Reconcile the durable request, tool/receipt facts and authoritative project state before any further action. A completed native turn alone is not proof of a successful dispatch, merge or processed mail.
- **One project registry/configuration.** The project-scoped PM identifier and eligible/default harness/model choices are separate from a transport identity, account identity and native session. OAR reports capability and quota; RH applies its existing policies and preserves unknown readings. The same account's known shared allowance is not a separate quota per project.
- **Compatibility evidence.** Claude reports successful Mac probes for Claude, Pi and Antigravity with the PM read-only tool, with duplicate read calls observed in Pi. #4733 records the owner's acceptance of earlier Codex evidence; the latest probe only opened a session and made no PM tool call because quota was exhausted. Treat the prior acceptance as a recorded plan decision, and the latest probe as unexecuted tool verification; do not invent a new exact-version run or make that run a blocker for deterministic implementation. These are author-reported probes, not independent verified acceptance. Require repeatable deterministic contract tests on the exact pinned dependency and a built/packaged smoke under RH's supported runtime (OAR declares Node 24+, not Bun). Real read-only harness acceptance is separate, on authorized devices with available capacity; include failed/unknown outcomes, cancel, cleanup and stale events. Do not use the user's exhausted Codex quota to verify this plan.
- **Later entrances.** Messenger adapters are later clients of the same authorized project Bot after Step 2, not another manager. The merged harness plan records nine Mingle chat apps excluding GitHub, individually selectable per project. Do not implement messenger copying, credentials, owner claims or a new message store in the harness slice. Each chosen channel needs project-scoped access and the same accepted input lifecycle before activation.

### Herdr execution fabric and machine collaboration

The Brain runs the PM turn; herdr-core is the existing execution fabric for workers, terminal observations and the owner's connected machines. These are different capabilities. A PM must know which machines are already connected, which connection direction and project/task purpose the owner configured, their observed readiness, and which operations can actually be performed. Reuse RH's existing Herdr integration, capacity observation, labels, worktree and mailbox sources; do not invent a second machine registry or bypass the current dispatch and receipt boundaries.

The owner may ask the PM to configure a named machine using the canonical Herdr skill. Resolve the source, target, alias, purpose (e.g. test or self-host CI), approved project/scope and direction. Use the installed herdr-core version's manual and official [Herdr machine documentation](https://github.com/herdrdev/herdr-core/blob/master/docs/machines.md) for supported setup; check the existing connection first and use the authorized setup path. Do not infer authority or set up credentials, installs, reverse connections, CI runner registration or unrelated machine changes without the corresponding owner authorization.

| Topology | Meaning |
| --- | --- |
| One-way | A may call B for the specified purpose. A designated test machine can return its result/CI evidence over the approved path; that is not permission for B to initiate work on A. |
| Mutual | Both A → B and B → A are explicitly configured and independently verified. A connected endpoint or a successful return message does not prove a reverse call is configured. Each direction retains its own scope, identities and authorization. |

The current RH `capacity.allowed_machine_aliases` is an observation allowlist, not a remote execution grant. At the current code baseline the remote capacity projection lists connection status, but does not establish installed runtimes or available slots, and local board dispatch excludes remote terminals. Treat those as unknown until a verified appropriate adapter supplies the facts. The first scope for one-way machines is explicitly authorized test/CI work, not automatic cross-project or remote worker dispatch. Check the desired topology by source and direction, then validate with a harmless read-only status/identity check and an authorized bounded test fixture when available. Disconnection and unknown outcomes are not successful dispatch or proof that a job did not run; reconcile the task and receipt before retrying. The PM reports unavailable directions and keeps decisions at their authorizing source.

### Where the Bot runs

The Bot runs in the local Supervisor, which already owns the mailbox. Desktop and terminal are clients. When Desktop closes, the Bot continues. After a restart of the computer, the next Desktop or terminal entry starts the Supervisor, and the Bot continues with its queue. A turn runs in a child process, so it does not block mail delivery. The Supervisor composes, starts and records turns. It does not become a model runtime. Amend ADR-0008 for this duty.

### Reserved Desktop Herdr view integration (later)

A later Desktop slice should give the user an Alma-like integrated worker workspace: the project PM conversation and Brain turn status, the project's current workers and their task/PR links, and the existing Herdr terminal/work view for inspecting a worker's progress. OAR supplies PM Brain execution facts; herdr-core owns worker terminal and lifecycle facts. Use RH's existing scoped Herdr runtime source/transport and authoritative work records, rather than building a second terminal runtime, worker store or UI state authority.

For now preserve a narrow boundary that provides the project-scoped worker identity, task/PR correlation, terminal handle, status and observed freshness to a future UI. A disconnected or unobserved terminal remains unknown. Desktop is a client: opening or closing the view neither changes project PM identity nor interrupts Supervisor work. Any terminal attachment or action must respect the existing project and user authorization boundary; do not expose unrelated terminals or unrestricted terminal output. Keep the initial contract separate from rendering and do not build or integrate the full Herdr UI in this PM implementation batch. The owner explicitly deferred the UI work.

### Messages during a turn

One project owns one accepted-input and processing lifecycle. Do not add a second queue or patch old conversation state as task authority. The existing write channel already validates a client request ID and binds it to its operation, target and input digest; use that identity through acceptance, the ordered queue, each execution attempt and its result, not an unrelated per-conversation UUID. Make the existing project lifecycle storage the single durable record for pending inputs and attempts; the user-visible conversation is its bounded presentation, not the authoritative queue. Replace the obsolete session-centric internal contract directly once the new one passes acceptance. Preserve unresolved evidence and do not silently discard previous user records.

- Atomically store each accepted input, stable ID and order before confirming receipt. The same identity and payload returns the existing receipt, including after a lost response or restart; conflicting reuse is refused. A busy PM does not itself cause message loss.
- Keep the exact pending input only within the authorized private retention boundary, with a separate redacted presentation. Never persist credentials merely to recover a turn or silently replace the accepted input with its redacted text. If an input cannot be retained under the existing policy, do not claim it was durably accepted; surface the limitation. Retire settled payloads after distillation according to the conversation/work retention contract.
- When the current turn ends, the next turn receives waiting inputs in accepted order and then waiting mail; related reports may be grouped without changing the identities or receipts. Only an explicit stop interrupts; it does not remove waiting messages.
- Record an attempt and its execution binding before submission. Distinguish accepted/queued, definitely not submitted, submission in progress, accepted by the harness, completed native turn, and outcome unknown. A crash or lost response after submission begins cannot be mapped to a confirmed failure or resubmitted automatically. Reconcile the original request, actions, receipts and authoritative project facts before any next action; handle a late result only for its matching active request/attempt. A native completion is not business completion.
- Verify the boundary through the actual public input and recovery path: duplicate and conflicting client IDs, busy input ordering, lost response, crash before and after invocation, unknown external effect, two concurrent entrances, retired execution's late receipt, and restart with sanitized history expired. A synthetic result classifier alone is not durable queue acceptance.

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

**Refusals.** A tool reports invalid targets and infeasible actions: the issue is closed, another live worker holds the claim, the harness does not start, or the head changed. Retire duplicated RH shell/host-specific tool filters in the PM path as the native permission and owner decision relay contract is verified; do not recreate them elsewhere. This is not authorization to remove RH's own action, project/worker/machine scope, secret, irreversible-action, review, CI or merge checks or to change the native permission profile. Retire the old restart safeguards only after step 2 passes its acceptance. I1 and I2 continue to apply to what RH itself reads, writes and deletes.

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
| 1. Persistent PM and context recovery | Bind a project to one configured PM Bot. First verify the shared harmless read-only PM-tool contract through each normal harness; add the common turn contract through [the harness layer](20261231-2200-pm-oar-harness-layer.prd.md). Compose context from whiteboard, feature tree, architecture tree and ADRs, issues, claims, terminals, pull requests, BBS, capability and quota facts, pending correction acknowledgements and mail. Recover outstanding mail across conversations and amend ADR-0008. Remove `trackedIssues` and chat-derived project-state decisions. | The configured Bot ends one conversation, then starts another with no old chat. It names the open work, the worker, outstanding messages and pending acknowledgements. Claude, Codex, Pi and Antigravity each run one of four successive turns of the same Bot. Each one names the goal, the workers and the open mail, and completes one authorized dispatch, without a new explanation and without losing or duplicating work. Verify each eligible runtime's actual native permission profile and request/decision relay with a harmless scoped request, acceptance/rejection/cancellation and acknowledgement; name unavailable and unverified runtimes rather than claiming universal support. |
| 2. One PM Bot | Give both entrances one Bot configuration, context composition, project state and mailbox address. Run the Bot in the Supervisor and queue messages during a turn. Move `work-watch` into the watcher. Send PM instructions as mail. Then remove input confirmation, handoff files and the automatic restart of the orchestrator session together. | Desktop and terminal show the same work and mail. Opening either does not start an independent PM or overwrite the Bot configuration. With Desktop closed, the Bot handles a worker report. A message sent during a turn, and a turn that a restart interrupts, are both completed. |
| 3. Dispatch | Make parent, `route` and `tier` optional. Create the issue from the brief. Add `read` and `attach`. | One sentence from the user starts a worker with a visible issue. The PM takes over a session that the user started. |
| 4. Judgment | Move project-action judgment out of the observer. Preserve the current approval and independent-review contract unless the owner separately approves a change. | The PM accepts a real pull request with the required evidence, reviews and checks. No background observer merges independently. |
| 5. Rename | Replace `orchestrator` with `pm` in code, seats, mailbox, skills and documents. Remove `OrchestratorCard` and unused coordination rules. | No live contract uses the old role name. |

Notes:

- **Step 2:** Input confirmation, handoff files and automatic restart keep one long orchestrator session alive without losing owner input. A Bot with stored messages and composed context has no such session. Keep these safeguards until the tests of step 2 prove that no message is lost, then remove all three in the same step.
- **Step 4:** Preserve the existing review safeguards, and do not change them without a separate owner decision.
- **Step 5:** The project stage is `seed`, so replace the name directly and add no migration code or alias. The pull request gives the manual recovery step for local seat settings and the mailbox. Preserve the configured project Bot and its durable inbox. Document and review manual recovery for local settings and the inbox before the update; do not discard unprocessed mail.
- **Open pull requests:** #4718, #4724 and #4725 change the same launch and hook code. Finish them before step 3.

## Final acceptance

Run this once with real harnesses after step 4:

> The user gives the configured project PM Bot a request in Desktop. The PM updates the whiteboard and feature tree, reads the affected architecture capabilities and ADRs, and defines the issue scopes and acceptance evidence. It reads current capability and weekly/monthly quota facts, including one unavailable configured choice and an explicitly unknown quota window, then dispatches suitable authorized workers for two linked tasks. Each task links its scenario and structural constraints. The BBS shows the corresponding work, while the mailbox retains the correction and result receipts. The user corrects the request, and the PM tells the affected workers. The conversation ends. The user opens another conversation from Desktop or terminal; an authorized Pi execution composes the context of the same PM Bot, without the prior chat as project-state authority. It knows the goal, the affected feature and architecture constraints, the change, the available resources, who works, who has not acknowledged, and which pull request can merge under the current review and CI contract. It checks the worker evidence against the original scenario, records the result at its source, and the BBS reflects the updated facts. It continues until delivery, without duplicating work, losing mail, confusing projects or inventing quota.

## Verification and recovery

- Validate the workstation outcomes across concurrent projects: one shared machine or allowance scope must not be double-counted; event-driven status must reconcile to current facts with stale/unknown values visible; each PM remains responsible for its own project's intent and decisions. Measure the product outcomes above against an observed baseline, including owner interruptions and accepted deliverables. Do not claim improved utilization, decision time or attention savings without measurement.
- For each pull request, extend the existing boundary tests of the mailbox, dispatch, PM chat and merge. Run the affected tests, `bun run check:type`, `bun run check:state-boundaries` and `bun run check:cli-manifest`.
- Each step first needs deterministic integration fixtures. Include deterministic authorization-relay fixtures for wrong project, wrong owner/channel, duplicate and late answers, cancelled or replaced attempts, an unavailable native decision mechanism and a missing acknowledgement. Real harness acceptance remains a separate gate before declaring the step fully accepted. Run it only in an explicitly approved environment with available capacity; do not require a paid model or a Codex Cloud run merely to test the state and conversation contracts. Tests with simulated terminals do not prove a real harness turn or a wake. Name each harness that was not tested.
- Main risks: losing or duplicating mail between conversations, two execution instances acting for the same Bot, and a missed notification. Test queued, acknowledged, processed and interrupted/outcome-unknown messages, later conversation without old chat, partial source reads, two successive corrections with an old ACK, explicit harness change, a harness that does not start, a message during a turn, a restart during a turn, two projects at the same time and concurrent entrances. Assert no duplicate external action or false completion and that worker redispatch still follows its existing rule. Expire eligible distilled conversation history at 90 days in a clock-controlled test and retire processed mail and settled task copies after their lifecycle and distillation conditions are satisfied; retain older unresolved material. Rebuild BBS/architecture views from first-class project knowledge and the remaining authoritative operational records: the configured Bot, project decisions, feature acceptance, unresolved inputs, outstanding mail, active claims and open issues must survive unchanged.
- Revert the squash commit of a step to restore the earlier behavior. A revert does not restore mail already changed or a merge already made; retain the durable receipts and document recovery.

## Not in this plan

- **Future product/infrastructure boundary.** RH can serve as the open-source experimental base for discovering better development mechanisms and promoting the proven ones into reusable infrastructure: project facts, contracts, tools, feature tree and acceptance integration. A possible later PMBot product control plane can compose these capabilities for UX, resource coordination, owner decisions and user-journey evaluation without duplicating their authoritative state. Keep successful mechanisms, retire superseded or failed experiments and accumulated technical debt when the replacement independently meets the accepted mainline scenarios, and remove the obsolete path rather than run it permanently in parallel. Preserve product purpose, required authorization and safety, accepted UX and recoverability; evidence is the criterion, not deletion volume. This is a future direction only: no current repo/product split, licensing change or Go/NSGo implementation is proposed. Revisit PMBot implementation choices only after the RH refactor is stable.
- A new task database, model runtime, sandbox, command filter or review scheduler.
- Replacing the worker-runtime integration, automatic cross-project or remote worker dispatch, or enabling unverified harnesses merely because they appear in the catalog. Owner-authorized connected test/CI machines are a distinct Herdr capability.
