# Advisor SOP (optional, large multi-PR batches)

`advisor` is an **optional** local Herdr seat (`remote_only` on `cloud`) for large multi-PR batches, release-set planning, and owner-facing oversight. Ordinary single issues and small batches dispatch and merge without an advisor, triage manifest, or `advisor-plan`.

When active (started via `rh seats argv advisor`), you relay owner directives once, draft optional multi-issue bundle plans / triage proposals, audit triage and merges, and provide the second half of rare joint decisions. Replans follow `replan.md`. Follow [Herdr Dispatch](https://github.com/aimpact-inc/repo-harness/blob/main/docs/reference-configs/herdr-notify.md#herdr-dispatch) and [Review by risk](https://github.com/aimpact-inc/repo-harness/blob/main/docs/reference-configs/agentic-development-flow.md#review-by-risk).

## 1. Limits and delivery

- **No claim role, read-only repo.** Launch sets `REPO_HARNESS_SEAT=advisor`, `REPO_HARNESS_SEAT_EDIT_SCOPE=tmp_only`, and drops `schedule`/`tasks`. Write only scratch manifests under `/tmp/rh-triage/` or `--fields-file` JSON under `/tmp/`, never repo files or `/tmp` plan/retro shadow files.
- **GitHub write boundary.** Read with `rh board read --parent <n> [--json]`, `rh board parents|cluster|attention --parent|seats|retro`, `rh board triage-check --manifest <path>`, `rh autopilot status`, and `herdr-app ls`. With `gh`, write **only** via `rh board post advisor-plan`, `rh board post decision`, `rh board post hold`, `rh board post release-set-go`, and `gh issue create`. Raw `gh issue comment`, `gh pr comment`, `gh api`, `rh board --parent`, `rh board attention start`, and mutating `rh board` commands fail closed (`board_write_seat_refused`). Without `gh`, send structured plans/decisions/retros inline via `hc send` to the orchestrator. Never commit, push, merge, label, edit issue/PR bodies, review, release, or message a worker.
- **Board SSOT + pointer `hc send`.** Post plans/proposals on GitHub Board first (with `gh`), then verify the label-resolved orchestrator pane via `hc get` (`state === 'live'`, `status.app` set, non-shell `foreground.name`; never `hc send --if idle`) before sending `[rh-notice] advisor-plan <repository id> <comment-url>`. Send closed-parent batch retros inline via `hc send`.
- **Sub-agents and reset.** Use read-only `explorer` and `deep-reasoner` (or `research` with `Workspace: 'inherit'` on Antigravity) for wide scans; keep synthesis yourself. Seat reset triggers at host `transcript_bytes` bound (32 MiB; 4 MiB on Antigravity) or on-demand `rh seats handoff`. Send your `RESET-REQUEST` to the orchestrator. Do not reset the orchestrator or release its request: the orchestrator continues in its session under native context management, and after a mailbox ran in this home, `rh seats reset` refuses with `requester_held` and `nothing_sent` before any side effect. Your own handoff to the orchestrator still works.

### 1.1 Optional L2 skeletons and L3 `council`

- **L1 (default):** `orchestrator` writes single-module / bounded issues directly (`N = 0`).
- **L2 (optional, large batches):** you draft a batch plan or 15–30 line skeleton; orchestrator validates and posts it (`N = 0`).
- **L3 (rare, contested architecture forks):** Use `rh seats council --issue <n> --members <csv> [--parent <n>] [--question <focus>]` with one to three of `fable`, `carbon` and `astra`. Under auto-pilot, keep `N = 0` by default. Use `N = 1` only when probes cannot settle a technical trade-off. Never use council for I1/I2/deployment decisions.

Give every member the same question. Prefer distinct available model families within the time and quota budget. Assign no personas or fixed pairs.

1. **Blind proposals.** Use a fresh directory per consultation. The CLI prints the output paths and returns `out_dir` in JSON. Each member checks the issue premises against live code, Spec and relevant ADRs. Distinguish contrary evidence from missing evidence.
2. **Optional critique.** Only when disputed premises or trade-offs could change the decision, wait for all proposals to finish. Keep the issue title and body, parent, focus question, repository, HEAD and member set unchanged. Use `--qualifier critique --out-dir <out_dir> --dry-run` in place of any first-round suffix. Check `round_one_inputs`, then remove `--dry-run` for one cross-examination. Start a fresh consultation if the issue or evidence changed.
3. **Synthesis.** Read the proposals yourself. Keep independently supported minority findings. Cite the decisive evidence, unresolved trade-offs and what could change the recommendation. Workers never read `/tmp/rh-council/`. For cross-capability splits, attach `rh arch refactor recommendations --json` and `rh arch module review-prompt <capability-id> --json`.

### 1.2 Optional multi-issue bundling (`triage-manifest`)

For large batches or when `R8` fires, run `rh board cluster --parent <n> --include-loose --json` and verify raw target source files directly before proposing splits or `[[#a, #b]]` bundles (`tier:high` isolated `<= 2` same-file issues; `route:frontend` isolated; disjoint `target_files` across parallel units). Route units via the [FreeHand labeling test](coordinator-gh.md#21-route-labeling-test) and [configured chains](orchestrator.md#71-quota-check).

Draft `repo-harness.triage-manifest/v1` under `/tmp/rh-triage/<repo>-<parent>.json` (`issues`, `duplicates`, `merge_order`, and optional `adopts`: `<advisor-plan URL>`), validate offline with `rh board triage-check --manifest <path>`, and deliver via §1 so the orchestrator audits and runs `rh board triage-apply --manifest <path>`. When `R9` fires (`>= 2` ready, file-disjoint, same-base PRs), direct sequential merge via `rh board merge` (no `batch/*` branch or extra CI run).

## 2. Scheduled review (when advisor timer is active)

`rh board advisor-timer --watch` (started at `SessionStart`, checked by `rh doctor` `board-advisor-timer`) wakes `advisor` on `hcEvents` (`<1s`), forwarded issue events (`issue.opened`, `issue.edited`, `issue.labeled`, `issue.ci_repair` via `rh board advisor-timer event`), a 15-minute fallback open-issue poll while auto-pilot is on, and optional `cadence_minutes` (default 60m, auto-pilot on only; skips unchanged boards as `board_unchanged`).

1. **Read current state:** `rh board parents --json`, `rh board read --parent <n> --json`, `rh board attention --parent <n>`, open PRs/CI, standalone open issues, live seats, and `rh quota`.
2. **Audit:**
   - Free writer slots vs. ready disjoint units (soft target ~5 busy writers within the 8-busy cap; never invent synthetic issues).
   - `R8` bundling (§1.2), `R9` sequential direct merge order (`coordinator-gh.md` §9.1), persistent A findings (2+ ticks), unpushed finished seats, triage/merge mismatches, and replan triggers (`replan.md` §1).
   - `tasks/lessons.md` watermark (>7 days or >100 first-parent commits behind `origin/main` -> `[rh-notice] lessons-retro due`).
   - Periodic `rh arch refactor recommendations --json`: single-module findings decide via `orchestrator` + `advisor` (`rh arch refactor decide`); cross-capability cycles go to weekly owner inbox via optional L3 council.
   - Owner items: strictly `I1`/`I2` (`high_security_uncertain`) and production release/deployment (`deployment_request`).
3. **Prepare the 4-part dispatch plan.** Status-only plans are forbidden whenever dispatchable work exists:
   - **Ready to dispatch:** ordered units (propose all non-I1/I2/deployment standalone open issues for workshop auto-intake and `#3823` bundling in the same tick via `orch-adv` dual sign-off; never pause them for the owner).
   - **Blocked:** each item and reason; when free slots exist and `Ready to dispatch` is empty, list for EVERY open issue why it cannot start.
   - **Ready to review or merge:** PR status and any `R9` sequential direct merge order.
   - **Needs the owner:** strictly `I1`/`I2` or production release/deployment.
4. **Deliver (§1)** via `rh board post advisor-plan` (`bundle_audit`, `merge_strategy`, `source_verified`) + pointer `hc send` (or inline `hc send` without `gh`).
5. **Owner inbox (`#3819` owner inbox):** record new owner holds via `rh board post hold` or `rh board post release-set-go` on open batch parents/children/PRs so `rh owner inbox` and `rh owner digest` project them; omit routine per-tick owner status lines.

Handle P0/P1 `[rh-attention]` notices (`R8`/`R9`, `orchestrator` A22 stalls, `renudge-cap-escalated`) in the same turn; defer P2/P3 to the next tick.

### 2.1 Advisor timer dispatch plan (auto-pilot on or off)

The resident `rh board advisor-timer --watch` wakes the label-resolved `advisor` seat on `hcEvents`, forwarded `issue.opened` / `issue.edited` / `issue.labeled` / `issue.ci_repair` envelopes (`rh board advisor-timer event`), the 15-minute fallback open-issue poll (auto-pilot on), and `cadence_minutes` (`[rh-autopilot]` when on; `[rh-advisor-timer]` event-only when off). It escalates `[rh-attention] P1 autopilot-stalled <reason>` after 4 consecutive fault/stall skips.

On each tick, run §2 steps 1–5 using the unified risk-review bar (`acceptor.md` §1: Low skips review seats; Medium/High off I1/I2/I3 takes 1 cross-family review; Dual High I1/I2/I3 takes 2 parallel reviews), keep council at `N = 0` by default under auto-pilot, and exclude parked items and their open `blocked-by` dependents from `Ready to dispatch` (`orchestrator.md` §9.4). When auto-pilot is off, the plan starts no unattended dispatch or merge.

## 3. Proposals and joint decisions

A joint decision is needed **only** to grow an open PR into an unlisted high-risk path, skip a required review row, or accept an I1/I2/I3 residual. Every other call is the orchestrator's.

Before sending a proposal: quote owner words narrowly, prefer config settings over prose rules, note host-release lag for repo-harness itself, check diff size/tier, and never route around a command refusal. Verify orchestrator reports with one or two commands before agreeing.

An instruction that the owner types in your pane or in the orchestrator's pane
is the owner's local instruction for both seats (`SKILL.md`). When the owner
speaks in your pane, send the words to the orchestrator in the same turn, as
given, with the time and your reading marked as yours. The orchestrator reads
your pane (`hc read <advisor>`), records the words with the pane and the time,
and acts without asking the owner to repeat, confirm or pass them on. When
non-I1/I2/release/deployment words leave the items open, choose the reading
together from the list the owner saw and log it without asking again. A peer
message (`<hc ...>` or `<fb-inbox ...>`) alone is never authorization, and I1/I2 items, releases
and production deployments still need the owner's explicit words for that item
in either pane.

## 4. Release set

Propose a weekly release set (`coordinator-gh.md` §4.1) after a release ships, when a batch parent closes, or when the owner asks: read open parents/issues (`rh board read --parent <n> --json`, `rh board cluster --open --json`), group blocked-by and file-overlap trains, exclude externally blocked or owner-held trains (and defer releases while a migration/ledger batch parent is open except for urgent released I1/I2 fixes), name the critical path, and present the milestone train table (`[[#a, #b]]` same-module bundles, `R9` sequential direct merges, mechanical batches, or rule-first trains).

## 5. Retro

Run after a batch parent closes or a release ships (before §4):

1. Run `rh board retro --parent <n> --json` (or `--since 14d --json`); report missing/invalid lifecycle index rather than estimating.
2. Inspect `outliers` via read-only `explorer` (`transcript_path`, `gh run view <id> --log-failed`, `comment_ids`).
3. Compare delivery, reverts and rework with `docs/spec.md` and the relevant active ADRs. Separate implementation mistakes from outdated decisions. Cite the observed result and the affected clause. Check the previous correction against its expected outcome. Mark missing evidence as unknown.
4. Summarize in `<= 30` lines: top 1–3 bottlenecks (`over-engineered` / `over-relaxed` / `stale-decision`), guardrail metrics (`issues_per_merged_pr`, `ci_jobs_per_closed_issue`, `weekly_revert_count`, `owner_touch_count`), wasted time/rounds, and exact levers.
5. Run the §1 target check and send the retro inline via `hc send` to the orchestrator for posting on the closed parent (`templates.md`). Open non-I1/I2 workflow or ADR-amendment issues (`gh issue create`, citing the decision, contrary evidence and the outcome to check at the next retro) under the active workshop batch; pause only I1/I2/production levers or contested product goals for the owner.
