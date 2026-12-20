# Seat mailbox, native wake and Supervisor PRD

2026-12-19 · @Ancienttwo

## Conclusion

Seats stop talking through `hc send` into Herdr panes. Seat communication moves to three layers. Code facts in this PRD are checked against main `9fbd704`.

- **Three layers.** GitHub issues and PRs are the only record of project facts. A local mailbox carries messages. A BBS is a projection only; no seat writes to it.
- **Own mailbox.** One local single-writer service with SQLite holds every message. MCP tools, the `rh mail` CLI and the Desktop App are thin clients. A wake carries no content. The agent reads its mail after it wakes.
- **Native wake per host.** In Herdr, Claude CLI wakes through a self-built MCP Channel, Codex CLI through `codex queue`, Pi through its extension `triggerTurn`, and agy through a shared server. Codex App wakes through `codex queue`. Claude App Code sessions wake through native `SendMessage`. The Herdr `[rh-wake]` line is a fallback only.
- **Herdr leaves the daily message and wake path.** Herdr opens and closes seats, shows terminals, and checks and forwards the owner's own words.
- **Supervisor.** A plain program with no model. One daemon per machine. Batch A gives it assignments, sessions, wake, delivery and recovery. Batch B gives it the scheduling loop, stall detection and orchestrator restart.
- **No resident advisor.** A one-shot gatekeeper from a different model family signs the rule (7) cosign with its own receipt. It does not run tests again.
- **Orchestrator.** One CLI session in Herdr. Its state lives outside the session. rh assembles its context. It makes judgments only; rh does the deterministic steps. Questions to the owner use asynchronous question cards and do not block scheduling.
- **OAR removal is conditional.** Remove `@botiverse/oar` in batch D, after its replacements meet the current execution and evidence standard.
- **Desktop App.** A cross-repository home board and a two-pane conversation view. Content comes from host session logs and renders with nsh-dev-ui. The input box sends to the mailbox.
- **Pages.** A Claude host with an Artifacts tool uses native Artifacts. All pages are stored through `rh page` in one local folder.

V3 of this plan is the implementation baseline (owner, 2026-12-19). The next step is A0.

## Decision record

| Time (Asia/Taipei) | Decision | Source |
|---|---|---|
| 12-19 evening | Three layers; the mailbox crosses harnesses and is local only; an agent id holds the harness and the session | Owner |
| 12-19 evening | Cosign uses a one-shot gatekeeper from a different family; no double testing | Owner |
| 12-19 20:13 | Desktop uses a two-pane GUI and does not embed a terminal | Owner |
| 12-19 20:36 | Cards and rendering use nsh-dev-ui | Owner |
| 12-19 21:00 | Orchestrator uses asynchronous question cards | Owner, from GPT review 1 |
| 12-19 21:11 | OAR removal is conditional; pages use Artifacts plus one `rh page` store | Owner, on Gemini review 1 |
| 12-19 21:22 | Plain MCP notifications do not wake an App; `codex queue` wakes Codex App | Owner spike 1 |
| 12-19 21:31 | A self-built Channel wakes Claude CLI in Herdr | Owner spike 2 |
| 12-19 21:32 | V3: all decisions merged into one body | Owner, from GPT review 2 |
| 12-19 21:41 | All four CLIs in Herdr wake natively; Herdr leaves the daily path; `hc send` stays as fallback | Owner spike 3 |
| 12-19 21:48 | Check agy shared-server sandbox ownership; seats mount only rh's own MCP; one Supervisor daemon per machine; soft-watermark orchestrator restart; question cards limited to ordinary choices; no dual write in batch A | Owner, on Gemini review of V3 |
| 12-19 21:56 | V3 is the baseline; ACK does not release the execution slot; caller rights come from the seat binding; Codex reads mail through the CLI first; resend follows run state, not a timeout; A2 splits communication and wake acceptance; open a PR and split issues | Owner, on GPT review of V3 |

## Scope and non-goals

This PRD covers seat-to-seat and seat-to-owner communication, the Supervisor, the orchestrator load, cosign, the Desktop conversation and home board, pages and cards, and the OAR replacement.

It does not change:

- The owner-only list: credentials, tokens and secrets; deletion that git cannot restore; npm releases; production deployments.
- Host permission prompts in phase 1. Each host keeps its own prompt.
- GitHub as the source of truth for plans, decisions and review results.

`rh owner approve` gets its own review later. It compares two ways. One sends the confirm key into the pane after checks that the worker waits on that prompt, the turn did not change, and the prompt matches the owner's approval. The other uses Channel permission relay: the owner answers `yes <id>`.

## Data ownership

Each kind of data has one source.

| Data | Source |
|---|---|
| Requirements, plans, formal decisions, review results | GitHub |
| Current seats, dispatch generation, restart state | rh local run state (Supervisor) |
| Message bodies, delivery receipts, open questions | Mailbox (SQLite) |
| Execution history | Host session logs |
| Overview, timeline, digest | Projection of the rows above (BBS) |

- Write GitHub first, then report through the mailbox. The orchestrator reads GitHub before it acts.
- A mailbox cleanup or a restart does not drop an open question.
- Seats take no instructions from GitHub comments. The repository is public, and anyone can comment.

## Identity

- **Four ids.** `repository_id` (repository), `thread_id` (issue, PR or bundle), `assignment_id` (rh makes one per dispatch), `session_id` (the concrete session; it can change).
- **Address.** A message goes to a logical seat: repository, thread and role. `assignment_id` tells whether the dispatch is still valid. A session is only a lease, and the audit log records it.
- **Bundle.** One worker can carry several issues. Nothing hard-codes one issue per worker.
- **Native session id.** At seat launch, the Supervisor binds the host's native id (Codex `thread_id`, agy `conversation_id`) to the current `assignment_id`. Wakes go to that id. rh records no Codex session today (`HOST_ADAPTERS.codex` in `src/cli/hook/host-adapter.ts` is `legacyAdapter('codex', {})`). A1 adds it.
- **Caller rights.** `session_id` and `assignment_id` only address. The Supervisor decides what a caller may read, send, or acknowledge from the seat binding made at launch. It does not trust what the caller says about itself. One Supervisor serves every repository on the machine, so a wrong binding has a wide effect.

| Caller | Allowed |
|---|---|
| Worker | Read and acknowledge messages of its own assignment; report to the orchestrator in its repository; void or inspect messages it sent |
| Orchestrator | Read and acknowledge its assignment's messages; coordinate the valid assignments of its repository; read its repository's execution slots; void or inspect messages it sent |
| Gatekeeper | Read and acknowledge messages of its review or cosign assignment; submit its result to the orchestrator in its repository; void or inspect messages it sent |
| Desktop | Read projections within its grant; submit ordinary feedback to an orchestrator within that grant |
| Supervisor | Register, replace and expire assignments; keep delivery state; read execution slots; queue program-only notices inside the daemon; void or inspect messages |
| Attention client | A local trusted labelled non-seat client presents the existing Supervisor credential only for validated registered-repository and parent watcher admission; no other right |

`list_execution_slots` is limited to the Supervisor and the current orchestrator of its own repository. Workers and requests for another repository are refused. It returns lease metadata only, with no message body or key, and releases no slot. No socket request sends as the Supervisor. The [ADR-0008](../adr/ADR-0008-seat-mailbox-supervisor.md) holds the full caller rights, delivery state and launch contract.

- **ADR-0005.** Its answer 3 (a replaced seat gets no message) and answer 4 (create, deliver and read are three proofs) are solved by these ids. A1 writes the ADR-0005 revision.

## Mailbox

- **Storage.** One local single-writer service with SQLite. Only this service writes, routes and changes state. MCP tools, the `rh mail` CLI and the Desktop App are thin clients. A seat never opens the database file.
- **Sandbox.** A0 checks that seats reach the service under macOS Seatbelt, Linux bwrap and Codex `workspace-write`. A2 updates the seat sandbox allowlist.
- **Three state layers.**

| Layer | States |
|---|---|
| Message | `queued`, `acknowledged`, `processed`, `superseded` |
| Wake | `pending`, `sent`, `held`, `unavailable` |
| Business action | `pending`, `running`, `completed`, `outcome_unknown` |

- **No repeated action.** A message can arrive twice. One business action runs once. On recovery, check the action result in GitHub, the worktree or run state before a retry. The existing `merge_outcome_unknown` merge path works this way.
- **What is not receipt.** A successful `SendMessage`, an MCP ping and an injected hook do not show that the receiver handled the message. Only `acknowledged` and `processed` count.
- **Inbox injection.** The existing `inbox` route of UserPromptSubmit injects "N new messages, one line each". The agent reads full bodies on demand. The route stays installed because removing it changes the Codex adapter entry order, which asks for trust again. The route does no work for Claude, Codex and Pi today. For agy it delivers the soft-watermark Stop advisory (`src/cli/hook/handler-registry.ts`); A2 moves that advisory with it. A0 checks per host whether a native wake passes UserPromptSubmit. Codex Stop cannot print output, so the design does not use Stop. The delta has a cursor, so no message is skipped.
- **task-inbox v2 retired with the review runner.** The review runner (`src/effects/review-runner/task-pre-prompt-inbox.ts`) proved controlled delivery with it before #4359 removed the runner and its readers; existing files stay on disk. The new mailbox shares only storage primitives with it, not the message contract.
- **`rh mail match` suggests only.** A thread the owner names, a reply target and the current dispatch route directly. The orchestrator judges free text and a message about several things. Content about authority or scope never routes by similarity. Tags live only on the `tags:` line of the issue body; no GitHub labels.
- **Native Codex worker.** It does not touch git and does not open a PR. It writes results to `.repo-harness/` in its worktree, bound to the assignment and a file digest. The mailbox carries the path and digest. Nothing is cleaned before the orchestrator confirms receipt.
- **Not a separate package.** The mailbox stays in rh until its interface is stable.

## Wake

Content stays in the mailbox. A wake is only a reminder. The Supervisor debounces wakes.

| Receiver | Wake | 12-19 spike (wake to mail read) |
|---|---|---|
| Claude CLI (includes orchestrator) | Self-built MCP Channel | 2/2 pass, 1.1–2.0 s |
| Codex CLI | `codex queue --thread <id> --message '[rh-wake]'` | 2/2 pass, 9.9–11.4 s |
| Pi | Extension calls `pi.sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"` | 2/2 pass, 2.6–2.7 s |
| agy | Shared server: `agy server start`; seat starts with `agy --server`; wake with `agy --server --conversation <id> -i '[rh-wake]'` | Shared mode 2/2 pass, 9–11 s; standalone mode fails with a session conflict |
| Codex App | `codex queue --thread` | Pass |
| Claude App Code session | Native `SendMessage` | Pass in the same permission mode; an external MCP call is held; BBS marks "waits for the next session" when no wake is possible |
| Fallback | Herdr `[rh-wake]` (`hc send`) | Claude CLI about 1.3 s; only when the native way is unavailable |
| Plain MCP notification | Not used | No host starts a new turn |

### Resend follows run state

A per-host check time (45 s or more for Codex and agy) only triggers a state check. It does not trigger a second wake. Otherwise a slow model service puts two wakes into one session.

| State | Supervisor action |
|---|---|
| Submit failed explicitly | Retry |
| Submitted, not started | Wait for host feedback |
| Running | No new wake |
| Acknowledged | Stop redelivery of this message |
| Submit outcome unknown | Check the session and turn first |
| Session gone | Start recovery |

### A wake holds an execution slot until the turn ends

Closeout, reap, the 8-writer limit, stall detection and seat reset all read seat busy state (`src/core/board/seats-dispatch/desk.ts`, `src/effects/board/closeout.ts`). `codex queue` and `agy --server -i` start a turn from outside the pane, so the pane may not show `working`.

- The Supervisor takes an execution slot when it sends a wake.
- ACK stops redelivery only. It does not release the slot.
- The slot is released when the turn ends and the end is confirmed. In the Pi spike the agent ran 2.3–2.6 s after it read the mail. A message that asks a worker to fix CI can run for 30 minutes after ACK.
- After a Supervisor crash, the restart checks every unreleased slot again. It does not clear them.
- A0 checks that `hc get` shows `idle`, `working`, `idle` during a native wake.

### Host notes

- **Channel limits.** A custom Channel is a research preview. Off the official allowlist it needs `--dangerously-load-development-channels`. The flag works only in an interactive CLI, and launch asks a person to confirm. The spike ran in Bypass permission mode. A0 checks the normal permission mode.
- **rh does not press the confirm key.** Per `CLAUDE.md`, a change to the confirmation flow needs owner approval of the exact change. `[rh-wake]` is the Claude CLI fallback until Channel is generally available.
- **Apps do not block batch A.** The orchestrator and Herdr seats waking is enough. BBS marks unread mail for an App that cannot wake.
- **Pi.** The wake logic goes into the existing `src/pi/extension.ts`. Managed Pi seats launch with `--no-extensions` and `-e` for this extension only, so nothing else loads and no second extension is needed. The extension starts a turn about 1 ms after a mailbox event.
- **agy.** Use the shared server mode first. A0 first checks which process runs tools and hooks. If the shared server runs them, one server cannot apply each seat's sandbox (gatekeeper read-only; each worker writes only its worktree), and hooks cannot read each seat's `REPO_HARNESS_SEAT*` variables. Then each seat starts a private server in its own sandbox, with its own port or socket. If that fails, agy uses the `[rh-wake]` fallback. The design does not weaken the I1 and I2 sandbox for a native wake. The spike used agy 1.6.0 for standalone mode and 1.6.1 for shared mode. A0 tests again on one version and records it in the runtime descriptor table.
- **Mail client per host, one contract.** Worker seats have no `mcp` tool today: Claude workers get `--strict-mcp-config`, agy seats deny `mcp(*)`, Pi gets `--no-mcp`. Do not add the generic `mcp` tool to workers; that exposes every third-party MCP server on the machine. Claude seats get `--strict-mcp-config` plus `--mcp-config` with only rh's mailbox and Channel. No `-c` override disables every inherited Codex MCP server (probe, #1473; comment in `seat-launch-runtimes.ts`), and the spike Codex loaded about 20 servers. So Codex seats read mail through the `rh mail` CLI first; A0 checks inherited MCP separately. Pi uses the managed extension or the CLI. agy keeps its MCP limit; `rh mail` and `rh ask` go into the agy command prefix allowlists. The Pi read-only command classifier in `src/pi/extension.ts` prunes context; it does not authorize. Do not change it. `mail send`, `mail ack` and `ask answer` change Supervisor state and are not read-only.
- **When the fallback goes.** Decide to remove `[rh-wake]` only after all four native wakes pass A0 in the real seat sandbox.

## Owner instructions and authority

- **Own words.** Only text that the owner types in the orchestrator Herdr pane counts as the owner's own words. The orchestrator checks it with `hc read`. Text in an `<hc ...>` envelope, a mailbox message and Desktop input are ordinary messages.
- **Four classes.** Ordinary feedback goes through the mailbox. Ordinary business choices go through `rh ask`. Owner-only decisions accept only local authority evidence. Host tool permission prompts stay with the host in phase 1.
- **Check before send.** Before text goes into a pane, check the target seat and its current state.
- **Owner-only list does not change.** Credentials, deletion that git cannot restore, npm releases and production deployments.

## Worker questions: `rh ask`

- **Non-blocking.** A worker calls `rh ask`. rh records an open question with an id, sends it to the orchestrator mailbox, and the worker ends its turn.
- **Two answer places.** The owner answers in the worker pane; the hook marks that question id answered and voids the mailbox request. The owner's next line does not count as an answer by default. The owner can also answer on a BBS or App question card. The first answer wins.
- **Card answers are ordinary choices only.** A card answer counts only inside the issue's settled boundaries. For a question about I1, I2, wider scope, release or deployment, the service refuses a card answer, keeps the question open and points to the orchestrator Herdr pane.
- **No blocking Ask for the orchestrator.** The question guard (`src/cli/hook/question-guard.ts`) stays. A question card pauses only the item that waits; other items keep their schedule.
- **Host permission prompts do not use `rh ask`.**

## Supervisor

The Supervisor is a plain program with no model. It comes from the existing watcher, advisor-timer and seat-reset code. It keeps the seat-reset exclusive lock and launch confirmation.

- **Topology.** One Supervisor daemon per machine. The mailbox service runs in this process and owns SQLite writes. It also owns the cross-repository BBS cache and machine-wide shared resources, for example the reference count of a shared agy server. Inside, each `repository_id` has its own scheduling loop. Inside each repository, each parent has its own attention-engine state, and no-retry records persist to disk. This removes reconnect handling between the mailbox and the Supervisor. One repository that stops does not stop an agy server that another repository uses. The A1 ADR fixes this topology.
- **Why per parent.** `createAttentionEngineRunner` (`src/effects/board/attention-inbox/attention-engine.ts`) prunes dedupe keys and no-retry records by the open PRs of the current board read. One runner that alternates two parents clears the other parent's records.
- **Batch A part.** Assignment register and expiry, session binding and replacement, wake and retry, delivery progress on disk, recovery of open messages after a crash.
- **Batch B part.** The repository scheduling loop, autopilot cadence, stall detection and recovery, context assembly, orchestrator restart, quota exhaustion.
- **Reuse the current automation as one unit.** Today three parts compose in `src/cli/commands/board/attention-inbox.ts`: `reviewRunner` starts reviews, `attentionReviewCollector` collects and publishes results, and the attention-engine relays CI failures, merges, closes out and reaps seats. B1 moves this whole composition. It keeps the review lock and each part's own conditions. It does not rewrite them.
- **API use.** Multi-parent and multi-repository reads use ETags and a local cache.

## Orchestrator

- **Shape.** One CLI session in Herdr; state lives outside it. Cold start reads `rh board context`. A wake reads only the delta (`--since`, at most 20 lines, with a cursor).
- **Batch B1 handoff.** On Claude, Pi and Antigravity, the Stop hook records a nonblocking open reset request once at the transcript cap (32 MiB for Claude and Pi, 4 MiB for Antigravity) and prints no peer steps. At half the bound (16 MiB, 2 MiB), Stop gives one non-blocking `[ContextMeter]` advisory per session segment and records no request. `rh seats handoff` records a reset request and prints the steps to save `handoff.md`. `rh seats handoff --write` writes the handoff and prints `HANDOFF-WRITTEN <path> <sha256>`, which goes to no peer. The orchestrator continues in its session under native context management and starts no automatic restart. The orchestrator uses no peer reset or `RESET-REQUEST`. The advisor keeps its own peer handoff self-recovery, and its own handoff to the orchestrator still works. After a mailbox ran in this home, `rh seats reset` from the advisor refuses an orchestrator reset or release with `requester_held` and `nothing_sent` before any side effect.
- **Restart (batch B2, planned).** Batch B2 adds input sequencing, request expiry and checked Supervisor restarts. The Stop hook writes a request only. An external watcher runs it after it confirms the turn ended. It waits while an unchecked owner line exists. At the hard session-log cap (Claude and Pi 32 MiB, agy 4 MiB) it restarts when the turn ends. Past a soft watermark (50–75% of the cap), idle and with no open interaction, it may restart early. Idle alone does not restart it; otherwise every answer to the owner restarts it. rh writes `handoff.md`. rh has no Codex handoff yet, so an orchestrator on Codex gets no automatic restart.
- **Judgment only.** A 3–4 KB judgment card through SessionStart; about 10 tools with side effects; rh does every step a rule can compute.
- **Deterministic tools.** "Can this merge" projects the full verdict of `src/core/board/acceptance-gate/merge.ts` (acceptance, holds, plan order, park, publication policy, merge readiness). It adds no rule of its own. "Who is next" follows the approved plan order. The Supervisor does handoff and restart.
- **Progressive disclosure.** The resident layer is at most 1,500 tokens. A delta is at most 20 lines. On-demand tool output is short. Only events push. Each tool answers only its call. Fields and size caps live in the CLI manifest and `bun run check:cli-manifest` checks them.

## Cosign and review

- **Gatekeeper.** A one-shot gatekeeper from a different family signs the rule (7) cosign. It uses existing evidence and does not run tests again.
- **Own receipt.** A review receipt FAIL needs a P0 or P1 code finding (`src/core/review/review-publish.ts`), so it cannot hold "decision rejected". Cosign uses its own receipt. The signature binds the decision text, scope, evidence and head. Any change voids it. A cosign does not replace a required independent High review.
- **Combined with code review.** Only when both family rules hold (review differs from the worker, cosign differs from the orchestrator) and the review has not started, one session does both and writes two results. If the review already runs, start a separate gatekeeper.
- **Standalone issue intake.** Move the full rule set of `src/effects/board/attention-inbox/advisor-timer-intake.ts` into the Supervisor or a shared board rule: the author has write permission; every label setter has write permission; a cloud origin needs `rh:run-local`; an unknown permission excludes the issue; blockers, existing PR, claim and hold checks apply. The repository is public, so these checks live in code.

## OAR: removed (#4359)

- **Build first what needs no OAR.** Mailbox, BBS and Desktop conversation.
- **Removed.** Board review does not use OAR; it uses one-shot Herdr seats and `src/effects/review/review-collect.ts`. Environment chat and the architecture steward start a restricted `claude` subprocess from rh, not a Herdr seat. They keep zero built-in tools, exclude user configuration, and keep multi-turn resume. The 5 configuration tools do not become general rh commands. rh reads the agy login state and model catalog itself. `rh review round` is retired, and `@botiverse/oar` is removed with no compatibility shim.
- **Removal history.** OAR removal waited for the replacements to meet the current execution and evidence standard. The actual-model proof covers all 4 hosts and shows that it belongs to this run. Batch D, with its own acceptance.

## Desktop App

- **Home board.** Cross-repository, like the byok-sdk All page: a one-line status, items that wait on the owner, one card per repository, recent merged PRs, the next autopilot check. Data comes from the BBS. nsh-dev-ui `StatCards`, `ParallelAgents` and `ApprovalQueue` can render it.
- **Conversation.** A two-pane GUI. The left pane is the orchestrator. The right pane lists workers by thread. Content comes from host session logs, refreshed per message (about 1 s), not per token. `hc read` plain text is the fallback. The input box sends to the mailbox. When the owner must authorize, the App opens the orchestrator Herdr pane. There is one conversation UI only.
- **Display rule.** Show 100% of what the owner cares about, not the whole process. Each worker thread shows "recently doing" and its plan at the top.
- **Rendering.** Per-host adapters convert to one message format (text, thinking, tool call, image, code change). Reading logic comes from `src/effects/review/review-collect.ts`, which already reads the 4 hosts' logs. Render with NSH `TextView`, `Image` and nsh-dev-ui (`Thinking`, `ToolCall`, `TraceView`, `StatusPill`, `AgentRunTimeline`). Display and review evidence share parsers and keep separate validation standards.

## Pages and cards

- **Cards.** The host renders nsh-dev-ui from rh data; the agent gives data only. `rh ask` uses `DecisionPrompt`, authorization uses `PermissionGate`, plans use `PlanReview`, changes use `InlineTextDiff`, pages use `ArtifactCard`. The card data format lives in `src/core`. The CLI renders it as text.
- **Pages.** A Claude host with an Artifacts tool uses native Artifacts; other hosts use `rh page`. Every page is stored through `rh page` in `.repo-harness/artifacts/`, which git ignores. `rh page publish` commits a page to `docs/artifacts/` through a PR and registers path ownership. The shell uses CSP. Each version is at most 512 KiB; at most 50 versions.

## Shared modules

- **Runtime descriptor table.** Per host: session-log place and format, restart cap, model field, authorization confirm key, review eligibility and wake method. It merges constants from `review-runtimes.ts`, `antigravity-transcript.ts`, seat reset and `host-adapter.ts`.
- **Session-log reading.** Extracted from `review-collect.ts`.
- **One state snapshot, many views.** BBS, `rh board context`, the home board and `rh mail match` project from it.
- **Delivery function.** Relaying owner words, `rh ask` answers and `[rh-wake]` share one function: verify the source, `hc send`, log.
- **Card data format.**
- **Not extracted.** Herdr wraps only the commands in use. Code with one caller stays where it is.

## Delivery batches

| Batch | Content | Acceptance |
|---|---|---|
| A0 | Host capability table; four native wakes in the real seat sandbox (Channel enablement, Pi extension load, agy shared-server lifecycle and version); agy tool and hook process ownership; `hc get` shows `working` during a native wake; mailbox service reach in each sandbox; Channel in normal permission mode | What each host really supports |
| A1 | ADR and this PRD's contracts (includes the ADR-0005 revision, topology, caller rights, slot lease); mailbox service, SQLite, four ids, assignment | Redispatch isolation, idempotency, persistence |
| A2 | MCP tools, `rh mail` CLI, wake adapters, ACK, inbox hook (moves the agy soft-watermark advisory); mail client per host; `rh mail` and `rh ask` in agy allowlists | Communication: all four CLIs receive, handle, report and recover reliably. Wake: each host records native, Herdr fallback or unavailable, with a reason; no silent switch |
| A3 | Asynchronous `rh ask`, question cards, crash recovery of the three state layers | Scheduling does not block; no repeated action |
| B1 | Supervisor scheduling part; existing watcher composition moved whole; one-PR cutover of seat reports from `hc send` to the mailbox | Per-parent state isolation |
| B2 | BBS, Desktop home board, context delta, orchestrator restart | Multi-repository overview; recoverable delta |
| C1 | Judgment card, deterministic tools, gatekeeper cosign, standalone intake rules | Every current decision constraint holds |
| C2 | Remove the resident advisor in one go: timer, configuration, reserved quota, skill, docs and routes | A full batch runs with no advisor |
| D | Two-pane conversation; OAR replacement; pages and cards | Each part has its own acceptance and release |

### A0 delivers a measured matrix

Each cell records native, Herdr fallback or unavailable, with a reason. A0 reuses the owner's MCP mailbox probe package and replaces its simplified conditions step by step. A0 answers host capability and run boundaries only; it does not change the board.

| Check | Claude | Codex | Pi | agy |
|---|---|---|---|---|
| Native wake in a plain interactive CLI | Pass | Pass | Pass | Pass (shared mode) |
| Real rh seat launch | Open | Open | Open | Open |
| Reach the Supervisor from inside the seat sandbox | Open | Open | Open | Open |
| MCP tool isolation | Open | Open | Open | Open |
| Process and sandbox ownership of tools and hooks | Open | Open | Open | Open |
| Native wake triggers the inbox hook | Open | Open | Open | Open |
| Busy state is correct during the turn | Open | Open | Open | Open |
| Back-to-back messages start no second turn | Open | Open | Open | Open |
| Unattended cold start | Open | Open | Open | Open |
| Mail resumes after session replacement | Open | Open | Open | Open |

### Batch A acceptance list

- Claude CLI and Codex App send and receive both ways.
- Codex CLI and Claude App send and receive both ways (Claude App receipt is the unread reminder).
- The four CLIs in Herdr (includes the orchestrator) read and handle mail while idle and with no typed input. Each host records its wake as native, Herdr fallback or unavailable, with a reason.
- After redispatch, the old session gets no new assignment.
- One message submitted twice is handled once; no business action repeats.
- An orchestrator that crashes after reading and before finishing resumes after restart.
- A multi-issue bundle sends and receives correctly.
- An ordinary message cannot carry owner authority.
- While one worker waits for an answer, other workers keep working.
- During an agy native wake, tools and hooks stay in that seat's sandbox with that seat's variables.
- During a native-wake turn, closeout and reap do not close the running seat, and the writer count includes it.
- A question card cannot answer a question about I1, I2, wider scope, release or deployment.

### Cutover

A1 to A3 deliver only the mailbox and wake modules, proved by integration tests and the A0 scripts. The board production path does not use the new mailbox in batch A. There is no dual write of old and new paths (`CLAUDE.md`: no dual authorities). B1 moves seat reports from `hc send` to the mailbox in one PR and keeps only the `[rh-wake]` fallback.

### Risk tier

Per [Review by risk](../reference-configs/agentic-development-flow.md#review-by-risk). Changes to the confirmation flow or the authority path (`rh owner approve`, development Channel confirmation) are High and need owner approval of the exact change. Changes under `src/core/security/**` (sandbox allowlist) or `src/effects/board/closeout.ts` (busy check) are High.

## Open checks

1. Can Channel run unattended in normal permission mode? During the research preview the development flag needs a person to confirm.
2. Can seats reach the mailbox service under macOS Seatbelt, Linux bwrap and Codex `workspace-write`?
3. Claude App cross-host wake: an external MCP call to `SendMessage` is held.
4. Do the Pi extension and the agy shared server wake in the real seat sandbox? Which process and sandbox own agy tools and hooks in shared mode? The spike used two agy versions (1.6.0 and 1.6.1).
5. Does the pane `hc` state change to `working` during a `codex queue` or `agy --server -i` wake?
6. Do hosts write session logs during a turn or only at its end? This sets the refresh grain of the two-pane view.
7. Can the actual-model proof cover all 4 hosts?
8. GitHub API use of the multi-repository home board.

## Rejected options

- **GitHub issues as the BBS.** The repository is public, so a comment cannot be an owner instruction. Every seat would need wider GitHub write permission. There is no delivery state or read cursor. API quota and noise are also problems.
- **Resident advisor.** Replaced by an on-demand gatekeeper.
- **A new orchestrator session on every wake.** It loses conversation continuity.
- **Desktop embeds the Herdr terminal.** The owner needs only the output; a two-pane GUI is enough.
- **Wake through plain MCP notifications.** Two spikes show no wake.
- **Desktop input through `hc send` into a pane.** The text lands in an `<hc>` envelope, so it is only an ordinary message, and it can be mistaken for the owner's own words.
- **Every seat writes one SQLite file.** Privilege overreach and lock contention.
- **Automatic routing by similarity.** It misroutes; "do not do it like #123" goes to #123.
- **Blocking Ask for the orchestrator.** One open question stops the whole repository's schedule.
- **`hc send` for daily wakes.** All four CLIs have a native wake; `hc send` stays as fallback only.
- **Generic `mcp` tool for workers.** It exposes every third-party MCP server on the machine.
- **Resend on timeout.** A slow model service gets two wakes in one session.

## Review history

| Round | Reviewer | Result |
|---|---|---|
| V1 | GPT | 10 points taken; three reversed earlier choices with owner approval |
| V1 | Gemini | 15 points taken |
| V2 | GPT | All taken; led to V3 |
| V3 | Gemini | 8 points taken (agy sandbox, MCP scope, busy lease, topology, restart watermark, retry, card limit, cutover) |
| V3 | GPT | Approved as the baseline; 4 P1 points and 3 code-fact fixes taken; A2 acceptance split |
| Spikes | Owner | Three wake spikes on 12-19; results in the wake table |

The byok-bot group research and the full "GitHub as BBS" comparison live in the V2 plan document.
