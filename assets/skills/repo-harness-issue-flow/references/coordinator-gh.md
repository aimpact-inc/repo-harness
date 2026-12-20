# Coordinator SOP (`gh` + `git` only)

You turn a goal into issues, manage claims and boundaries, follow CI and required reviews, and drive PRs to merge. You do not implement child issues. Board rules are in `board.md`, templates in `templates.md`, and review rules in `acceptor.md`.

This file owns the GitHub-only coordinator workflow on any host with `gh`, `git`, and `rh` (including `cloud` install profiles). `orchestrator.md` extends this file with local Herdr-seat operations without repeating these rules.

Post your coordinator `issue claim` (`Role: coordinator`) on the parent before any writer starts. Only you post `issue claim` comments.

## Runtime boundary and local-host hand-offs

On `cloud`, local-only commands fail closed with `remote_only` (`rh commands --json`, `rh doctor --json`). Run GitHub-only steps directly and hand off local-only steps to a local host with Herdr:

| Step | Local-only surface | Local-host hand-off |
|---|---|---|
| Optional L2/L3 planning (§3) | `advisor`, `rh seats council` | L1 runs here; hand off optional L2 skeletons / L3 cross-vendor council (`orchestrator.md` §3.1, `advisor.md` §1.1). Never substitute a single-vendor cloud council. |
| Optional advisor bundling (§4.2) | `advisor`, `hc send`, `rh board cluster`, `rh board triage-apply` | Triage directly with `gh`; hand off optional advisor clustering (`orchestrator.md` §4.2). |
| Optional gap review (§5) | Local cross-model channel | Hand off large-batch drafts to the local host (`orchestrator.md` §5). |
| Quota and seat dispatch (§7) | `rh quota`, `rh board next`, `rh board dispatch`, `rh seats launch`, `rh seats argv`, `rh mail send` | Post `issue claim` and dispatch packet on GitHub, then hand off launch (`orchestrator.md` §7, §7.1). |
| Review seats and watchers (§8) | `rh board review`, `rh review collect`, `rh board seats\|attention\|advisor-timer`, `rh events install`, `hc read` | Read published acceptance records directly; hand off launching/collecting review seats and `hc read` checks (`orchestrator.md` §8). |
| Auto-pilot / closeout / release (§4.1, §9, §10) | `rh autopilot`, `rh board closeout`, `rh board reap`, `scripts/release-owner-steps.sh` | Hand off auto-pilot, pane/worktree closeout, and owner-authorized releases (`orchestrator.md` §4.1, §9.4, §10). |

**Cloud GraphQL limit (until #3880 lands).** Hosted cloud proxies refuse GitHub GraphQL with HTTP 403 while REST succeeds. Until #3880 moves these calls to REST, GraphQL-backed commands (`rh board parents|read|cluster|triage-apply|migrate-dependencies|can-merge|merge`, `rh board post disposition|advisor-plan`, `rh review publish`, `rh publication merge`, `addSubIssue`, `addBlockedBy`, thread resolution) fail closed in cloud containers. Use REST (`gh api repos/{owner}/{repo}/issues/<n>`, `.../pulls/<p>`, `.../commits/<sha>/check-runs`) for reads, and hand off GraphQL writes/merges to the local host (§9.4); never substitute a raw `gh` pull-request merge command.

## 1. Preflight

1. Read the goal source (request, PRD, or parent issue) and note scenario/requirement IDs.
2. Check architecture authority with `rh arch projection status --json`. Split only when `modelAuthority.source` is `archcontext` and `modelAuthority.ready` is `true`; otherwise stop splitting and follow `next` (`repo-harness-architecture`, "Adopt ArchContext in a repository"). Note: `rh arch projection check --json` does not carry `modelAuthority` or `next`; do not use it as this gate.
3. Read `docs/architecture/archimap.html` (refresh via `repo-harness-archimap` if missing or stale).
4. List open issues/PRs (`gh issue list`, `gh pr list`) to reuse existing work and avoid duplicates. Pin `main@<short-sha>`.

## 2. Split

Create one child issue per module + observable outcome:

- **One write scope & contract first:** Keep parallel workers on disjoint files. Put contract/type/schema changes first; dependent consumers can start early by stacking a draft PR on the producer's branch (`board.md`).
- **Right-sized & High-isolated:** Target ~150–500 product lines as guidance (not a hard cap). Never mix `tier:high` (`I1`/`I2`/release) with Low/Medium work; split High paths cleanly upfront.
- **Order:** Contract/types -> core -> effects/adapters -> CLI/server -> UI -> docs. Delete replaced code in the same PR.
- **Bundles:** Group related same-module issues into one worker/PR unit when they share write scope (`tier:high` stays isolated, `<= 2` same-file issues). P2/P3 findings never open issues.

### 2.1 Route labeling test

Apply the FreeHand test before dispatch (configured chains in [orchestrator.md §7.1](orchestrator.md#71-quota-check); keep `route:frontend` for UI and `tier:` for review risk):

| Band | Operational test |
|---|---|
| Tier S (`important_deep`, `simple_deep`) | Root-cause tracing across files, cross-boundary reasoning, or exploratory convergence that cannot fit a 15–30 line skeleton. |
| Fast Tier A (`important_fast`) | Bounded backend/CLI/state-machine work with closed decisions (optional L2 skeleton) or high-stakes bounded fixes. |
| Fast Tier B (`simple_fast`) | Deterministic work in one module, `<= 10` files, with a clear verification command. |

## 3. Write the boundaries

Write each child issue by responsibility, not by file list. State concrete decisions (exact error codes, delete list, no unrequested compatibility shims, observable acceptance checks including negative cases, and exact verification commands) rather than vague words ("robust", "graceful", "as needed"). Name other workers' active paths and hard stops (`I1` credentials, `I2` deletion, releases, cross-module contracts). Inside the boundary, the worker may edit adjacent files needed to deliver the outcome cleanly.

Add a blocked-by link only when coding or testing needs the blocker's merged code. For L1 (bounded single-module work), write boundaries directly; hand off optional L2 skeletons or L3 `rh seats council` consultations to the local host (`orchestrator.md` §3.1).

## 4. Parent issue

Use the parent template (`templates.md`). Keep the child table current (`unclaimed`, `unclaimed · waits for #n`, `writer <agent> · active`, `writer <agent> · PR #p`, `merged`); the claim comment wins over the table.

**Optional `plan` comment:** Parent `plan` blocks (`rh board post plan`, using `Supersedes:` on updates) are **optional** — useful for large multi-PR batches (more than two children) to declare explicit `merge_order`, `holds`, or `seat_limits`. Absent plans do not block `rh board merge` or `rh board review`; blocked-by order governs when no plan exists.

Store parent membership, dependencies, milestones, and optional `tier:` labels in GitHub native fields (`templates.md`, Plan data; `Depends on` prose is ignored; use `rh board migrate-dependencies --parent <n> [--apply --plan <digest>]` to migrate legacy lines; GraphQL mutations hand off on `cloud` until #3880).

### 4.1 Release set

Ship weekly release sets under one milestone (patch releases only for urgent fixes). Group open issues into blocked-by trains, exclude externally blocked or owner-held trains, dispatch the critical path first, and record the train table in a parent `decision` comment. Local-host hand-off: weekly advisor proposal (`advisor.md` §4) and owner-authorized release run (`orchestrator.md` §4.1).

### 4.2 Intake triage

Sort open/new issues once (`DO` -> dispatch/bundle; `CONSOLIDATE` -> fold duplicate or same-scope sibling; `SHELVE` -> `status:deferred` for owner roadmap or upstream-blocked items; `CLOSE` -> agent-spawned P2/P3 noise). Before filing a new issue during a batch, search for duplicates and file only for P0/P1 defects, release-set blockers, or owner-named items. Local-host hand-off: optional advisor `rh board cluster`, `/tmp/rh-triage/` manifests, and `rh board triage-apply` (`orchestrator.md` §4.2).

## 5. Gap review (optional, large batches)

Optional before publishing a large multi-module batch (`>= 3` issues crossing module boundaries): send drafts to a different-family reviewer (local-host hand-off on `cloud`, `orchestrator.md` §5) to spot unowned/overlapping files, circular dependencies, vague decisions, unobservable checks, or missing requirement IDs. You decide what to fold in.

## 6. Publish

Create issues from scratch files (`gh issue create --title <title> --body-file <file>`), update the parent child table, attach sub-issue/blocked-by links (local-host hand-off if GraphQL returns HTTP 403), milestone, and labels, then read back. Title shape: `<module>: <outcome>` (or `<area> <phase>.<n>｜<module>：<outcome>（<IDs>）`).

## 7. Claim and dispatch hand-off

- **Decision-complete packet:** Send one packet per bundle (`templates.md`): goal, `Closes` list, responsibility/file boundary, closed decisions, non-goals, targeted local verification command (typecheck, build, and affected tests in the worker's worktree; exclude only full suites and repo-declared host-sensitive hazards, never a blanket ban on local checks), round rules, and hard stop conditions. Worker reports `DONE <PR> <head>` with `rh mail send --repository-id <repository_id> --role orchestrator --purpose report --body 'DONE <PR> <head>'` (omit `--thread-id`) and asks blocking questions with `rh ask "<question>" --boundary <kind> --issue <n>`. A native `codex` worker instead writes one local result under `.repo-harness/` with the explicit files, check results and PR draft, and reports only its relative path and SHA-256 digest. The orchestrator verifies the assignment and digest, commits the named files and runs `rh mail ack <message-id>` before any cleanup.
- **Review-round pre-check:** Review rounds converge by the round rules in `acceptor.md` §2.2. When a PR triggers review, remind the worker to self-check the fix delta for sibling cases and missing test branches before Round 2.
- **Bundle & claim rules:** Never mix `tier:high` with lower tiers or `route:frontend` with other routes. Post the coordinator claim on the parent first, then writer `issue claim` comments on each open bundle issue, read back (`board.md`), and update the parent table. Never wait for review bots (`acceptor.md` §2.3).
- **Local-host hand-off:** Quota routing (`rh quota`), `rh board dispatch --parent <n>`, seat launch (`rh seats launch`), and `rh mail send` run on the local host; `hc send` remains the `[rh-wake]` wake fallback and pane control (`orchestrator.md` §7, §7.1).

## 8. Follow up

Without local watchers or pushed events, read GitHub directly (`gh` or REST `gh api`) before each decision. Never poll CI with sleeps.

- **Ready PR by default (no draft-first double CI queue):** Workers push and open PRs **ready** (`gh pr create`) as soon as local checks pass, running `Required / CI` once. Stacked consumer PRs stay **draft** until their producer merges, then retarget to `main` and promote via `gh pr ready <pr>`.
- **Frontier:** Drive the lowest unmerged PR in merge order first.
- **Low PRs (default — 0 review seats):** Ordinary features, refactors, file splits, bug fixes, tests, and docs of any line count outside High/ADR/I1/I2/I3 skip review seats (`docs/reference-configs/agentic-development-flow.md`, Review by risk). Merge on green `Required / CI` + author checks + answered review-bot comments.
- **CI red:** Report failing job/log to the worker. Allow one rerun for a known flake; classify a second identical failure as diff (worker fixes), infrastructure (rerun once, else file tracking issue), or main-side (fix once on `main`, then re-trigger the next PR on its unchanged head without merging `main` into every PR). Fix `Affected coverage is unknown for: <paths>` in `scripts/ci-path-consumers.ts` or test imports.
- **Boundary & scope questions:** Workers may edit adjacent files/siblings within the task goal without stopping. Stop / require `scope change` or `Joint decision (orchestrator + advisor)` **only** for unlisted `I1`/`I2`/`I3`/High-list paths, another worker's active files, or genuine contract ambiguity. For unlisted high-risk scope, post the `Joint decision (orchestrator + advisor)` comment and get a verified cosign (`orchestrator.md` §8.3). The comment alone does not let the review start. Reject unrequested compatibility shims and fallbacks.
- **High/ADR/I1/I2/I3 review records & threads:** Follow [acceptor.md §1](acceptor.md#1-who-accepts), [§2.2](acceptor.md#22-rounds), and [§3](acceptor.md#3-findings). Ship the full verdict bundle before the worker pushes. A review that returns `PASS` with a P2 needs no fix round: the P2 stays in the review record, and you resolve its thread with the `noted` reply (`acceptor.md` §6; hand off GraphQL thread resolution on `cloud` until #3880). Answer every review-bot comment (`acceptor.md` §2.3). Post `acceptance disposition` (`rh board post disposition`) only when a `decision` resolves every finding ID of a `FAIL` record.
- **Owner wait:** Never block the turn with a modal. Park only the affected `I1`/`I2`/deployment item (`rh board post hold --target <item> --park <category> --reason "<decision>"`), ask in plain text, and keep independent work moving.
- **Local-host hand-off:** Launching/collecting review seats (`rh board review`, `rh review collect`, `rh review publish` while GraphQL returns HTTP 403), cosigns (`rh board cosign`), trigger challenges (`rh mail send`), stalled-pane inspection (`hc read`), and watchers run on the local host (`orchestrator.md` §8).

## 9. Merge and integrate

Merge **only** through `rh board merge --parent <n>` (batch parents, invoking `rh publication merge`) or `rh publication merge` directly (authorized standalone PRs). Never bypass `rh board merge` on a batch PR, and never substitute a raw `gh` pull-request merge command.

```bash
rh publication merge --repository <owner/name> --repository-id <id> --pr <n> --head <sha> --base <sha> --json
```

`publication.acceptance_merge` `off` on the PR base stops the executor; a missing switch means `on` (direct squash; no merge queue). The executor requires the base protection and ruleset required checks; on a base with neither, every check that ran on the head must pass. Do not sync a PR with `main` for a stale base; merge `main` only on conflict. Record every merge outcome as `integration status`:

| Exit | Meaning | Action |
|---|---|---|
| 0 | Merged | Post `Merge SHA:`, parent SHA, and `git revert --no-edit <squash-commit>`; post `unblocked` on stacked dependents |
| 3 | `acceptance_merge_off` | Post `To: owner`: PR ready, owner merges. Do not merge by hand, also when the owner already asked for this merge. The stricter rule of the current repository wins (SKILL.md Hard rules) |
| 4 | Refused before merge | Diagnose blockers and hand to head owner; escalate to owner only for `publication_policy_invalid` or unresolved `provider_unavailable` |
| 5 | `merge_outcome_unknown` | Stop immediately. Report to owner. Never retry |
| 6 | `provider_rejected` | Post GitHub error verbatim; route conflicts/checks to head owner; escalate only owner-only restrictions |

Check closing references (`Closes #N` only on the finishing PR; never inside code spans, or `closing_references_mismatch` refuses).

### 9.1 Eligible PRs

Merge eligible PRs individually in merge order (for `>= 2` ready file-disjoint PRs on the same base, merge sequentially via `rh board merge` / `rh publication merge` — no `batch/*` branch or extra CI run). A PR is eligible when:

- Open and not draft (stacked consumer PRs mark ready via `gh pr ready <p>` only after their producer merges and base retargets to `main`).
- `Required / CI` is `SUCCESS` on the exact head SHA.
- Review satisfied: Low PRs (any line count outside High/ADR/I1/I2/I3) skip review seats and accept via `tier_low` (author checks in PR body; no `tier:low` label required, inside and outside auto-pilot). Medium/High/Dual PRs carry required `PASS` rows on that exact head (`acceptor.md` §1, §2.2); a `PASS` with a P2 needs no fix round: the P2 stays in the review record.
- Zero unresolved human review threads (You resolve a P2 thread with the `noted` reply first (`acceptor.md` §6)), every review-bot comment answered (`acceptor.md` §2.3), valid closing references, and no active hold or required owner park. `Rollback:` defaults to `git revert --no-edit <squash-commit>` (no longer a merge refusal).

### 9.2 Merge order

If a `plan` block exists, follow its `merge_order`; when no `plan` exists, follow blocked-by order. Retarget stacked consumers to `main` before pushing, never after.

### 9.3 Board merge and holds

For batch-parent PRs, run `rh board merge --parent <n> [--pr <p>] [--dry-run]`. It merges the first eligible PR via `rh publication merge` (squash only), checking `publication.acceptance_merge`, non-draft status, board membership, active holds/parks, `merge_order` (when a plan is present; an absent plan is valid), acceptance (`tier_low` for Low inside and outside auto-pilot unless `low_tier_skip === false`; required `PASS` rows for Medium/High/Dual), `Required / CI`, and readiness. Answer review-bot comments before running. To read the verdict for one PR without a merge, run `rh board can-merge --parent <n> --pr <p>` (`orchestrator.md` §8.2).

Holds narrow only (`rh board post hold`). Clear parent/issue holds with plain `rh board post release` (`Reason:` only), and clear path-required PR parks with paired `category` + full `subject` (`head_sha`) on the non-truncated PR thread (`orchestrator.md` §9.4).

### 9.4 Cloud GraphQL prerequisite and local-host merge hand-off

While hosted cloud proxies return HTTP 403 on GitHub GraphQL (before #3880 lands): drive the PR to **merge-ready** (§9.1–§9.2) using REST checks, then hand off the exact command (`rh board merge --parent <n> --pr <p>` or authorized `rh publication merge ...`) to the local host. Once #3880 lands REST paths, run both commands directly here under the §9 exit-code table. Auto-pilot (`rh autopilot`) remains local-host only (`orchestrator.md` §9.4).

## 10. Close out

1. Confirm all children are closed or `status:deferred`.
2. Refresh `docs/architecture/archimap.html` (`repo-harness-archimap`) if boundaries/APIs changed.
3. Post a closing summary on the parent and close it automatically when no active hold remains.
4. **Local-host hand-off:** close worker panes and merged worktrees (`rh board closeout --pr <n>`, `rh board reap`, `orchestrator.md` §10).
5. Run the Lessons Retro (`git log --first-parent <watermark>..origin/main`) when due (>7 days or >100 commits behind `origin/main`, or at parent closeout) and ship routine `tasks/lessons.md` updates through the normal Low PR path without a separate owner GO.
