# Claim roles, topology and the comment board

GitHub issue and PR comment threads are the coordination board. Chat and Herdr notices carry pointer links, never duplicate state.

## Claim roles

A claim role is held on one GitHub object via an active `issue claim` comment (at most one active holder per role). Seats are processes (`SKILL.md`).

| Claim role | Object | Holds it | Can write | Released by |
|---|---|---|---|---|
| Coordinator | Parent issue | Orchestrator | Parent table, optional plan, GitHub plan fields, dispatch, scope changes | Closing comment or handoff |
| Writer | Issue, bundle, or PR slot | Worker | Branch, PR body, status comments | Merge, release, or handoff |
| Head owner | PR | Writer of that PR | Pushes to PR branch (only this role pushes) | Merge or handoff |
| Acceptor *(High/ADR/I1/I2/I3)* | One review in one round | Read-only reviewer (`acceptor.md`) | Review threads and acceptance record via `rh review publish` | Acceptance record row |
| Integrator | Main publication | Orchestrator | Merge via `rh publication merge` only (`coordinator-gh.md` §9) | Merge or handoff |

Topology invariants:
- **One pusher per PR.** Only the head owner pushes; another agent asks on the board or takes head-owner via `handoff` first. Exception: for native `codex` sandbox workers in linked contract worktrees, the orchestrator commits/pushes (`pi` `magpie/codex/*` workers push directly).
- **Acceptor ≠ writer.** The acceptor never wrote the subject SHA. Ordinary Low PRs skip review by default; Medium and High off I1/I2/I3 take one cross-family review. Only a dual head (I1/I2/I3) needs two reviews, with at least one from a different model family (`acceptor.md` §1, §2.2); the second may use a fresh same-family context (`model_relation: same-family`).
- **Sub-tree separation.** A child that becomes a parent has its claimant act as coordinator, not writer, of its grandchildren.
- **One merge path and integrator.** Only the integrator merges, via `rh publication merge` when `publication.acceptance_merge` is `on` on the PR base (else owner merges).
- **Earliest claim wins.** Without a `handoff`, earliest comment (tie-break by comment ID) wins; later claimants post `Status: released` and stop.

## Claims

Only the active coordinator posts `issue claim` (seat-only). It claims the coordinator role on the parent, then posts one writer claim per dispatched worker/bundle with `Agent:` and `Coordinator:` (`templates.md`). Workers never post claims.

- **Read first.** Before claiming, read the parent table, optional `plan`, all issue comments, and linked PRs. Do not claim a blocked issue unless early start is authorized.
- **Write access authority.** A claim is valid only when `author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`.
- **A claim from anyone else is a request.** The coordinator accepts it by posting a valid `issue claim` or rejects it with `To: <agent>`. No work starts until the coordinator's claim is on the board.
- **Invalid claim.** A claim missing a required field is invalid: release it (`Status: released`), post a complete claim, and name missing fields before dispatching.

## Seat-only comment kinds

`plan`, `decision`, `scope change`, `unblocked` and `issue claim` belong to the coordinator role. A comment of these kinds from any other agent takes effect only when the coordinator confirms it in its own comment of the same kind. An owner instruction becomes a board rule when the coordinator records it as `decision` or `scope change`. Optional `advisor` proposals (`advisor-plan`, `decision` with `Re: parent`, `hold`) are board inputs until confirmed by the coordinator (`advisor.md`). `handoff` is posted by the current holder (or coordinator on owner instruction).

## Topology

```text
Parent issue ── coordinator
 ├─ Child A (module X) ── writer ── ready PR-A ── Required / CI [── acceptor if High/ADR/I1/I2/I3]
 ├─ Child B (module Y) ── optional named PR slots (PR-1a, PR-1b)
 └─ Child C (module Z) ── blocked by #A ── draft PR-C (stacked on PR-A) until PR-A merges
```

- **Parent table status values (closed set):** `unclaimed`, `unclaimed · waits for #n`, `writer <agent> · active`, `writer <agent> · PR #p`, `merged` (Chinese: `待认领`, `待认领 · 等待 #n 合并`, plus the three active/PR/merged strings). The claim comment wins over the table.
- **GitHub native plan fields:** sub-issue links (parent membership), blocked-by links (dependencies — `Depends on #N` prose is ignored), milestones (release window), and optional `tier:` labels (`tier:high` raises review tier; omitting `tier:low` still resolves ordinary diffs to Low).
- **Optional parent `plan`:** Parent `plan` blocks (`merge_order`, `holds`, `seat_limits`) are **optional** (useful for large multi-PR batches). When absent, `rh board merge` and `rh board review` still proceed using blocked-by order. When present, explicit `holds` and `merge_order` apply; a corrupt plan comment (`unavailable`) still fails closed.
- **PR stacking (append-only history):** Never force-push or rewrite a branch someone may stack on. Early-start consumers branch from the producer's PR head, set the producer's branch as PR base, and stay **draft** until the producer merges. When the producer merges, the coordinator posts `unblocked`; test with `git merge-tree --write-tree origin/main <head>` — if clean, retarget to `main` (`gh pr edit <n> --base main`) before any push and mark ready (`gh pr ready <n>`); if conflicting, merge `main` once (no force push) and post `integration status`. If a producer rewrote anyway, replay your commits with `git rebase --onto <new-head> <old-head>`, push with `--force-with-lease`, and post `integration status`.
- **Integration:** Merge PRs individually in plan order (or blocked-by order when no plan exists). Do not merge `main` for a stale base; merge `main` only on conflict.

## Comment protocol

Every protocol comment starts with `repo-harness <kind>` followed by `Field: value` lines (`templates.md`).

| Kind | Where | Posted by | Purpose |
|---|---|---|---|
| `issue claim` | Issue | Coordinator | Claim role for coordinator or dispatched writer/bundle (optional `Slot`) |
| `issue claim status` | Issue | Claim holder | ready for review, blocked, released, handed off, done |
| `boundary question` | Issue | Writer | High-risk path or ambiguous contract blocks work; stop and ask |
| `scope change` | Issue | Coordinator | Issue body changed: what, why, who is affected |
| `decision` | Issue | Coordinator | Binding decision and reason |
| `plan` | Parent issue | Coordinator | Optional batch plan block: `merge_order`, `holds`, `seat_limits` (`Supersedes:` on updates) |
| `handoff` | Issue and PR | Current holder or coordinator | Transfer claim role with `Prior claim` and exact branch/head state |
| `acceptance claim` | PR | Acceptor / coordinator | Claim one review round (`Seat: gatekeeper \| reviewer`, round, SHA, tier) |
| `acceptance record` | PR | Acceptor / coordinator | Structured verdict row, `model_relation`, and findings (`acceptor.md`) |
| `unblocked` | PR or issue | Coordinator | Dependency merged; retarget to `main` (merge `main` only on conflict) |
| `integration status` | PR | Head owner or integrator | Main-merge conflict delta or `rh publication merge` exit result |

Mutating `rh board` commands enforce seat identity (`assertBoardWriteSeat` / `assertBoardPostSeat`; `advisor` with `gh` is limited to `advisor-plan`, `decision`, `hold`, and `release-set-go`, else fails closed with `board_write_seat_refused`).

Board rules:
1. **Append, do not rewrite.** Post a new comment for each state change; edit only issue bodies (coordinator) or typos in your own comment.
2. **Route by role.** Address requests with `To: <role>` and answers with `Re: <comment URL>`; reuse your claim's `Agent:` identity.
3. **Read before acting, read back after posting.** Read full threads before deciding; read back every posted claim/comment and confirm required fields before proceeding.
4. **Evidence by reference.** Link runs/commits/files; paste `<= 20` log lines; never paste secrets or private host paths.
5. **Review threads.** Inline P0/P1/P2 go on changed lines; NIT (P3) goes in review body. Writers reply with fix SHA and do not resolve; acceptors resolve via `confirmed_fixed`; coordinators resolve bot threads, rejected findings, or with the `noted` reply of a P2 (`acceptor.md` §2.2).
6. **Pointer notices.** Host notices (`[rh-notice] <kind> #<issue> <url>`) wake seats with links to board comments; GitHub state wins on conflict.
7. **Decisions on the board; durable rules in `docs/adr/`.** One-time decisions stay in `decision` comments; durable rules live in `docs/adr/` (`archcontext.adr/v1`, no `status` field); `docs/plans/` is banned.
8. **Stop on uncertain read or post.** Never retry an uncertain write without reading back first.

## Waking up

Read relevant threads at turn start, before push/status, after CI, and after any nudge. Local Herdr watchers (`rh board attention --watch`, optional `rh board advisor-timer --watch`) subscribe to `hcEvents` alongside polling deadlines (`remote_only` on `cloud`); never poll in sleep loops.

Optional batch attention rules (`orchestrator.md`, `advisor.md`): `R8` flags same-module bundling opportunities; `R9` flags `>= 2` ready, file-disjoint same-base PRs for sequential direct merge via `rh board merge` (no `batch/*` branch; fails closed on `pr.files === null`); A22 detects stalled seats (`> 5m` unchanged progress fingerprint); findings hitting `renudge_cap` (`3`) escalate once across `orchestrator` <-> `advisor`.
