# Templates

Write headings in the repository's documentation language (`.ai/harness/policy.json#documentation.language`; `follow-user` = user's language). Keep protocol header lines, field keys, paths, commands, and error codes exact.

| Meaning | English heading | 中文标题 |
|---|---|---|
| Outcome | Goal | 目标 |
| Observed state at a pinned base | Current state (main@sha) | 现状（main@sha） |
| Concrete work | Do | 要做的 |
| Module and files | Module and files | 模块与位置 |
| Changed component on capability map | Architecture slice | 架构切片 |
| Forbidden scope, invariants, deletes | Boundaries | 边界 |
| Proof | Acceptance | 验收 |
| Exclusions | Out of scope | 不做 |

## Plan data

GitHub native fields hold the plan (no duplicate prose `Depends on #<n>` lines):

| Fact | Authority | Write it with |
|---|---|---|
| Child of a parent | Sub-issue | `gh api graphql` mutation `addSubIssue` *(local-host hand-off if cloud returns HTTP 403 until #3880)* |
| Issue dependency | Blocked-by link | `gh api graphql` mutation `addBlockedBy` *(local-host hand-off if cloud returns HTTP 403)* |
| Release window / module / pattern | Milestone / `module:<id>` / `pattern:<key>` | `gh issue edit <n> --milestone <title> --add-label ...` |
| Optional plan tier | `tier:low`, `tier:medium`, or `tier:high` | `gh issue edit <n> --add-label tier:<tier>` *(ordinary diffs resolve to Low without `tier:low`)* |
| PR stack / issue link | PR base branch / `Closes #<n>` or `Refs #<n>` | `gh pr create --base <producer>` / PR body |
| Optional merge order, holds, seat limit | Plan block in newest `plan` comment | `rh board post plan` |

## Parent issue

```markdown
<one paragraph: why this work exists, source links at pinned SHA>

## Goal
<user-visible end state, 1–3 sentences>

## Children
| Order | Issue | Module | Outcome | Role / status |
|---|---|---|---|---|
| 1 | #<n> | <module id> | <outcome> | merged |
| 2 | #<n> | <module id> | <outcome> | writer <agent> · PR #<p> |
| 3 | #<n> | <module id> | <outcome> | unclaimed · waits for #<n> |
| 4 | #<n> | <module id> | <outcome> | unclaimed |

## Done when
- <observable end condition>
- Architecture model and docs/architecture/archimap.html match merged code (if boundaries changed).

## Decisions
<links to `decision` comments>
```

Allowed status values (closed set): `unclaimed`, `unclaimed · waits for #n`, `writer <agent> · active`, `writer <agent> · PR #p`, `merged` (Chinese: `待认领`, `待认领 · 等待 #n 合并`, plus the three active/PR/merged strings). The claim comment wins over the table. A parent `plan` comment is **optional** (used for large multi-PR batches with explicit `merge_order` or `holds`).

## Child issue

Title: `<module>: <outcome>` (or `<area> <phase>.<n>｜<module>：<outcome>（<IDs>）`).

````markdown
Source: <PRD or design link at pinned SHA>, requirement/scenario IDs <IDs>.

## Goal
<1–2 sentences, user-visible>

## Current state (main@<short-sha>)
- <what exists now, with file/symbol>

## Do
- <concrete change, failure cases with exact error codes>

## Module and files
- Change: <main files>
- Tests to extend: <test files>

## Architecture slice
Source: [<domain>/<capability>.md @ <sha>](https://github.com/<owner>/<repo>/blob/<sha>/docs/architecture/modules/<domain>/<capability>.md) §1.1.

```mermaid
flowchart LR
  p1_component_action_commands_skill_surface_catalog_a72c29bc["Skill Surface Catalog"]
  p1_component_action_commands_primary_c9e77bd1["Command Facades and Manifest"]:::component
  p1_component_action_commands_skill_surface_catalog_a72c29bc -->|"Read manifest.json as the single catalog authority"| p1_component_action_commands_primary_c9e77bd1
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef target fill:#FFF4D6,stroke:#B42318,stroke-width:2px,color:#5C3D0A
  class p1_component_action_commands_skill_surface_catalog_a72c29bc target
```

- Entry anchor: `entrypoint.action-commands.selection-projection` → `scripts/skill-surface-select.ts#main`.
- Sink anchor: `sink.action-commands.facades-for-selection` → `src/core/skill-surface/catalog.ts#facadesForSelection`.

## Boundaries
- Do not change: <other workers' active files, high-risk paths, public contracts>
- Invariants: <what must stay true>
- Delete in this PR: <retired functions, flags, files, superseded docs/adr/ADR-*.md>
- Compatibility: none. <old thing> is removed, not aliased.
- Early start: <allowed against <contract>, stacked draft until blocker merges | not allowed>

## Acceptance
- <observable check> (<scenario ID>)
- Negative: <what must NOT happen> (<scenario ID>)
- Verify: `<typecheck command>`; `<test command with files>`

## Out of scope
- <plausible addition> (owned by #<n>)
````

Copy the `## Architecture slice` only from the ArchContext-projected capability doc §1.1/§1.2 at the pinned base (highlight target with `classDef target` and `class <node ID> target`).

## PR body

````markdown
Closes #<issue>            <!-- one line per finished issue; Refs #<issue> for partial PRs -->

## Goal
<one sentence>

## Changes
- <change>
- Deleted: <old path removed in this PR>

## Architecture slice
<changed §1.1 excerpt when editing .archcontext/model/** or a capability entrypoint, else: Architecture slice unchanged, see #<issue>>
Source: [<domain>/<capability>.md @ <base sha>](https://github.com/<owner>/<repo>/blob/<base sha>/docs/architecture/modules/<domain>/<capability>.md) §1.1

## Verification
Run on `<sha>` (<os>, <runtime version>):
- `<command>` — <N pass, 0 fail>

## Test changes
<changed or removed assertions and why; "none" when none>

## Risk and rollback
Risk: <what could break first>. Rollback: `git revert --no-edit <squash-commit>` (default).
````

- Attach a changed architecture slice only when editing `.archcontext/model/**` or a capability entrypoint (`worker.md` §6.1); otherwise write `Architecture slice unchanged, see #<issue>`. Never commit a generated region (`.projection-manifest.json` and machine regions of `docs/architecture/modules/**` come from the rolling writer).
- Optional non-blocking sections (omit when empty): `## Acceptance check` (`- [x] <bullet> — <proof>`), `## Rule opportunity` (`Rule-opportunity: <theme-key> | example: <path>:<line> | check: <architecture|type|check|test> — <sentence>`), `## Harness friction` (`Harness-friction: <env|tool|rule|sop|budget> | surface: <path-or-command> — <sentence>`).
- Never put `Closes`/`Fixes`/`Resolves #<n>` inside quotes or code spans (`closing_references_mismatch`).

## Comments

Do not wrap posted comments in an outer fence: start with `repo-harness <kind>` on line 1. End hand-posted Herdr seat comments with `Seat: <seat id> <hc address>` (omit outside Herdr). Use `rh board post` for the 8 supported kinds (`plan`, `advisor-plan`, `decision`, `hold`, `release`, `disposition`, `question`, `release-set-go`):

```bash
rh board post <kind> --target <number> --fields-file <path> [--dry-run] [--json]
```

(`advisor` with `gh` is restricted by `assertBoardPostSeat` to `advisor-plan`, `decision`, `hold`, and `release-set-go`; invalid fields exit 2 `board_post_fields_invalid`.)

### issue claim

```text
repo-harness issue claim
Status: active                  # required: active
Role: writer                    # required: coordinator | writer | integrator
Slot: PR-1b                     # only for a named PR slot
Agent: <kind>, session <id>     # required
Runtime: <claude|codex|pi>      # required on a writer claim
Model: <model id>               # when seat config names a model
Branch: <type>/<issue>-<slug>   # required
Issues: #<a>, #<b>, #<c>        # on a bundle claim: every issue in the unit
Scope: <what this claim covers> # required
Not in scope: <what it leaves>  # required
Coordinator: <parent claim URL> # required on a dispatched writer claim
Dispatch reading: <per account> # orchestrator.md §7.1
Prior claim: <comment URL>      # required on a handoff
```

`issue claim` is seat-only. The coordinator posts it, including the claim of each dispatched worker (`author_association` is `OWNER`, `MEMBER`, or `COLLABORATOR`; anyone else's claim is a request). Missing required fields (`Status`, `Role`, `Agent`, `Branch`, `Scope`, `Not in scope`, plus `Runtime`/`Coordinator` for writers and `Prior claim` for handoffs) make a claim invalid: release with `Status: released` and repost cleanly.

### issue claim status

```text
repo-harness issue claim status
Claim: <claim comment URL>
Status: ready for review; claim remains active   # | blocked; claim remains active | released | done
PR: #<p> head <sha>
CI: <success | failing <job> | pending>
Next: <what happens next, who acts>
```

### boundary question

Post via `rh board post question` (`to`, `claim`, `blocker`, `evidence`, `options`, `holding`):

```text
repo-harness boundary question
To: coordinator
Claim: <claim comment URL>
Blocker: <one sentence>
Evidence: <file/symbol, command and short output>
Options: <A ...> | <B ...>
Holding: no code outside the boundary until answered
```

### scope change

```text
repo-harness scope change
Re: <boundary question URL, or "coordinator decision">
Changed: <which issue section, old → new>
Why: <reason>
Affects: #<n>, #<m>
```

### decision

Post via `rh board post decision` (`re`, `decision`, `why`, `applies_to`; reserve `Re: <question URL>` for the coordinator's confirming decision — advisor proposals use `Re: parent`):

```text
repo-harness decision
Re: <comment URL or "parent">
Decision: <one sentence>
Why: <reason and evidence>
Applies to: #<a>, #<b>
```

For a trigger challenge (`orchestrator.md` §8), post the decision on the PR first, then send the challenge text with `rh mail send --repository-id <repository_id> --thread-id pr:<pr>:<seat> --role gatekeeper --purpose coordinate --body '<text>' --message-id <id>` (`<seat>` is `gatekeeper` or `reviewer`):

```text
Challenge for <ids>: <sentence>. Write the trigger again for a default environment, or rate the finding by the bar. Reply with the full receipt after RECEIPT-JSON.
```

### advisor-plan (optional, large batches)

Post via `rh board post advisor-plan` (`baseline`, `summary`, `bundle_audit`, `merge_strategy`, `source_verified`, optional `supersedes`, `block`):

```text
repo-harness advisor-plan
Baseline: main@<sha>
Summary: <one-line dispatch or triage summary>
Bundle audit: <verified [[#a, #b]] units or reason singletons stay separate>
Merge strategy: <R9 sequential direct merge vs per-PR merge plan>
Source verified: <checked source paths and symbols>
Supersedes: <previous advisor-plan URL>   # omit when absent
```

```json
{"protocol": 1, "kind": "repo-harness.advisor-plan", "ready_to_dispatch": ["#101: <unit>"], "blocked": ["#102: <reason>"], "ready_to_review_or_merge": ["PR #201: <state>"], "needs_owner": ["none"]}
```

### Batch retro (optional, on closed parent)

Deliver `<= 30` lines inline via `hc send` from `advisor` to `orchestrator` for posting on the closed parent (`advisor.md` §5): parent/window, top 1–3 bottlenecks (`over-engineered`/`over-relaxed`), wasted time/rounds, exact levers.

### plan

Optional parent plan comment posted via `rh board post plan` (`coordinator`, `baseline`, `supersedes`, optional `adopts`, `block`). `decodePlanBlock` in `src/core/board/plan-block.ts` validates the single fenced `json` block (`protocol: 3`):

```text
repo-harness plan
Coordinator: <coordinator claim URL>
Baseline: main@<sha>
Supersedes: <previous plan URL>   # omit on the first plan
Adopts: <advisor-plan URL>        # optional; without Adopts:, plan.merge_order governs
```

```json
{"protocol": 3, "kind": "repo-harness.plan", "merge_order": [[101, 102], 103], "holds": [{"issue": 103, "reason": "waits for the owner"}], "seat_limits": {"worker": 4}}
```

Each `merge_order` entry is one issue or bundle `[a, b]` (each issue once). Always post a new comment with `Supersedes:` rather than editing an old plan.

### handoff

```text
repo-harness handoff
Role: writer | head owner | coordinator | integrator
From: <agent identity>, claim <URL>
To: <agent identity>
Authority: <owner instruction or prior holder release>
State: branch <name>, head <sha>, done <...>, left <...>
Next command: <exact command>
```

### acceptance claim (on the PR)

```text
repo-harness acceptance claim
Role: acceptor
Seat: <gatekeeper | reviewer>
Round: <n>
Subject: <head sha>
Tier: low | medium | high
Agent: <kind and model>, read-only
```

### acceptance record (on the PR)

Written by `rh review publish` / `rh review collect` (`acceptor.md` §4–§5):

```text
repo-harness acceptance record
Claim: <acceptance claim URL>
Seat: <gatekeeper | reviewer>

| Round | Role | Subject | Verdict |
|---|---|---|---|
| <n> | <harness> (<model> or unobserved), read-only | `<full subject sha>` | <PASS or FAIL>: <finding counts or none> |

Model relation: <different-family | same-family | unknown>

Findings:

- <P0 or P1> <id> at <path>:<line>: trigger: <trigger>; <evidence> -> <fix>
- P2 <id> at <path>:<line>: <evidence> -> <fix>
- P3 <id>: <message>
- none
```

### acceptance disposition (on the PR, coordinator only)

Post via `rh board post disposition` (`record`, `subject`, `findings`, `decision`) to clear a `FAIL` row when a `decision` resolves every finding ID:

```text
repo-harness acceptance disposition
Record: <FAIL acceptance record comment URL>
Subject: <full subject sha of the FAIL row>
Findings: <finding ids, comma separated>
Decision: <comment URL of the decision that resolves them>
```

### review reply (in the PR review thread)

```text
repo-harness review reply
Agent: <kind>, session <id>
Disposition: fixed <sha> | disputed | rejected | noted
             | confirmed fixed in round <n> on <sha>
Why: <reason; for fixed, failing base test; for confirmed, acceptance record URL>
```

Writers reply `fixed <sha>` or `disputed` without resolving; coordinators reply `rejected` or `noted` (for P2, `acceptor.md` §2.2) and resolve; `rh review publish` writes `confirmed` replies.

### review-bot reference (plain PR comment, coordinator)

```text
Review-bot reference: <comment id or thread> adopt|decline|outdated: <reason>
Review-bot reference: no findings at <sha>: no action
```

### unblocked

```text
repo-harness unblocked
To: head owner #<p>
Merged: #<dep> as <merge sha>; main is <sha>
Next: run `git merge-tree --write-tree origin/main <head>`. Clean: retarget to main (`gh pr edit <n> --base main`) before pushing and mark ready (`gh pr ready <p>`). Conflict: merge main once (no force push), then post integration status
```

### merge hold / release set go / merge hold released

Post holds with `rh board post hold` (scoped parent/stop hold with optional `issues` + `reason`, OR non-blocking park with `--park <high_security_uncertain|deployment_request|owner_question>` + `--reason` and optional `--default`/`--after` on `owner_question` only; never combine `issues` and `park`):

```text
repo-harness merge hold
Issues: #<a> #<b>
Reason: <the stop decision, and who made it>
```

```text
repo-harness merge hold
Category: owner_question
Non-blocking: true
Default: <optional canonical default; paired with After on owner_question only>
After: <optional duration such as 30m, 24h, 7d>
Reason: <one-line decision needed>
Recommendation: <optional recommendation>
```

```text
repo-harness release set go
Reason: <release-set GO question for the owner>
Recommendation: <optional recommendation>
Deadline: <optional ISO-8601 UTC timestamp; or After: <duration>>
```

Clear parent/issue holds with plain `rh board post release` (`Reason:` only), and clear path-required PR parks with paired `category` + exact full `subject` (`head_sha`) on the non-truncated PR thread (`orchestrator.md` §9.4):

```text
repo-harness merge hold released
Reason: <the release decision, and who made it>
```

```text
repo-harness merge hold released
Category: high_security_uncertain
Subject: <full head sha>
Reason: <the release decision, and who made it>
```

### integration status (on the PR)

Conflict merge status (head owner) or merge result (integrator after `rh publication merge`; write `Merge SHA:` and `Revert:` on exit 0 only):

```text
repo-harness integration status
Re: <unblocked or request URL>
Head: <new sha>, parents <accepted sha> + main <sha>
Delta: <files changed by main merge; "none beyond main">
Checks: <commands and results>; CI <state>
Review: <delta check rows needed (`acceptor.md` §2.2)>
```

```text
repo-harness integration status
Re: <PR URL>
To: <owner | head owner #<p>>
Merge: exit <0|3|4|5|6> <merged | acceptance_merge_off | <error> | merge_outcome_unknown | provider_rejected>
Merge SHA: <merge_commit_sha>, parent <parent_sha>
Revert: <revert command from output>
Detail: <exit 3: "PR ready, owner merges" | exit 4: blockers | exit 5, 6: error>
```

## Dispatch packet

`rh board dispatch` sends the packet; `Authority:` quotes `WORKER_AUTHORITY` in `src/effects/board/seats-dispatch/dispatch.ts` verbatim (`tests/board-dispatch.test.ts` enforces parity):

```text
Role: worker (read references/worker.md of repo-harness-issue-flow)
Goal: <one sentence>
Closes: #<a>, #<b>, #<c>        # one "Closes #<n>" line per issue in the PR body
Slot: <PR slot or "whole bundle">
Files: <primary responsibility and write scope>
Decisions: <design choices already made>
Non-goals: <what the PR does not add>
Test: <targeted local typecheck, build, and affected tests; leave full suites and repo-declared host-sensitive hazards to CI>
Rounds: review rounds follow acceptor.md §2.2 (up to 3, round 3 is a focused fix check)
Stop: <unlisted I1/I2/high-risk path, another worker's active files, genuine contract ambiguity, release>
Worktree: /tmp/<repo>-wt-<issue>-<slug> on <type>/<issue>-<slug> from origin/main
Model: <model>
Report: rh mail send --repository-id <repository_id> --role orchestrator --purpose report --body 'DONE <PR> <head>' --message-id <id> (omit --thread-id); questions: rh ask "<question>" --boundary <kind> --issue <n> (owner-only boundaries stay with the owner in the orchestrator pane)
Authority: implement, push the PR branch as soon as checks pass, open the PR, run your own fix rounds. No merge, no deletion outside the issue, no credentials.
```

Choose `Report:` `--message-id <id>` before the first send and keep it. A `mail_recipient_relaunching` refusal stores no content. Keep the error and retry only that proved non-admission with the same ID, never an uncertain action. A timeout or unconfirmed failure can have stored the message: keep the explicit ID and error evidence, report the unknown outcome for reconciliation, do not resend it (also not under a new ID), and do not replay the action. A sender cannot query a sent message with `rh mail read`, even with the ID, because read is recipient only. The bound recipient orchestrator can use `rh mail read <message-id>` to verify uncertain ACK or `processed` and must not repeat the underlying work. A native `codex` worker reports only its local result's relative path and SHA-256 digest.

Optional concise reminder when not in the issue:

```text
- Open the PR ready by default (`gh pr create`); use `--draft` only when stacked on an unmerged producer branch.
- Run targeted local checks once before push; record commands and outcomes under `## Verification`.
- A second identical CI failure is not a flake: classify it once (diff, infrastructure, main side).
- `Affected coverage is unknown for: <paths>` is a map bug: fix the consumer edge or test import.
```
