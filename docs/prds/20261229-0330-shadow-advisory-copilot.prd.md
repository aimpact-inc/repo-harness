# Shadow Advisory Co-pilot PRD

2026-12-29 · v1.1 Proposal

## Conclusion

Shadow Advisory Co-pilot v1.1 delivers code-anchored warnings and counterexamples from an Observer model to a running worker without waking the worker or changing mailbox routing. Code facts in this PRD are checked against `main` at `ebce39f5f`.

- **Independent SQLite tables.** The existing Supervisor SQLite database stores advisory facts in new `advisories` and `advisory_claims` tables. Advisories insert zero rows into `messages` or `wakes`. They never affect `hasUnprocessedMail` or `readBbsCounts`.
- **No `/swarm` shared blackboard.** Agents do not coordinate advisories through Swarm chat or a shared agent blackboard.
- **No `PreToolUse.edit` piggyback or derived cache files.** Advisory collection does not ride on edit hooks and writes no sidecar cache files into the worktree or temp directories.
- **Zero advisory-initiated wakes.** The Supervisor queues no wake for an advisory. Hosts pull claimed advisories only at natural step boundaries.
- **Read-only human timeline projection.** The Desktop worker conversation view displays advisory records and pre-delivery drop metrics with zero action buttons. BBS Home keeps metadata counts only.
- **Role boundary unchanged.** `MailboxSeatRole` stays `'worker' | 'orchestrator' | 'gatekeeper'`. The Supervisor submits advisories under `binding.kind === 'supervisor'`.

## Decision record

On 2026-12-29, a 3-family consultation reviewed v1.1 across Gemini Carbon, GPT-6.3 Astra (`t7tn`), and Claude Opus 5.6 (`t7tp`). The decisions below reflect verified runtime evidence from `main` and local hook logs.

| Source | Evidence or finding | Decision |
|---|---|---|
| `.ai/harness/runs/hook-events.jsonl` | Antigravity `PreInvocation` fires before each model invocation. One session recorded 54 inbox events with a 0.40 ms unbound handler median. | Piggyback advisory claims on `UserPromptSubmit.inbox` for Antigravity, excluding child conversations. |
| `src/effects/board/mailbox-service.ts:524-533` | `listInbox` reads `store.listInboxMessages` and does not acquire or check an execution-slot lease. | `claim_advisories` follows the same lease-free read boundary at step start. It never takes an execution slot. |
| `src/effects/board/mailbox-wake-dispatcher.ts:99-104` | `closeWake` releases the wake slot, clears `retry_at`, and moves the wake to `closed` after ACK. | Keep advisory delivery out of `wakes` so ACKed mail cannot collide with an unsubmitted advisory wake. |
| `src/cli/hook/host-adapter.ts:258` | Antigravity emits `UserPromptSubmit` context as `injectSteps: [{ systemMessage: { systemMessage: context } }]`. That step stays in the session as a permanent System Message. | Enforce `advisory_claims` idempotency and cap rendered output at `<= 600` UTF-8 characters per claim. |
| `src/pi/extension.ts:956` and Pi 1.11.0 | Calling `pi.sendMessage(..., { deliverAs: 'steer', triggerTurn: false })` bypasses the steering queue in Pi 1.11.0. | Stream advisories in Pi with `sendMessage(..., { deliverAs: 'steer' })` and omit `triggerTurn`. |
| `src/effects/board/seats-dispatch/orchestrator-input.ts:111-119` | `recordOrchestratorSubmit` removes `invalidPath(identity)` before `writeInputRecord` completes inside the lock. | Record as an unrelated suspected bug outside this PRD scope. Do not alter it in v1.1 slices. |

## Scope and non-goals

This PRD specifies:

- The `advisories` and `advisory_claims` SQLite contract inside the existing Supervisor mailbox store.
- Four socket operations: `submit_advisory`, `claim_advisories`, `ack_advisory`, and `conversation_advisories`.
- The trusted counterexample card renderer and its sanitization limits.
- The dual-threshold quiescent worktree snapshot scheduler and consistent collector.
- Step-boundary delivery for Antigravity, Pi, Claude, and Codex.
- The read-only Desktop worker conversation timeline projection and its metrics.
- Phase 0A and Phase 0B validation plus the blind-first Gatekeeper protocol.

This PRD explicitly excludes:

- Swarm chat or any `/swarm` shared agent blackboard.
- Global `PostToolUse` hooks.
- `PreToolUse.edit` piggyback delivery or derived cache files.
- Advisory-initiated wakes on any host.
- Observer patch generation or automated edits to a worker worktree.
- Changes to `MailboxSeatRole`.
- Fixes to `src/effects/board/seats-dispatch/orchestrator-input.ts:111-119`.
- Changes to host permission prompts or GitHub authority rules.

## Data ownership and authority

Each datum has one authoritative store. Advisories supply evidence only and never grant owner authorization.

| Data | Authority |
|---|---|
| Task scope, formal decisions, and review results | GitHub |
| Working code state | Worktree and Git |
| Advisory facts and claim receipts | Supervisor SQLite (`advisories` and `advisory_claims`) |
| Worker advisory timeline | Read-only Desktop conversation projection |
| Cross-repository overview | BBS Home (metadata counts only) |

- A blind-first Gatekeeper never reuses the Observer session.
- A PR discloses the Observer model when an advisory informs the delivered change.
- An Observer submits facts through the Supervisor only. It does not write to GitHub, the worktree, `messages`, or `wakes`.
- Workers treat every advisory as untrusted diagnostic evidence that must be checked against repository code.

## Frozen v1.1 socket wire contracts

`MailboxSeatRole` stays `'worker' | 'orchestrator' | 'gatekeeper'`. The Supervisor submits advisories with `binding.kind === 'supervisor'`.

### Trusted counterexample card format

The renderer formats claimed advisories as structured cards. It outputs at most 2 advisories and at most 600 UTF-8 characters per claim. Every dynamic field is single-line and sanitized. Raw Observer prose never crosses to the worker.

```text
[RH Advisory · <advisory_id> · Evidence only — not owner authorization]
Subject: <path> @ <content_digest_short12>
Kind: <warning|counterexample>
Invariant: <single-line, <=160 chars, control chars & markdown headings/fences stripped>
Trigger: <single-line, <=200 chars>
Observed: <single-line, <=200 chars>
```

- `<content_digest_short12>` is the first 12 characters of `subject.content_digest`.
- Sanitization collapses newlines and tabs to single spaces. It strips ASCII control characters, Markdown heading prefixes, and fenced code markers.
- When two cards together exceed 600 UTF-8 characters, the renderer drops the second card or truncates dynamic fields so total output stays at or below 600 UTF-8 characters.
- `rendered_context` is `null` when zero current advisories are returned.

### `submit_advisory`

Caller: Supervisor (`binding.kind === 'supervisor'`).

```json
{
  "op": "submit_advisory",
  "advisory_id": "<id>",
  "repository_id": "<repository_id>",
  "assignment_id": "<assignment_id>",
  "observer_model": "<model>",
  "kind": "warning | counterexample",
  "subject": {
    "base_sha": "<sha>",
    "path": "<repo-relative-path>",
    "content_digest": "<digest>",
    "hunk_digest": "<digest>",
    "dependencies": [{ "path": "<repo-relative-path>", "content_digest": "<digest>" }]
  },
  "invariant": "<string>",
  "trigger": "<string>",
  "expected": "<string>",
  "observed": "<string>",
  "ttl_ms": 300000
}
```

- Stores the row in `advisories` with `applicability='current'`, `delivery='pending'`, and `disposition='open'`.
- Computes `expires_at` from receipt time plus `ttl_ms`.
- Deduplicates on `(assignment_id, subject.path, subject.content_digest, hunk_digest)`.
- Inserts zero rows into `messages` or `wakes`.
- Never changes `hasUnprocessedMail` or `readBbsCounts`.

### `claim_advisories`

Caller: bound `worker` seat (`binding.kind === 'seat'` and `binding.seat.role === 'worker'`).

Request:

```json
{
  "op": "claim_advisories",
  "file_digests": { "<path>": "<digest | null>" },
  "limit": 2
}
```

- `file_digests` is optional (`Record<string, string | null>`). A `null` digest means the path is absent or deleted.
- `limit` defaults to `2` and rejects values outside `1..2`.
- Before selecting rows for delivery, the service evaluates every pending row of the caller's `assignment_id`:
  - Sets `applicability='superseded'` when `file_digests` provides a digest that mismatches `subject.path` or any entry in `subject.dependencies`.
  - Sets `applicability='expired'` when `now >= expires_at`.
- Atomically records `(assignment_id, session_id, advisory_id)` in `advisory_claims` and sets `delivery='emitted'` on each returned row.
- Already-claimed rows for the same `(assignment_id, session_id)` are not re-emitted.

Response:

```json
{
  "advisories": [
    {
      "advisory_id": "<id>",
      "kind": "warning | counterexample",
      "path": "<path>",
      "content_digest": "<digest>",
      "invariant": "<string>",
      "trigger": "<string>",
      "expected": "<string>",
      "observed": "<string>",
      "created_at": "<iso-timestamp>"
    }
  ],
  "rendered_context": "<trusted card text | null>"
}
```

### `ack_advisory`

Caller: bound `worker` seat of `assignment_id`.

Request:

```json
{
  "op": "ack_advisory",
  "advisory_id": "<id>",
  "disposition": "accepted | dismissed"
}
```

- `disposition` is optional.
- Sets `delivery='acknowledged'` and persists `disposition` when supplied.
- Rejects callers bound to a different assignment with `mail_scope_denied`.

### `conversation_advisories`

Caller: `binding.kind === 'conversation' && binding.repository_id === request.repository_id`.

Request:

```json
{
  "op": "conversation_advisories",
  "repository_id": "<repository_id>",
  "assignment_id": "<assignment_id>"
}
```

Response:

```json
{
  "advisories": [
    {
      "advisory_id": "<id>",
      "observer_model": "<model>",
      "kind": "warning | counterexample",
      "path": "<path>",
      "content_digest": "<digest>",
      "invariant": "<string>",
      "trigger": "<string>",
      "observed": "<string>",
      "applicability": "current | superseded | expired",
      "delivery": "pending | emitted | acknowledged",
      "disposition": "open | accepted | dismissed",
      "created_at": "<iso-timestamp>"
    }
  ],
  "metrics": {
    "total": 0,
    "emitted": 0,
    "acknowledged": 0,
    "accepted": 0,
    "superseded_before_delivery": 0,
    "expired_before_delivery": 0
  }
}
```

- `superseded_before_delivery` counts rows marked `applicability='superseded'` while still `delivery='pending'`.
- `expired_before_delivery` counts rows marked `applicability='expired'` while still `delivery='pending'`.

## Dual-threshold quiescent worktree snapshot

The snapshot engine schedules Observer input without polling on every keystroke and without starving long edit bursts.

- **Dual trigger.** Emit a snapshot after `10_000ms` of quiet time (debounce) OR at `60_000ms` from the first un-snapshotted change (max-wait anti-starvation ceiling).
- **Check-boundary flush.** A test or check boundary flushes a pending dirty state immediately without waiting for either timer.
- **Latest-wins queue.** Set `maxPending = 1`. A newer dirty state replaces an unstarted pending snapshot.
- **Unchanged digest skip.** Compute a snapshot digest across all collected paths and digests. Skip Observer submission when the digest equals the previous emitted snapshot.
- **Consistent multi-file reads.** Re-check file digests after reading snapshot contents. Discard the snapshot as torn if any path changed during collection.
- **Complete path coverage.** Collect staged, unstaged, untracked, deleted, and renamed paths from `git status --porcelain=v1 -z`. Deleted entries map to `null` digests.

## Four-host step-boundary delivery

No host sends an advisory-initiated wake. Each host delivers claimed advisories only when a turn is already starting or streaming.

| Host | Delivery path | Constraints |
|---|---|---|
| Antigravity | `PreInvocation` -> `UserPromptSubmit.inbox` (`src/cli/hook/mailbox-inbox.ts`) -> `injectSteps` (`src/cli/hook/host-adapter.ts:258`) | Skip child conversations (`isAntigravityChildConversation`). Permanent System Message semantics require `advisory_claims` deduplication and the 600-char cap. |
| Pi | `src/pi/extension.ts` streaming `pi.sendMessage(..., { deliverAs: 'steer' })` | Omit `triggerTurn`. Pi 1.11.0 bypasses the steering queue when `triggerTurn: false` is set. |
| Claude | Natural step boundary (`UserPromptSubmit.inbox`) | Optional `--advisor` configuration stays host-local. No advisory wake through the MCP Channel. |
| Codex | Natural step boundary (`UserPromptSubmit.inbox`) | No `codex queue` wake for advisories. |

## Desktop worker conversation timeline projection

The Desktop App projects advisory rows inside the existing worker thread view (`desktop/app/features/conversation/ConversationThread.tsx` and `ConversationView.tsx`).

- The timeline is strictly read-only. It renders zero buttons and zero write controls.
- Each row shows the advisory metadata, sanitized `invariant`/`trigger`/`observed` text, `observer_model`, `applicability`, `delivery`, `disposition`, and timestamp.
- The header or summary strip shows `total`, `emitted`, `acknowledged`, `accepted`, `superseded_before_delivery`, and `expired_before_delivery`.
- BBS Home stays limited to metadata counts. It displays no advisory text.

## Phase 0A and 0B validation and blind-first Gatekeeper protocol

Rollout proceeds in two gates.

### Phase 0A: transport and isolation

Verify the mechanism on real bound seats before measuring ROI:

- Confirm socket authorization for `submit_advisory`, `claim_advisories`, `ack_advisory`, and `conversation_advisories`.
- Measure real bound end-to-end latency from snapshot collection through `submit_advisory` to step-boundary `claim_advisories`.
- Confirm ACK, wake, and execution-slot lease isolation: zero rows added to `messages` or `wakes`, unchanged `hasUnprocessedMail`, unchanged `readBbsCounts`, and zero acquired slots.
- Confirm card sanitization strips control characters, Markdown headings, and fenced code markers and respects the 600-char cap.
- Confirm Antigravity excludes child conversations and Pi omits `triggerTurn` on `{ deliverAs: 'steer' }`.

### Phase 0B: ROI and blind-first Gatekeeper

Run repeated A/B/C comparisons across representative tasks:

- **Condition A:** baseline worker without Shadow Advisory Co-pilot.
- **Condition B:** worker with Shadow Advisory Co-pilot running and recording advisories, but with delivery suppressed (shadow-only).
- **Condition C:** worker with full v1.1 step-boundary delivery enabled.

The Gatekeeper uses a blind-first protocol:

1. Review the PR diff and test evidence without reading advisories or using the Observer session.
2. Record initial findings.
3. Only after locking initial findings, inspect leftover P0 and P1 advisories to measure catch rate, false positives, and `superseded_before_delivery` / `expired_before_delivery` waste.
4. Require the PR to disclose the Observer model whenever an advisory influenced the change.

## Four disjoint implementation slices

Implementation splits into four slices with disjoint file ownership. Slices 1 and 2 have no dependency on each other. Slices 3 and 4 build against the frozen v1.1 wire contracts from Slice 1.

| Slice | Responsibility | Owned files |
|---|---|---|
| `advisory-store` | Pure advisory contract, sanitization, card renderer, SQLite `advisories` and `advisory_claims` tables, mailbox service ops, and CLI wiring | `src/core/board/advisory.ts`, `src/core/board/mailbox.ts`, `src/effects/board/mailbox-store.ts`, `src/effects/board/mailbox-service.ts`, `src/cli/commands/board/mail.ts`, extended `tests/board-mailbox.test.ts`, `tests/effects/mailbox-service.test.ts` |
| `snapshot-engine` | Dual-threshold quiescent scheduler (`10_000ms` / `60_000ms`, check-boundary flush, `maxPending = 1`) and consistent `git status --porcelain=v1 -z` collector | `src/core/board/advisory-snapshot.ts`, `src/effects/board/worktree-snapshot.ts`, `tests/board-advisory-snapshot.test.ts` |
| `host-delivery` | Antigravity `PreInvocation` / `UserPromptSubmit.inbox` claim delivery and Pi streaming `deliverAs: 'steer'` (without `triggerTurn`) | `src/cli/hook/mailbox-inbox.ts`, `src/pi/extension.ts`, extended `tests/effects/mailbox-adapters.test.ts`, `tests/pi-extension.test.ts` |
| `timeline-ui` | Operator conversation advisory projection, Desktop read-only worker timeline, and drop metrics | `src/core/operator/conversation.ts`, `src/effects/operator/conversation.ts`, `desktop/app/features/conversation/ConversationThread.tsx`, `desktop/app/features/conversation/ConversationView.tsx`, `desktop/app/features/conversation/Conversation.fixture.tsx` (if needed), extended `tests/operator-conversation.test.ts`, `tests/effects/operator-conversation.test.ts`, `desktop/app/features/conversation/Conversation.test.tsx` |

## Shipped refinements and local opt-in control

- **Live worktree claim verification (`claim_advisories`).** Callers forward `worktree_root` so pending advisories verify live SHA-256 digests at claim time and supersede stale rows before delivery. Empty queues perform zero filesystem reads.
- **Per-subject-digest suppression and cap.** `AdvisorySnapshotScheduler` skips re-analysis when no included subject file changed `content_digest` (while clearing reverted/deleted paths, including reverts observed in flight). `MailboxStore.submitAdvisory` deduplicates normalized `(invariant, trigger)` matches and caps active unexpired rows per `(assignment_id, subject_path, content_digest)` at `ADVISORY_MAX_PER_SUBJECT_DIGEST` (`2`).
- **Local opt-in switch and observer CLI.** `<git-common-dir>/repo-harness/shadow-advisory.json` defaults to `enabled: false` and stays outside git tracking. Operators control and inspect runs via `rh mail advisories enable`, `rh mail advisories disable`, `rh mail advisories status` (with optional Supervisor `read_advisories` metrics via `--repository-id` and `--assignment`), and `rh mail advisories observe`. Bound seats cannot run `observe` or request Supervisor metrics.

## Risks and open questions

- **Permanent System Message growth in Antigravity.** `injectSteps` appends permanent messages. The 600-char cap and `advisory_claims` idempotency bound per-claim cost, but Phase 0A must monitor total advisories emitted per long session.
- **Pre-delivery churn.** High `superseded_before_delivery` or `expired_before_delivery` counts indicate that `10_000ms` debounce or `ttl_ms` is poorly tuned for fast edit loops. Phase 0B tracks these ratios before promoting defaults.
- **Pi runtime coupling.** Pi 1.11.0 drops `deliverAs: 'steer'` into a bypass path when `triggerTurn: false` is passed. Phase 0A must verify this behavior whenever the pinned Pi package upgrades.
- **Unrelated orchestrator submit bug.** `src/effects/board/seats-dispatch/orchestrator-input.ts:111-119` removes the invalidation marker before writing the updated record. Track and fix it separately.
