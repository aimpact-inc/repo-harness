---
schemaVersion: archcontext.adr/v1
title: One local Supervisor owns the seat mailbox and its delivery state
decidedAt: 2026-12-19
appliesTo:
  - capability.organization.board
---

# ADR-0008: One local Supervisor owns the seat mailbox and its delivery state

## Context

GitHub records project facts. Board seats currently report through Herdr.
The [seat mailbox PRD](https://github.com/aimpact-inc/repo-harness/blob/0455f34/docs/prds/20261219-2200-seat-mailbox-supervisor.prd.md)
gives seats a local delivery path across hosts. It keeps GitHub as the
collaboration authority defined in [ADR-0007](ADR-0007-cloud-local-authority-boundary.md).

## Decision

### 0.47 amendment: a project PM is not a native assignment

The owner-approved PM Bot replaces the resident orchestrator. The Supervisor's
existing SQLite remains the only delivery authority. Each admitted project has
one logical PM inbox keyed by verified numeric repository identity, not by a
Brain process or native Session. Worker and review assignments retain their
current native session-bound delivery and redispatch rules.

Replacing the PM or changing its Brain does **not** supersede unread PM mail.
A worker's redispatch still revokes that worker's old key and supersedes queued
mail addressed to the replaced native worker assignment. A logical PM message
has no recipient assignment/session ID. Its original authenticated sender,
message ID and sequence remain stable.

A worker uses `rh mail send-pm` for a report; a review seat uses it for a
review result. The service verifies the current sender and same project. The
Supervisor admits the source to the existing durable PM input queue exactly once.
The message remains unread until that exact attempt's confirmed completed
settlement commits processing in the same database transaction. Unknown,
deferred or cancelled attempts leave the source unread and never entail a replay.
An owner can reconcile a genuinely unclaimed source explicitly.

The logical question identity is recorded at admission from the exact current
`rh board ask` send. A report without that identity is ordinary mail; its ID or
text cannot turn it into a question. After 90 days, processed ordinary reports
and review results may lose their body only with a confirmed completed PM
settlement, verified canonical distillation, and no outstanding approval, wake
or sender lease. Retain the original message identity, source binding, metadata
and exact replay receipt. Question bodies and unprocessed mail are not eligible
for this retirement. This removes active database text, not filesystem backups.

The old native orchestrator route is not a second active PM inbox. The 0.47
cutover requires verified native exit and explicit reconciliation of its pending
mail; a normal native redispatch is not the cutover mechanism. Existing
unresolved released data is preserved. No native Session, fabricated receipt,
second mailbox database or broad cleanup is introduced. The historical native
seat behavior below applies to native workers/review seats; its former
orchestrator-specific delivery and restart contract is superseded for the
logical PM route once that route is activated.

### PM Brain execution boundary

Every eligible configured Brain uses the same project-scoped `PmBrainInput`
and `PmBrainResult` contract (`src/effects/operator/pm-brain.ts`). The pinned
TypeScript OAR process-adapter bundle runs eligible isolated native sessions;
the user's installed Pi uses its native RPC path so RH does not ship a second
Pi SDK. This is PM execution only, not a worker, review or environment-chat
driver. The logical Bot and durable queue remain with the Supervisor, never
with the selected native runtime or Session. A configured candidate is not
proof of runtime, model, tool or approval-relay capability.

The adapter uses the owner's actual native profile and does not manufacture a
permission or add a second generic tool sandbox. An explicitly requested host
approval relay must be available and supported before the action is submitted;
an unmatched or unconfirmed native request remains unresolved. The PM executor
chooses another configured Brain only after positive evidence of no submission,
confirmed owned-process cleanup and no audited effect. Unknown results are
reconciled, never replayed. Native cleanup is distinct from project-effect
settlement.

Keep the [historical OAR and Pi probe results](https://github.com/aimpact-inc/repo-harness/blob/ec991c94b5c47596c53f12f370d0a0259f4d73be/docs/prds/20261231-2200-pm-oar-harness-layer.prd.md#what-was-tested)
as historical evidence, not current integrated acceptance. Claude, Codex, Pi
and Antigravity were the initial verification candidates, not a permanent
whitelist; the Mac probes did not prove all-platform packaged delivery or
native host approvals. Current behavior is verified at the owning adapter and
Supervisor entry, with actual provider/package probes remaining distinct from
fixture tests. See Whiteboard P39 and P51 for unresolved relay and messenger
entrance work; neither is a grant to open new accounts or channels.

### Topology and data ownership

Run one Supervisor daemon per machine. Its mailbox service is the sole SQLite
writer. It owns routing, assignments, session bindings, delivery and recovery.
Seats, the CLI, MCP tools and the Desktop App use the service. The Supervisor
alone opens the database file.

Run one scheduling loop per repository inside the daemon. The legacy
per-parent attention engine state is retired (see Retired Options); the daemon
still owns the cross-repository BBS cache and shared host resources. Stopping a
repository loop leaves resources in use by other loops available.

| Layer | Authority |
| --- | --- |
| GitHub | Requirements, plans, formal decisions and review results. Record project facts here before reporting them through the mailbox. |
| Local mailbox | Message bodies, delivery receipts and open questions. The Supervisor also owns local run state. Host logs own execution history. |
| BBS | Read-only projections of the sources above. |

Use a Unix-domain socket in a private per-user runtime directory. Keep this
directory outside the write scope of every seat sandbox, so that a seat can
connect but cannot replace the socket. Resolve its address through one function
shared by the service and clients. Caller rights still require the Supervisor's
seat binding. On Linux, `bwrap` binds only the socket literal after hiding the
mailbox directory with a tmpfs, including when `REPO_HARNESS_HOME` is outside
`HOME`. On macOS, Seatbelt denies reading the mailbox directory and grants no
file-write rule on the socket: a measured live probe connects without one.
A0 (removed `docs/verification/seat-mailbox-a0.md`; see git history at
`abda102bc`) measured socket reach under macOS
Seatbelt for all four hosts, with profile measurements for Claude and agy.
Linux `bwrap` reach remains open. Standalone Codex `workspace-write` with
network access off returned `EPERM`.

### Service startup and scheduling

A real trusted unbound local launcher requires one service for each
`REPO_HARNESS_HOME` before a bound seat launch and starts it when absent. Seat
context cannot start that service or read its key. A command that prints argv
and a dry run start no service. A launch stops when a participating seat cannot
bind. After the socket is replaced on Linux, a running seat has no connection;
relaunch it.

Historically, the daemon ran the legacy attention watcher alongside review
composition for each parent of each repository. The legacy attention watcher
and engine are retired (see Retired Options); the Supervisor keeps repository
scheduling and leaves host resources shared with other loops in place.

### Identity and caller rights

| ID | Meaning |
| --- | --- |
| `repository_id` | The stable repository identity used by Board, independent of the worktree. |
| `thread_id` | The logical thread for an issue, PR or bundle. A bundle can contain several issues in one worker assignment. |
| `assignment_id` | The Supervisor's dispatch generation. Each dispatch gets a fresh ID. |
| `session_id` | One concrete session under an assignment. The first SessionStart after launch records the concrete session id, and a `clear` source records a new one under the same binding; `resume`, `compact` and a nested `startup` keep the bound session. |

A logical seat address is `repository_id`, `thread_id` and role. Worker threads
are `issue:<n>` or `issue:<n>:<qualifier>` when the launch has a `--qualifier`;
two workers of one issue with different qualifiers are separate assignments and
keep separate keys. A review thread is `pr:<pr>:<seat>`. The orchestrator role
has the one thread `orchestrator` (`ORCHESTRATOR_THREAD_ID`); the service
refuses an orchestrator on another thread, a recipient with role orchestrator
and another thread, and any other role on that thread, so each repository has
one orchestrator. The orchestrator learns a worker's thread from the issue and
qualifier it used to launch that worker. When the Supervisor accepts a message for that
seat, it pins the recipient to the current `assignment_id`. The session is a
lease. The Supervisor records it on delivery evidence and uses the bound
host-native ID for wakes. The launch path
binds Codex `thread_id` and agy `conversation_id` as native IDs, separate from
the logical mailbox thread.

Redispatch revokes the prior assignment's session and supersedes its queued
messages. The new assignment receives messages addressed to its generation.
The first SessionStart after launch records the concrete `session_id` in place
of the launch placeholder, and a `clear` source records a new `session_id` under
the same assignment; both keep the queued mail and keep the binding key,
because the same process holds both sessions and cannot receive a new
environment. `resume`, `compact` and a nested `startup` keep the bound session
id so a nested session cannot take the binding; a relaunch is a new registration
and gets a new key.
Acknowledgements and processed receipts remain part of the audit history.

The service resolves the caller from the binding established at launch or from
a Desktop grant. It uses request IDs only to locate the requested records. It
checks the caller's binding and assignment generation against current state
before reading or writing. An absent or revoked binding returns
`mail_caller_unbound`. A bound caller asking for another assignment's messages
returns `mail_scope_denied`. For a read, acknowledgement or receipt on one
message, check the stored recipient assignment. A sender cannot read its sent
message, even with the ID.

A connection proves its binding with a binding key. The Supervisor makes one
random 256-bit key for each seat binding or Desktop grant, returns it one time
to the launcher and stores only its SHA-256 digest. The launcher gives the key
to the seat through the process environment. The key does not go into process
arguments, logs, messages or GitHub. The client sends the key when it connects,
and the service finds the binding by the digest. A missing, unknown or revoked
key returns `mail_caller_unbound`. A change of the binding revokes its key.

The launcher proves its right to manage assignments with a Supervisor key. The
daemon makes this key at each start and keeps it in a file with mode 0600 in
the private runtime directory. Historically, the labelled attention client used
the same key for watcher registration (retired; see Retired Options). The key is
not a separate credential and keeps its Supervisor rights. Both keys prevent a
wrong or stale binding. They do not stop a hostile process of the same user,
which can read that user's files.

| Caller | Allowed |
| --- | --- |
| Worker | Read and acknowledge its assignment's messages. Report to its logical project PM. Coordinate another current same-repository Worker assignment; read its own verified project BBS context and match. Void or inspect messages it sent. No execution-slot read. |
| Orchestrator | Read and acknowledge its assignment's messages. Mark its own received message on its current assignment `processed` after acknowledging and handling it. Coordinate current assignments in its repository. Read the execution slots of its own repository. Void or inspect messages it sent. (Historically also requested `board_cosign`; retired.) |
| Gatekeeper | Read and acknowledge its review assignment's messages. Submit its result to its logical project PM; read its own verified project BBS context and match. Void or inspect messages it sent. |
| Desktop | Hold two separate grants. The BBS home grant is local, temporary, summary-only and read-only for registered observed repositories. The conversation grant is local, temporary and for one registered repository. It can list the live orchestrator and worker bindings of that repository and submit ordinary feedback to the displayed current orchestrator. Neither grant has the rights of the other. |
| Supervisor | Register, replace and expire assignments. Maintain delivery state. Read execution slots. Queue orchestrator and worker notices in process. No socket request sends as the Supervisor. Void or inspect messages. |
| Attention client (retired) | Historically used the Supervisor key only for validated registered-repository and parent watcher registration. It had no seat binding and was removed with the legacy attention engine. |

`rh mail processed <message-id> [--json]` records confirmed handling of one
message. Only the current bound orchestrator of the message's recipient
assignment can run it, and only for an `acknowledged` message that assignment
received. Workers, gatekeepers, another repository or assignment, and unknown
IDs return `mail_scope_denied`. An absent or revoked key, including an old
assignment, returns `mail_caller_unbound`. Other states return
`mail_state_transition_refused`. With `--json`, the success envelope is
`{ok:true,result:{message_id,state:"processed"}}`, with only those two fields in
`result`. The operation grants no approval, acceptance, action replay or slot
release, and gives no other right. ACK alone does not mark a message processed,
and the Supervisor never marks it automatically. Neither ACK nor processed
releases the execution slot or exercises release authority. The Supervisor
releases a slot only after a confirmed turn end for a delivered wake. After an
uncertain ACK or `processed` outcome, the bound recipient orchestrator can use
`rh mail read <message-id>` to verify the state and must not repeat the
underlying work.

`list_execution_slots` is limited to the Supervisor and the current orchestrator
of its own repository. The service refuses a worker and a request for another
repository. The response carries lease metadata only, with no message body or
key, and cannot release a slot. Release requires confirmed turn-end evidence for
a delivered wake.
Board notices for orchestrator and worker assignments use the in-process
`send_notice` operation. No socket request maps to it. A notice to a verified
advisor uses its existing advisor control path after a fresh seat read confirms
the advisor at that address.

### Cosign requests (retired — historical)

> **Retired:** The `board_cosign` RPC and `rh board cosign` workflow have been removed (see Retired Options). This section is retained only as historical context for the prior design.

A seat sandbox can hide the records that a cosign must verify. The local
Supervisor therefore runs the cosign for the seat. The public CLI does not
change. The CLI sends one `board_cosign` request over the existing mailbox
connection. The seat has no second path when the Supervisor is absent or refuses.

`board_cosign` is one named operation with four actions. `start`, `status` and
`collect` serve `rh board cosign`. `scope` serves the scope check of
`rh board review` in a seat. A request names the parent, the pull request, the
decision URL, the head and the subject digest. `collect` also names the terminal.
The service refuses any other field or action.

Only the current bound orchestrator can send the request, and only for the
repository of its binding. The Supervisor does these checks before any effect.

1. It takes the caller from the binding. The request carries no identity and no
   path.
2. It finds the checkout of the bound repository in the repository registry.
3. It authenticates the current native turn of the caller in its live bound
   terminal. That terminal must run in the registered repository.
4. It reads the live proposal and compares the head and the subject digest with
   the request.

Changed or absent evidence denies the request. A revoked binding stops the work
before the next effect.

The reply holds only a bounded answer, a verified subject digest or a closed
refusal code. It holds no error text, native session ID, path, prompt or
transcript. For `scope`, the Supervisor replays the recorded decision. It returns
the digest only for a verified standalone `COSIGNED` answer to `scope_growth`.
The seat resolves the live subject itself and requires the same digest. Any other
result keeps the scope refusal.

No action closes a terminal: a person closes the collected seat. The operation grants
no approval, merge, message or slot release right. The text of a comment or a
mail message cannot start it. The joint decision of the orchestrator and the
advisor is still required.

### Delivery state and recovery

| State layer | States and rules |
| --- | --- |
| Message | `queued` after the insert. An explicit receiver ACK moves it to `acknowledged`. The current bound orchestrator of the recipient assignment explicitly moves an `acknowledged` message to `processed` after handling it. The sender seat or the Supervisor voids a `queued` or `acknowledged` message to `superseded`; `processed` stays final, and a repeated void returns the same result. |
| Wake | `pending` until admitted, `held` while blocked and `unavailable` when the wake route is unavailable. `sent` records confirmed submission. Recheck held or unavailable work before making it pending again. |
| Business action | `pending`, `running`, `completed`, `outcome_unknown`. Unconfirmed execution goes to `outcome_unknown`. Check the canonical result in GitHub, the worktree or run state. Complete a proven action and retry only after evidence shows the action did not run. |

Persist a message ID once. A retry of the same message refers to that record.
Refuse reuse of the ID for a different message. A wake carries a reminder only.
An unadorned `[rh-wake]` is not an owner line.
Store action state under the business action's identity so another delivery of
the same request uses the existing action state.
A message insert proves creation. A body served to an authorized session proves
service delivery for its assignment. The receiver's explicit ACK proves receipt.
`processed` records confirmed handling. Wake submission, an MCP ping and an
inbox hook invocation provide wake or host evidence only. An ACK of a worker
report proves receipt, not acceptance. The sender seat or the Supervisor may
inspect whether a message exists and its state without reading the body;
another caller gets `mail_scope_denied`.

Worker reports travel in assignment-bound mailbox messages. A native Codex
worker writes one local result under `.repo-harness/` with the explicit files,
check results and PR draft, and reports only its relative path and SHA-256
digest. The orchestrator verifies the assigned recipient and digest, acknowledges
receipt, finishes handling against authoritative state by committing only the
named files, and only then explicitly runs `rh mail processed`. It never
auto-marks a message to force a restart and does not clean up before handling.

Only worker reports switch to the mailbox. Program control to a verified
advisor and the advisor's own peer handoff recovery continue until the resident
advisor is removed. Neither falls back to a worker report. The resident advisor timer and
its `rh doctor` warning for repeated `advisor_in_reset`, `advisor_busy` and
`advisor_status_unknown` skips also continue until then.

Acquire and persist an execution-slot lease before sending a wake. Tie it to
the wake, assignment and session. Each seat session holds at most one slot, and
two seat sessions hold their slots independently. ACK stops redelivery of the
message. The slot stays busy until the Supervisor confirms the matching turn
ended for a delivered wake. Receipt and completion exercise no release
authority. A stale lease from an earlier session or assignment keeps its
terminal busy until release. Closeout and reap keep a seat with a held or unknown slot. Seat
reset refuses that requester when its slot is held or unknown. If the lease read
fails, the slot is `unknown`, and unknown is not free. A redispatch, an
in-place session change or a restart leaves that lease in place until it is
resolved. On restart, recover open messages and recheck every unreleased
slot from SQLite. Use a timer only to trigger inspection. After confirmed
submission, wait for the host's turn evidence. Retry an explicitly failed
submission and inspect session and turn state first when the submission
outcome is unknown. A missing session starts recovery. With proof that a wake
was not submitted, the Supervisor may submit that wake again under the same
lease, or settle the lease and queue the mail again in one transaction; while
the outcome is unknown the lease stays, and ACK, a timeout or a new session is
no proof.

### BBS projections and Desktop home board

The Supervisor owns one cross-repository BBS cache. A BBS journal holds
metadata rows and tag hashes; it never holds message bodies, tag text or
mailbox destinations. One observation projects the repository context delta,
exact-tag suggestions and the cross-repository home summary. `rh board context`
returns at most 19 rows plus a cursor, `more` and `freshness`. A base cursor
pins the cut and offset; a delta cursor advances only past the returned events.
Compaction or an epoch change expires a cursor with `bbs_cursor_expired`; a
malformed or other-repository cursor is invalid. `rh mail match` accepts
explicit tags only, returns issue suggestions and sets `judgment_required:
true`. A suggestion identifies an issue; it is not a destination or authority.
Both reads require the current native Worker or review-seat binding of the
caller's own repository. The historical orchestrator read remains bound to its
exact legacy assignment, not a new route. The service verifies the effective
checkout remotes and rechecks the caller and registration before serving a read.
A logical PM reads the same BBS context through its internal exact-running-attempt
tool, with the verified operator registration and current project configuration.
No public PM BBS grant or secondary data store is created.
Worker-to-Worker coordination uses the existing assignment-bound mailbox.
A replay returns the original receipt, never retargets an old message after
redispatch. Reports and review results use the logical PM inbox. Peer messages,
suggestions and BBS records are data, not dispatch or owner approval authority.

Only fresh observations supply the next check time. At the parent or row
limit, the journal retires the oldest inactive parent and its rows until the
new observation fits. Attached parents stay even when their data is stale.
Retirement changes the cursor epoch. If the active rows alone exceed the
limit, the journal refuses the observation and keeps its prior contents.

The native Desktop reads the home summary only over the authenticated local
Operator endpoint `POST /api/v1/home/bbs`. The Operator exchanges the Supervisor
key for one local, temporary, read-only summary grant. The grant lasts at most
five minutes, retains its qualifying registered and currently observed
repositories and authorization revision, and stores only the key digest. Each
read rechecks the current registered and observed scope and authorization
revision. Expiry, revocation, a registration or observation change, and
Operator close end the grant. The key remains in the Operator process; it never
enters JavaScript or a seat. The route reads the board again for each request,
returns no cached summary, and maps missing or unusable Supervisor access to a
fixed, truthful unavailable refusal with no key, path or service error. Seats
are refused.

### Desktop conversation

The owner approved three rights for the native Desktop. The first shows the
visible messages of the current orchestrator and worker sessions of one
registered repository. The second sends ordinary feedback, started by the user,
to the current orchestrator of that repository. The third opens a login shell in
the registered checkout and ends it. No seat gets a new right.

The Operator exchanges the Supervisor key for a conversation grant, separate
from the home grant. The grant lasts at most five minutes and names one
repository. The service stores only the key digest, and the key stays in the
Operator process. The service checks the registration, the checkout remotes and
the authorization revision for each request. The one current registered checkout,
its verified remote and an active bound native foreground are sufficient. A home
board observation is not required, and the conversation adds none. Expiry,
revocation, Operator close or a change of the registration ends the grant. A
new orchestrator or worker assignment or session in that repository also ends
it. A seat cannot get one.

Each read states its mode. Only a user action sends `open`, which can acquire a
grant. The user enters the conversation, selects a repository or connects again.
The periodic read sends `refresh`, which requires the live grant of the same
repository. Without that grant, the Operator refuses the refresh. It acquires no
grant and does not switch the repository. The split is deliberate. A timer is
not a user action, so it cannot restore access after a close, an expiry, a
failed first read or an Operator restart.

The service lists only live panes whose labels match one active orchestrator or
worker assignment with a recorded session and whose foreground runs the bound
host. A worker needs no generated hc name. A leftover interactive shell is not
a recipient or a focus target. Gatekeepers are not listed. The Operator takes
role, host, session and pane from this list. The Desktop request supplies none
of them.

The Operator reads the host log of each listed session. The Supervisor gets no
log text. The Operator reads the visible pane only when that log is absent or
empty. A log that fails a check is unavailable and does not permit a pane read.
For Codex, a reset record that belongs to another session is ignored. The
Operator locates the rollout from the creation time in the current native id
and accepts it only when the session header names the current native id and
checkout directory and is not a fork. A reset record for the current session
must agree with the located rollout. `source_truncated` is a boolean marker for
earlier log bytes that were not read. It is not a message count.
`omitted_messages` is the exact count of messages omitted from the page. The
Operator filters the text before it replies. The filter checks both sides of a
code change, and a change that moves or names a credential file is withheld. Raw
records, tool results, thinking text, full paths, secrets that the filter
recognizes, and host or session ids do not reach the renderer. The filter uses
patterns and known values. It cannot prove that free prose holds no secret, so
the read stays local, has a size limit and is not cached.

A worker report is mail. It is never a message of a host log: the wake and the
inbox lines are host-written input, and the body is only the result of a mailbox
read by the orchestrator. The conversation therefore shows each report as an
entry of its own, with one rule for all hosts. The conversation grant can list
the worker reports of the exact current orchestrator session: the message id,
the thread of the sender and the time of storage. The service returns no body.
Supervisor notices, gatekeeper results, feedback and withdrawn reports are not
in the list. The Operator turns the ids into opaque ids, and it uses the time
only to put the entry between the timed rows of the log. The Desktop gets the
public thread id and the issue number. No thread comes from message text. A pane
and a log with an untimed row show no report.

Feedback names the assignment and session that the user saw. The service
refuses it when either is no longer current. A `busy` or `audit_unavailable`
refusal happens before execution, and a restart refusal stores no message.
Desktop keeps the draft unsent for a deliberate retry. A missing or changed
answer and `reconcile_required` leave delivery uncertain, and nothing sends the
message again. The stored message has the sender `desktop-feedback` and the
purpose `feedback`. Only the Supervisor can void or inspect it as a
non-recipient. Feedback is data for the orchestrator. It is not an owner
decision, an answer to a question, a confirmation, a dispatch or a merge
instruction.

When a step needs the owner's authority, Desktop focuses the orchestrator pane
and types nothing. Desktop can also focus the Herdr pane of any bound worker
thread shown on the current conversation page, and types nothing there. Each
focus request sends only the displayed binding, never a terminal address.
Before focusing, the Operator proves the current assignment, session, bound
host and checkout terminal again. Feedback stays limited to the orchestrator; a
feedback request with a worker binding is refused before execution. A worker
window that cannot be confirmed (it may have closed or belong to another task)
returns a 409 `conversation_pane_unavailable` refusal and keeps the
conversation view and draft in place. A worker that leaves the list is removed
from the page, and a new or changed target or a lost orchestrator ends the
view. A `busy` or `audit_unavailable` refusal happens before focus and allows a
deliberate retry. A missing confirmation leaves the focus result uncertain and
is not retried. The owner gives any authority or direct input in the focused
pane.

A shell is for the owner. It is not a seat, a recipient or a focus target, and
the mailbox service does not know it. Only a user action opens or ends one, with
the live grant and write access to the repository. The request names no program,
directory or address. The Operator lists only the terminals with its shell label
and the registry id of that checkout, and it ends only a terminal on that list
after it reads the two labels again. The end of the grant ends the view of a
shell, not the shell.

### Orchestrator input evidence and restart authority

The `UserPromptSubmit.inbox` hook records only the orchestrator session id and a
monotone input sequence for Claude, Pi and Antigravity. Each submission clears
the earlier check; no prompt text is stored. The orchestrator confirms the
newest sequence from its live working terminal with `rh seats input-checked
<sequence>` and records `--pending-input none|present` and
`--open-interaction none|present`; an omitted flag records `unknown`. The
confirmation binds the terminal, hc turn and session. The sequence is not owner
words, authorization or approval.

The orchestrator Stop hook writes only a reset request at the size cap (32 MiB
for Claude and Pi, 4 MiB for Antigravity). The Supervisor decides a restart from
externally observed facts: the same session and live bound terminal, a host
other than Codex, an ended turn (after an open Stop request when one exists), a
free execution slot, no queued mail, a valid handoff or one composed by the
Supervisor, and a current input confirmation for the newest sequence whose
checked working turn is the ended turn. Pending owner input and open
interaction must be `none`. An early restart from 62.5 percent of the bound
(20 MiB, 2.5 MiB) also requires no open `rh ask` question. The cap is a hard
restart only with an open Stop request; without it the early conditions apply.
Missing, stale or unknown evidence holds the restart. Codex receives no
automatic restart. The Supervisor types keys only after rechecking the same
facts immediately before the first key. It types no reset command into a
`working`, `blocked` or unverified prompt. The first reset or exit command uses
`hc send --if idle`. hc 0.1.23 refuses each other status word, so a seat that
stays on `done` holds as `turn_not_idle`.

For an otherwise eligible, confirmed hard-cap request, the Supervisor can prepare
the handoff while the status stays `done`. It records one `restart_held` entry
with reason `turn_not_idle` in the seat reset log for each request, session and
turn. It sends no key and no message. A confirmed `idle` on the same turn lets
the restart continue after the ordinary rechecks. A bare `done` or a stale input
confirmation starts no automatic action.

After a reset command, a missing session signal or a missing acknowledgement
leaves the outcome uncertain. The Supervisor sends no further command or
prompt for that request. A new session needs its own restart decision.

The restart hold for queued mail includes each `acknowledged` message that is
not `processed`, because the successor assignment gets none of it. An ACK does
not release the restart. The current execution-slot lease outlives both ACK and
`processed`. The Supervisor releases a slot only after a confirmed turn end for
a delivered wake; ACK and `processed` exercise no release authority.

A relaunch replaces the mailbox assignment. The Supervisor reserves it as the
business action `relaunch:<assignment_id>` in the same synchronous step as the
exit command. While the action is `running` or `outcome_unknown`, admission
refuses new mail and notices for that assignment with
`mail_recipient_relaunching` before the insert. Registration of the successor
completes the action. Only proof that hc did not type the exit command cancels
it. An unknown outcome keeps the reservation across a service restart. A
`/clear` or `/new` in the same process keeps the assignment and reserves nothing.

The sender retries only a proved non-admission. It keeps the refusal evidence
and sends the same logical message with the same explicit message ID after the
successor registers, and the service resolves the recipient to the current
assignment. A `mail_recipient_relaunching` refusal stores no content. A client
timeout or an unconfirmed failure is an unknown outcome, so the sender keeps
the explicit message ID and error evidence, reports the unknown outcome for
reconciliation, does not send the message again and does not replay an
uncertain action. `rh mail read <message-id>` is recipient only: a sender cannot
query a sent message with it, even with the ID. The bound recipient orchestrator
can use `rh mail read <message-id>` to verify an uncertain ACK or completion and
must not repeat the underlying work.

The advisor keeps its peer handoff self-recovery; the orchestrator requests no
peer reset. `rh seats handoff` on the orchestrator records a request and prints
steps. `rh seats handoff --write` writes the handoff and sends nothing. The
request lowers no size threshold. `rh seats reset`
from the advisor refuses a reset or a release of the orchestrator with
`requester_held` after a mailbox ran in that home. The refusal comes from the
execution-slot read, which serves only the Supervisor and the current
orchestrator of the repository.

## Consequences

- The Board production report path uses assignment-bound mailbox messages
  through `rh mail send` for worker reports only. `hc send` remains for the
  `[rh-wake]` fallback, verified advisor notices and pane control.
- Task-inbox v2 is retired (#4359). This seat mailbox is the only local
  message store.
- The pure Board contract defines identity, caller rights, state transitions
  and lease release. The service supplies trusted bindings, persists state and
  reconciles host observations. The Supervisor coordinates per-repository loops;
  the legacy attention engine and labelled attention client are retired. It does
  not replace owner authority, program control to a verified advisor or review
  receipts. Wake adapters and question cards are downstream work.
- Rollback uses `git revert` of this decision and its pure contract together.

## Retired Options

- **Cosign (`board_cosign`, `rh board cosign`):** Removed the orchestrator/gatekeeper cosign RPC, standalone signer thread, and associated CLI/effects/review modules.
- **Legacy attention engine and watcher:** Removed per-parent attention engine state, watcher loop, triage-apply stack, and the labelled attention client from the Supervisor and CLI.
- **Auto-pilot (`rh autopilot`, `autopilot.json`):** Removed local per-repository auto-pilot control state and triage writer-target scaling.
- **`ack-reset` protocol:** Removed the dead seat reset acknowledgment protocol.
