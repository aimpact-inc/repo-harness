# organization/board 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-organization-board" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:0d8b18cefabba0ca5254ea5fd35067db4593344686b2193c507c0d43869f2064" -->
> **狀態**:`active`
> **Capability ID**:`capability.organization.board`(kind `capability`)
> **Matched Prefixes**:`src/core/board/**`、`src/effects/board/**`、`src/cli/commands/autopilot.ts`、`src/cli/commands/board.ts`、`src/cli/commands/board/**`、`src/cli/commands/capacity.ts`、`src/cli/commands/quota.ts`、`src/cli/commands/seats-input.ts`、`src/cli/commands/seats-labels.ts`、`src/cli/commands/seats-launch.ts`、`src/cli/commands/seats-runtime.ts`、`src/cli/commands/seats.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Projects the board of one parent issue from GitHub plan data, linked pull requests and hc seat terminals, runs the attention rules on it, and owns the seat launch and quota reads that the board and the claims use.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_organization_board_a5242ad5["Board"]:::component
  p1_component_board_acceptance_gate_core_c238ce4f["Review and Merge (core)"]:::component
  p1_component_board_acceptance_gate_effects_52245c0b["Review and Merge (effects)"]:::component
  p1_component_board_assets_layer_2608d92b["Board (assets)"]:::component
  p1_component_board_attention_inbox_core_5eeef870["Attention and Inbox (core)"]:::component
  p1_component_board_attention_inbox_effects_0d10b3ca["Attention and Inbox (effects)"]:::component
  p1_component_board_board_snapshot_core_e7681297["Board Snapshot (core)"]:::component
  p1_component_board_board_snapshot_effects_6f982f90["Board Snapshot (effects)"]:::component
  p1_component_board_cli_d6117ee8["Board (cli)"]:::component
  p1_component_board_core_94e5aae2["Shared Board Contracts"]:::component
  p1_component_board_effects_c9450ac3["Shared Board Operations"]:::component
  p1_component_board_seats_dispatch_core_39b067ef["Seat Dispatch (core)"]:::component
  p1_component_board_seats_dispatch_effects_51afa0ad["Seat Dispatch (effects)"]:::component
  p1_component_board_acceptance_gate_effects_52245c0b -->|"Decide review eligibility#44; acceptance and merge order from head-bound evidence."| p1_component_board_acceptance_gate_core_c238ce4f
  p1_component_board_attention_inbox_effects_0d10b3ca -->|"Plan attention notices#44; owner decisions and watcher actions from observed state."| p1_component_board_attention_inbox_core_5eeef870
  p1_component_board_board_snapshot_effects_6f982f90 -->|"Project and validate the parent issue#44; pull requests#44; dependency state and seat observations."| p1_component_board_board_snapshot_core_e7681297
  p1_capability_organization_board_a5242ad5 -->|"Expose board#44; attention#44; seats and quota commands#44; and validate and post typed protocol comments through board post"| p1_component_board_cli_d6117ee8
  p1_component_board_cli_d6117ee8 -->|"Read shared board protocols#44; policies and attention findings"| p1_component_board_core_94e5aae2
  p1_component_board_cli_d6117ee8 -->|"Collect the board and use shared quota and provider operations"| p1_component_board_effects_c9450ac3
  p1_component_board_effects_c9450ac3 -->|"Decode provider reads and share board contracts across operations"| p1_component_board_core_94e5aae2
  p1_component_board_seats_dispatch_effects_51afa0ad -->|"Select eligible seats and construct launch instructions#44; capacity decisions and dispatch inputs."| p1_component_board_seats_dispatch_core_39b067ef
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:b3aaede53bd61ff1e59faecc78966cef3d5d86fedf7e7a70f37169303eec01dd`).
- Semantic nodes: `13`; declared relations: `8`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.board.command` | `src/cli/commands/board.ts#buildBoardCommand` | `sink.board.collect` → `src/effects/board/collect.ts#collectBoard`、`sink.board.attention` → `src/core/board/attention.ts#evaluateBoardAttention`、`sink.board.cosign` → `src/cli/commands/board/cosign.ts#registerBoardCosign` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`100–200` 個文件 / `50k–100k` 行
- 匹配前綴:`src/core/board/**`、`src/effects/board/**`、`src/cli/commands/autopilot.ts`、`src/cli/commands/board.ts`、`src/cli/commands/board/**`、`src/cli/commands/capacity.ts`、`src/cli/commands/quota.ts`、`src/cli/commands/seats-input.ts`、`src/cli/commands/seats-labels.ts`、`src/cli/commands/seats-launch.ts`、`src/cli/commands/seats-runtime.ts`、`src/cli/commands/seats.ts`
- 排除前綴:`src/effects/board/agy-review-session.ts`、`src/effects/board/antigravity-transcript.ts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `component.board.cli` — Expose board, attention, seats and quota commands, and validate and post typed protocol comments through board post
- `depends-on` → `capability.verification.acceptance-review` — Resolve model families for review selection. Use the cosign contract and replay verified decision evidence during review planning.
- `depends-on` → `capability.verification.evals-checks` — Match open CI repair issues by the marker that the CI report writes
- `depends-on` → `capability.runtime-harness.evidence-ledger` — Use shared evidence decoders and hashes for board records.
- `depends-on` → `capability.workflow-engine.execution-primitives` — Build the seat launch from the pane prefix, the hc terminal labels, the repository registry and the Git common directory. Read the Git runner, the hc pin, the repo-harness home and the secret token rules for the board. Redact review and dispatch input with the shared review input rules. Reuse private session file operations for cosign.
- `depends-on` → `component.contract-assets.fleet-role-profiles` — Read the fleet role profiles for the seat ranges, the seat sub-agents and the seats section check.
- `depends-on` → `capability.runtime-harness.global-runtime-reconciliation` — Read and change the seats section through the shared global configuration transaction, and read the package version for the codex app-server client.
- `depends-on` → `capability.runtime-harness.hook-adapters` — Project the selected skill surface for seat launch.
- `depends-on` → `capability.organization.publication` — Parse closing references and reuse the single-PR merge readiness projection
- `depends-on` → `capability.workflow-engine.workflow-state` — Read coordination worktree topology during closeout.

入向關係:

- `depends-on` ← `capability.verification.acceptance-review` — Read seat settings and Board review sources for collection and publication. Reuse the Board proposal resolver, launch format, seat session record and private worktree input checks for cosign. Ask the Supervisor through the mailbox client to verify scope growth for a seat.
- `depends-on` ← `capability.runtime-harness.architecture` — Resolve the GitHub repository for projection slice base links.
- `depends-on` ← `capability.workflow-engine.contract-assets` — Render the change hazard table in agentic-development-flow.md from the board hazard list reader.
- `depends-on` ← `capability.verification.evals-checks` — Test Board behavior through its source modules
- `depends-on` ← `component.execution-primitives.hc-client` — Implement the board host port (seat terminals by parent label and the hc version) and the attention host port (start watcher terminals with hc run, read watcher terminals, and send to and wait on seat terminals)
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Register the board, seats and quota commands. Check the declared output bounds of the BBS, judgment and cosign commands against their renderers.
- `depends-on` ← `capability.runtime-harness.hook-adapters` — Read seat reset state and record the orchestrator input sequence. Pass the bound Codex session and transcript path to the Board session store for cosign verification.
- `calls` ← `component.mcp-sidecar.primary` — Validate seat mailbox tool arguments against the mailbox contract and send each request through the mailbox client
- `depends-on` ← `capability.runtime-harness.operator` — Serve and show the board of one parent issue: decode the board and parent documents that the board observer worker reads, and evaluate the attention rules in the browser. Read the seat, quota and agent settings contracts, read quota through the core readers, and save seats through the core writer. For the home board, read the Supervisor key to get one temporary read grant, read the BBS home through the mailbox client and decode it with the board contract. For the conversation, use that key to get one separate grant for one repository, read the live seat bindings and send ordinary feedback through the mailbox client, and reuse the seat terminal checks, the orchestrator session record and the board redaction rules.
- `depends-on` ← `capability.runtime-harness.task-agent-host` — Read board blocked-turn classification and autopilot park categories for notification delivery

組件出向關係:

- `component.board.acceptance-gate-core`:
  - 無。
- `component.board.acceptance-gate-effects`:
  - `calls` → `component.board.acceptance-gate-core` — Decide review eligibility, acceptance and merge order from head-bound evidence.
- `component.board.assets-layer`:
  - 無。
- `component.board.attention-inbox-core`:
  - 無。
- `component.board.attention-inbox-effects`:
  - `calls` → `component.board.attention-inbox-core` — Plan attention notices, owner decisions and watcher actions from observed state.
- `component.board.board-snapshot-core`:
  - 無。
- `component.board.board-snapshot-effects`:
  - `calls` → `component.board.board-snapshot-core` — Project and validate the parent issue, pull requests, dependency state and seat observations.
- `component.board.cli`:
  - `calls` → `component.board.core` — Read shared board protocols, policies and attention findings
  - `calls` → `component.board.effects` — Collect the board and use shared quota and provider operations
- `component.board.core`:
  - 無。
- `component.board.effects`:
  - `calls` → `component.board.core` — Decode provider reads and share board contracts across operations
- `component.board.seats-dispatch-core`:
  - 無。
- `component.board.seats-dispatch-effects`:
  - `calls` → `component.board.seats-dispatch-core` — Select eligible seats and construct launch instructions, capacity decisions and dispatch inputs.

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.board.acceptance-gate-core` | Review and Merge (core) | `10–20` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.board.acceptance-gate-effects` | Review and Merge (effects) | `5–10` 個文件 / `1000–2000` 行 | 未宣告 |
| `component.board.assets-layer` | Board (assets) | `2–5` 個文件 / `50–100` 行 | 未宣告 |
| `component.board.attention-inbox-core` | Attention and Inbox (core) | `5–10` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.board.attention-inbox-effects` | Attention and Inbox (effects) | `10–20` 個文件 / `5000–10000` 行 | 未宣告 |
| `component.board.board-snapshot-core` | Board Snapshot (core) | `5–10` 個文件 / `500–1000` 行 | 未宣告 |
| `component.board.board-snapshot-effects` | Board Snapshot (effects) | `10–20` 個文件 / `1000–2000` 行 | 未宣告 |
| `component.board.cli` | Board (cli) | `20–50` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.board.core` | Shared Board Contracts | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |
| `component.board.effects` | Shared Board Operations | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |
| `component.board.seats-dispatch-core` | Seat Dispatch (core) | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |
| `component.board.seats-dispatch-effects` | Seat Dispatch (effects) | `20–50` 個文件 / `5000–10000` 行 | 未宣告 |

### 1.6 架構決策 (ADR)

- [Decouple issue-flow seat roles, Magpie-vs-native model catalog, sub-agent topology, and pre-dispatch bundling](../../../adr/ADR-0006-issue-flow-seat-model-decoupling.md) (`ADR-0006-issue-flow-seat-model-decoupling`)
- [GitHub is the sole collaboration authority; local task state commits one-way at explicit checkpoints](../../../adr/ADR-0007-cloud-local-authority-boundary.md) (`ADR-0007-cloud-local-authority-boundary`)
- [One local Supervisor owns the seat mailbox and its delivery state](../../../adr/ADR-0008-seat-mailbox-supervisor.md) (`ADR-0008-seat-mailbox-supervisor`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:b3aaede53bd61ff1e59faecc78966cef3d5d86fedf7e7a70f37169303eec01dd`); selectors `2/2`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_board_9b71b1c0 as Board
  participant p2_command_015216f4 as Board (cli)
  p2_board_9b71b1c0->>p2_command_015216f4: Read the parent issue#44; its linked pull requests#44; the daily run and the seat terminals
  alt Print the board or its attention findings
  p2_board_9b71b1c0->>p2_command_015216f4: Run the attention rules#59; list a rule without its input as unevaluated
    Note over p2_board_9b71b1c0: Return the board or the findings and write nothing
  else A provider read fails or returns more pages than one read holds
  p2_board_9b71b1c0->>p2_command_015216f4: Refuse the incomplete or invalid read with a typed error
    Note over p2_board_9b71b1c0: Report the error and print no partial board
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-organization-board" -->

## 3. P3:設計決策與不變量

`board-snapshot` 负责采集与投影，`seats-dispatch` 负责席位和派发，`acceptance-gate` 负责评审与合并，`attention-inbox` 负责通知与调度。每个子域在 `core` 中执行纯判定，在 `effects` 中访问外部系统。CLI 入口保留命令注册顺序和公共导出。

同一次 PR 评审使用同一页评论解析出的验收记录、处理意见和席位启动标记。读取新一页评论后重新解析。缺失、截断和无法解析的证据仍然分别判定。

`rh board supervisor` runs the Supervisor mailbox service in the foreground. A
trusted local launcher outside all seats starts it if a bound launch or a
labelled attention watcher needs it. A seat cannot start the service or read
its key. `rh mail read`, `rh mail send` and `rh mail ack` use that service.
The send command and the `mail_send` MCP tool use the A1
`ORCHESTRATOR_THREAD_ID` for the orchestrator role and refuse a caller supplied
thread for that role. `rh mail mcp` runs the mailbox MCP server. The Linux seat
sandbox binds only the mailbox socket after hiding the mailbox directory with a
tmpfs. macOS denies reading the mailbox directory and grants no file-write rule
on the socket. The mailbox key and SQLite files stay denied to the seat.
Execution-slot leases gate closeout, reap, capacity and seat reset. A stale
lease from an earlier session or assignment keeps its terminal busy until
release. A failed lease read yields `unknown` and keeps the seat. Supervisor notices for
orchestrator and worker assignments stay in process. A trusted attention client
outside seats uses the existing Supervisor key only for labelled watcher
registration.

### 3.1 Supervisor and BBS

One Supervisor process per repo-harness home owns the mailbox service and the
attention schedule (`src/effects/board/mailbox-daemon.ts#startSupervisor`). Each
repository has one queue, and each parent keeps its own window. The BBS contracts
belong to this process. They add no second scheduler, daemon or SQLite writer.

The BBS is a projection. GitHub, the mailbox and the question store stay the
sources. These rules hold:

1. **One pure projection.** `src/core/board/bbs.ts` derives the home view, the
   context page and the tag suggestions from one journal per repository. Each
   view has one strict decoder, which the CLI and the Operator use.
2. **One store.** `src/effects/board/bbs-cache.ts#openBbsCache` writes
   `bbs.json` only while the process owns the daemon lock. Restored rows are
   stale. A scoped read rechecks the registration and checkout remotes.
   Only fresh parents contribute a deadline. At the parent or row limit,
   the journal retires the oldest detached parents first. It never retires
   an attached parent. Retirement and a new registration both start a new
   epoch, so an old cursor expires.
3. **Bounded context.** `rh board context` returns at most 19 records and one line
   with an opaque cursor, so a page has at most 20 lines. `--since` continues from
   that cursor. An expired cursor is an error; the reader starts again with a
   snapshot.
4. **Exact tags only.** `rh mail match` compares the given tags with the tags of
   the issue body. It returns issue suggestions with `judgment_required`. It
   selects no recipient and sends no mail.
5. **Scope comes from the binding.** Context and match serve only the current
   orchestrator, for its own repository. A Desktop grant lasts at most five
   minutes. A change of the registry authorization or of a granted registration
   ends it (`src/effects/board/mailbox-bbs-access.ts#MailboxBbsAccess`). The home
   grant permits only the home read and its own revocation. The conversation
   grant is separate and reads no BBS view. It permits only the live orchestrator
   and worker roster of one repository
   (`src/effects/board/mailbox-conversation.ts#createConversationReader`), the
   list of worker reports to the current orchestrator session without their
   bodies, ordinary feedback to that orchestrator and its own revocation.
   Feedback carries no authority.

The mailbox service reads the BBS only through the `MailboxBbsPort` that its
starter supplies. It refuses BBS reads when no port is supplied.

### 3.2 Orchestrator input and external restart

For orchestrators on Claude, Pi and Antigravity (agy), `UserPromptSubmit.inbox`
records the session ID and a monotone input sequence without the prompt text.
Each submission clears the previous check. The orchestrator reads its own pane
and runs `rh seats input-checked <sequence>` for the newest submission during
the live `working` turn. Restart requires `--pending-input none` and
`--open-interaction none` for that turn.

`src/core/board/seats-dispatch/orchestrator-restart.ts#decideOrchestratorRestart`
is the sole restart rule. A restart requires the session to reach its size
threshold. Idle time alone never triggers a restart. Codex never restarts
automatically. A running turn, missing or stale evidence, unchecked input or a
held execution slot blocks restart.
At the hard cap with a confirmed Stop request, an otherwise eligible `done`
turn permits handoff preparation only. The Supervisor records `turn_not_idle`
and sends nothing. Once the same turn is `idle`, the shared seat reset rechecks
the live facts and uses `hc send --if idle` for the first command.

The `queued_mail` flag blocks restart while the current assignment has any
`queued` or `acknowledged` message.
`rh mail ack <message-id>` confirms receipt. After handling the message, only the
bound orchestrator that received it on that same assignment can run
`rh mail processed <message-id> [--json]` to move it from `acknowledged` to
`processed`. See `src/cli/commands/board/mail.ts#buildMailCommand` and
`src/core/board/mailbox.ts#authorizeMailboxOperation`. Neither receipt releases
the execution slot. For a delivered wake, the Supervisor releases the slot only
after it confirms the matching turn ended.

The Supervisor reserves one `relaunch:<assignment_id>` in the same step as the
exit command. An unknown exit outcome keeps the reservation across Supervisor
restarts. Successor registration completes it. The Supervisor cancels it only
if hc confirms it did not type the exit command. In-place `/clear` and `/new`
keep the assignment and need no reservation.

During a reservation, the service refuses new mail and notices with
`mail_recipient_relaunching` before storage. After the successor registers,
the sender can retry that refused message with the same explicit `--message-id`.
If the send outcome is unknown, keep the ID and error for reconciliation.
Do not resend under any ID. Only the bound recipient can use
`rh mail read <message-id>` to verify an uncertain ACK or `processed` result.
Do not repeat the work. See [ADR-0008](../../../adr/ADR-0008-seat-mailbox-supervisor.md#orchestrator-input-evidence-and-restart-authority).

### 3.3 Local cosign and review planning

`rh board post cosign-proposal` checks the target PR and its evidence before
posting a proposal. The comment starts no seat. Only a live local orchestrator
can start, collect or inspect a decision with `rh board cosign`.

The local Supervisor runs the command. The seat sends one `board_cosign` request
over its mailbox connection. `src/effects/board/mailbox-cosign.ts` defines the
request and the port. The mailbox service accepts it only from the current
orchestrator binding of the bound repository. A trusted worker finds the
registered checkout, authenticates the native caller and calls
`src/cli/commands/board/cosign.ts#runHostCosign`. That function checks the caller
and the subject digest before any effect. It takes the repository review lock for
start and collection. The reply is a bounded answer, a subject digest or a closed
refusal code. See
[ADR-0008](../../../adr/ADR-0008-seat-mailbox-supervisor.md#cosign-requests).

`src/effects/board/acceptance-gate/cosign-live.ts#readLiveCosignProposal`
checks the checkout origin against the GitHub repository name and numeric ID.
The open, non-draft PR must close or reference an item of the open parent.
Board reads the complete thread and checks the head, branch and PR body again.
`src/core/board/acceptance-gate/cosign-proposal.ts#resolveCosignProposal`
requires one proposal for this head and exact evidence URLs on the same PR.
For the proposal and each citation, Board checks the author's write
association and requires the GitHub App field. It rejects Claude Cloud
comments. All quoted text remains untrusted.

Board can pair the decision with one selected row of an unstarted first
review. The signer must meet both family checks in
[Acceptance Review](../verification/acceptance-review.md#local-cosign-evidence).
The other required rows stay in the plan. A standalone signer gets a separate
`cosign:<pr>:<seat>:<request_id>` thread and no parent label. Board keeps
the terminal visible for closeout and excludes it from review collection.

Manual and supervised review both use
`src/effects/review/cosign-scope.ts#readScopeCosign`. Only a verified
standalone `COSIGNED` result for `scope_growth` can cover unlisted high-risk
paths. The scope must name every such path, including rename sources.
In a seat, the reader asks the Supervisor to replay the decision and requires the
exact subject digest. Any other reply keeps the refusal.
Missing file, policy or linked issue evidence still blocks the review.
A decision cannot waive a review row, change merge policy or grant owner authority.

## 4. 歷史決策記錄(append-only)

## Optimization Backlog
