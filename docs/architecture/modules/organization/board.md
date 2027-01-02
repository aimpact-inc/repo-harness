# organization/board 架構文檔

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
