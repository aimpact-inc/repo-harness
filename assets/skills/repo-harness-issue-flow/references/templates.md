# Templates

Write headings in the repository's documentation language
(`.ai/harness/policy.json#documentation.language`; `follow-user` means the
user's language). Keep the comment header lines, field keys, issue
numbers, paths, commands and error codes as written here. Agents search
for them.

| Meaning | English heading | 中文标题 |
|---|---|---|
| Outcome | Goal | 目标 |
| Observed state at a pinned base | Current state (main@sha) | 现状（main@sha） |
| Concrete work | Do | 要做的 |
| Module and files | Module and files | 模块与位置 |
| The changed component on the capability map | Architecture slice | 架构切片 |
| Forbidden scope, invariants, deletes, compatibility | Boundaries | 边界 |
| Proof | Acceptance | 验收 |
| Exclusions | Out of scope | 不做 |

## Plan data

GitHub native fields hold the plan. Never write a second copy in a body or
a comment.

| Fact | Authority | Write it with |
|---|---|---|
| Child of a parent | Sub-issue of the parent | `gh api graphql` mutation `addSubIssue(input: {issueId: <parent node id>, subIssueId: <child node id>})` |
| Issue dependency | Blocked-by link on the blocked issue | `gh api graphql` mutation `addBlockedBy(input: {issueId: <blocked node id>, blockingIssueId: <blocker node id>})` |
| Release window | Milestone | `gh issue edit <n> --milestone <title>` |
| Issue module | One `module:<id>` label with the architecture module ID | `gh issue edit <n> --add-label module:<id>` |
| Defect pattern | At most one `pattern:<key>` label with the theme key from `tasks/lessons.md` | `gh issue edit <n> --add-label pattern:<key>` |
| Plan tier | One label `tier:low`, `tier:medium` or `tier:high` | `gh issue edit <n> --add-label tier:<tier>` |
| PR stack | The PR base branch | `gh pr create --base <producer branch>`, later `gh pr edit <p> --base main` |
| PR to issue | `Closes #<issue>` or `Refs #<issue>` in the PR body | the PR body template |
| Merge order, holds, seat limit | The plan block in the newest `plan` comment | the `plan` template |

`gh issue view <n> --json number,id` gives the node id. A body line such
as `Depends on #<n>` is not a dependency. Nothing reads it. `addSubIssue` and
`addBlockedBy` use `gh api graphql`, which returns HTTP 403 in hosted cloud
containers until #3880 lands; hand off those two link mutations to the local
host when GraphQL is refused (`coordinator-gh.md` §4, §6).

## Parent issue

```markdown
<one paragraph: why this program exists, source documents with pinned-SHA links>

## Goal
<the user-visible end state, 1–3 sentences>

## Children
| Order | Issue | Module | Outcome | Role / status |
|---|---|---|---|---|
| 1 | #<n> | <module id> | <outcome> | merged |
| 2 | #<n> | <module id> | <outcome> | writer <agent> · PR #<p> |
| 3 | #<n> | <module id> | <outcome> | unclaimed · waits for #<n> |
| 4 | #<n> | <module id> | <outcome> | unclaimed |

## Done when
- <observable end condition>
- Architecture model and docs/architecture/archimap.html match the merged code.

## Decisions
<filled by `decision` comments; list their links here when the parent is edited>
```

The role/status column uses only these values: `unclaimed`,
`unclaimed · waits for #n`, `writer <agent> · active`,
`writer <agent> · PR #p`, `merged`. A Chinese-language repository
writes `待认领`, `待认领 · 等待 #n 合并`, `writer <agent> · active`,
`writer <agent> · PR #p`, `merged`. The claim comment wins over the
table. The coordinator corrects the table after each claim or status
change. The sub-issue list is the authority for membership. The table is a
view of it, and the plan block holds the merge order.

A parent with more than two children gets a `plan` comment before
dispatch (`plan`, below). A parent with two children or fewer needs none.

## Child issue

Title: `<module>: <outcome>` or `<area> <phase>.<n>｜<module>：<outcome>（<IDs>）`.

````markdown
Source: <PRD or design link at pinned SHA>, requirement and scenario IDs <IDs>.

## Goal
<one or two sentences, user-visible>

## Current state (main@<short-sha>)
- <what exists now, with file:line>

## Do
- <concrete change: route, function, file, status code, scenario ID>
- <each failure case with its exact error code or message>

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
- Do not change: <files, modules, public contracts>
- Invariants: <what must stay true>
- Delete in this PR: <old functions, flags, routes, files, superseded docs/adr/ADR-*.md files or clauses>
- Compatibility: none. <old thing> is removed, not aliased.
- PR slots: <only when split in advance: PR-1a <scope>, PR-1b <scope>>
- Early start: <allowed against <contract>, the PR stays draft until its blockers merge | not allowed>

## Acceptance
- <observable check> (<scenario ID>)
- Negative: <what must NOT happen> (<scenario ID>)
- Verify: `<typecheck command>`; `<test command with files>`

## Out of scope
- <plausible addition> (owned by #<n>)
````

The slice has one source: the capability document that ArchContext projects
at the pinned base. Copy §1.1 from it, with the classDef lines that the
copied nodes use. Keep the target component and its direct neighbours, and
delete the other nodes. Delete the `:::component` marker from the target
node line, add `classDef target …` after the copied classDef lines, then
add `class <node ID> target`. Take the entrypoint and `file#symbol`
anchors from §1.2 of the same document. Never draw a slice from the
archimap, a source scan or memory.

The child has no dependency section. Its parent, blockers, milestone and
tier are GitHub fields (Plan data, above).

## PR body

````markdown
Closes #<issue>            <!-- one line for each bundle issue; Refs #<issue> for a non-final PR of the issue -->

## Goal
<one sentence, from the issue>

## Scope
<module and files; what is explicitly not in this PR>

## Changes
- <change>
- Deleted: <old path removed in this PR>

## Architecture slice
<the changed §1.1 excerpt with `classDef target` and `class <node ID> target`, or: Architecture slice unchanged, see #<issue>>
Source: [<domain>/<capability>.md @ <base sha>](https://github.com/<owner>/<repo>/blob/<base sha>/docs/architecture/modules/<domain>/<capability>.md) §1.1

## Verification
Run on `<sha>` (<os>, <runtime version>):
- `<command>` — <N pass, 0 fail>

## Acceptance check
- [x] <top-level acceptance bullet> — <test name, command or file:line>
- [ ] <top-level acceptance bullet> — deferred: <reason and owning issue #<n>>

## Test changes
<each changed or removed assertion and why; "none" when none>

## Risk and rollback
Risk: <what could break first>. Rollback: `git revert <squash-commit>`.

## Rule opportunity
Rule-opportunity: <theme-key> | example: <path>:<line> | check: <architecture | type | check | test> — <one sentence>

## Harness friction
Harness-friction: <env|tool|rule|sop|budget> | surface: <path-or-command> — <one sentence observed friction>
````

`## Rule opportunity` is optional and experimental (#3257). Omit the
section when there is none. Write one marker line for each defect class
that a rule could stop. `<theme-key>` has the form of `Mistake pattern`:
lowercase words joined by `-`; use a key that `rh rules status` prints
when one fits. `example: <path>:<line>` names the place of the mistake.
`check` names the highest ladder level that works: `architecture`, `type`,
`check` (a check whose error names the fix) or `test`. Do not default to
`check`. No verdict, check or merge condition reads the section.

`## Harness friction` is optional and non-blocking. Omit the section when no
friction occurred. Write one `Harness-friction:` line per observed friction
point with category `env`, `tool`, `rule`, `sop` or `budget`, a non-empty
`surface:` path or command, an em-dash (`—`) surrounded by spaces, and one
sentence stating the observed friction. No verdict, check or merge condition
reads or blocks on this section.

Attach the changed slice when this PR changes `.archcontext/model/**` or a
capability entrypoint. Produce it as `worker.md` §6.1 says: apply the
`plan` preview to a scratch copy of the document, then take §1.1.
Otherwise write the one line `Architecture slice unchanged, see #<issue>`.
Never commit a generated region. `.projection-manifest.json` and the
machine regions of `docs/architecture/modules/**` come from the rolling
writer, not from this PR.

A PR stacked on a producer PR sets its base to the producer's branch. The
body names no PR dependency.

Populate `## Acceptance check` whenever any closed issue includes a
`## Acceptance` section: include one line per top-level `- ` bullet across all
closed issues (excluding `Verify:` command lines and nested sub-bullets),
formatted `- [x] <bullet> — <test name, command or file:line>` or
`- [ ] <bullet> — deferred: <reason and owning issue #<n>>`. Omit the section
only when no closed issue defines `## Acceptance`.

Write a closing keyword (`Closes`, `Fixes`, `Resolves`) followed by an
issue number only for the issues that the PR closes, and never in a code
span or a quote. The squash commit message on main is plain text, so a
keyword in a code span can close an issue there even when the PR link list
ignores it. `rh publication merge` refuses the mismatch
(`closing_references_mismatch`).

## Comments

Every protocol comment starts with its header line. Fields come next, then
at most a short body. The fence around a template in this file marks the
template only. Do not wrap the posted comment in a fence: its first line is
the header. A fence that the template itself requires in the body, such as
the plan block's JSON, stays.

Eight kinds have a command that writes them: `plan`, `advisor-plan`,
`decision`, `merge hold`, `merge hold released`, `acceptance disposition`,
`boundary question`, and `release set go`. Post them with `rh board post` and
keep the templates below as the field reference:

```bash
rh board post <plan|advisor-plan|decision|hold|release|disposition|question|release-set-go> --target <issue-or-pr-number> --fields-file <path> [--dry-run] [--json]
```

`--fields-file` holds one JSON object. Its keys are the field names of the
matching template, in lower snake case (`coordinator`, `baseline`,
`supersedes`, `summary`, `bundle_audit`, `merge_strategy`, `source_verified`,
`issues`, `park`, `default_action`, `after`, `recommendation`, `deadline`,
`category`, `reason`, `record`, `subject`, `findings`, `re`, `decision`, `why`,
`applies_to`, `to`, `claim`, `blocker`, `evidence`, `options`, `holding`);
`plan` and `advisor-plan` also take `block`, the matching JSON block object.
For a parked `hold` or `release-set-go`, you may pass CLI flags instead of
`--fields-file`:
`rh board post hold --target <issue-or-pr-number> --park <category> --reason "<text>"`
(plus optional `--recommendation "<text>"`, and only when `--park owner_question`
either paired `--default <action> --after <duration>` or `--deadline <iso>`),
or `rh board post release-set-go --target <issue-or-pr-number> --reason "<text>"`
(plus optional `--recommendation "<text>"` and `--deadline <iso>` or `--after <duration>`).
`assertBoardPostSeat` restricts `REPO_HARNESS_SEAT=advisor` to `advisor-plan`,
`decision`, `hold`, and `release-set-go` only when
`REPO_HARNESS_SEAT_TOOLS` includes `gh`; `plan`, `release`, `disposition`,
`question`, or any `rh board post` from `advisor` without `gh`, fails closed
with `board_write_seat_refused`. The command
renders the comment, decodes the rendered text with the parser of the board,
and posts it only when that parser accepts it. An unknown key, a missing
required field or a wrong type exits 2 with `board_post_fields_invalid:
<key>: <reason>`; text that the parser refuses exits 1 with
`board_post_roundtrip_failed`. Neither case posts anything. `plan` also
needs `supersedes` when the thread holds a plan already: the URL of that
plan comment. `--dry-run` prints the checked comment and posts nothing.

### issue claim

```text
repo-harness issue claim
Status: active                  # required: active
Role: writer                    # required: coordinator | writer | integrator
Slot: PR-1b                     # only for a named PR slot
Agent: <kind>, session <id>     # required
Runtime: <claude|codex|pi>      # required on a writer claim
Model: <model id>               # on a dispatched writer claim when the seat config names a model
Branch: <type>/<issue>-<slug>   # required
Issues: #<a>, #<b>, #<c>        # on a bundle claim: every issue of the bundle, this issue included
Scope: <what this claim covers> # required
Not in scope: <what it leaves>  # required
Coordinator: <parent claim URL> # required on a dispatched writer claim
Dispatch reading: <per account> # on a dispatch: orchestrator.md §7.1
Prior claim: <comment URL>      # required on a handoff
```

`Status`, `Role`, `Agent`, `Branch`, `Scope` and `Not in scope` are
required. A writer claim, a handoff claim included, also requires
`Runtime:`, the runtime of the writer seat. A dispatched writer claim also
requires `Coordinator`, the coordinator's own claim URL. When the seat config
names a model, dispatch adds `Model:`, the writer seat's model id. When the
seat has no model, dispatch omits `Model:` and the claim is still valid. The
board reads the family of `Model:` (`modelFamily`) as the writer's model
family for the Medium review seat (`orchestrator.md`, `board review`). With
no `Model:` line, the writer family is unknown and the board selects no
Medium review seat. A handoff claim also requires `Prior claim`. A claim
without any required field is invalid. The coordinator reads its claim back; when a
field is missing it posts `issue claim status` with `Status: released`,
then one complete claim. It names the missing fields in a `To: <agent>`
comment and does not dispatch until the corrected claim is on the board.

Every template below ends with the line `Seat: <seat id> <hc address>` when a seat posts it by hand. The line is a reader trace; no decoder reads it. The `review start` marker keeps its own `Seat:` field and takes no second line. Outside Herdr (for example a `gh`-only coordinator), omit `<hc address>` or the line.

`issue claim` is seat-only. The coordinator posts it, including the
claim of each agent it dispatches. A bundle claim
(`rh board dispatch` for a bundle unit of the plan) puts one claim with the same
`Agent:`, `Branch:` and `Issues:` line on each open issue of the unit. The board
reads `Issues:` as one writer for the whole bundle (attention rules A4, A12
and A13, and the blocked-by merge order of a parent without a plan; with a
plan, the plan unit decides the merge order); a line that does not parse or omits its own
issue makes the claim unknown. Such a claim names the agent in
`Agent:` and the coordinator's own claim in `Coordinator:`. Any other
agent's claim is a request, not a claim role. A claim is valid only from an
account whose `author_association` is `OWNER`, `MEMBER` or
`COLLABORATOR`; GitHub is the only source of that permission.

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

Post it with `rh board post question`; the fields are `to` (`coordinator`),
`claim`, `blocker`, `evidence`, `options` and `holding`.

```text
repo-harness boundary question
To: coordinator
Claim: <claim comment URL>
Blocker: <one sentence>
Evidence: <file:line, command and short output>
Options: <A ...> | <B ...>
Holding: no code outside the boundary until answered
```

### scope change

```text
repo-harness scope change
Re: <boundary question URL, or "coordinator decision">
Changed: <which issue section, old → new>
Why: <reason>
Affects: #<n>, #<m>   # every issue whose boundary or dependency moved
```

### decision

Post it with `rh board post decision`. In JSON, `re` is `'parent'` or a
comment URL and `applies_to` is a non-empty list of unique positive issue
numbers. Reserve `Re: <question comment URL>` strictly for the **coordinator's**
confirming `repo-harness decision`, because any `Re:` matching a question URL
immediately resolves that question in `openQuestions` and silences `A16`.
Advisor decision proposals must set `Re: parent` and cite any question URL
inside `Why:` until the coordinator confirms.

```text
repo-harness decision
Re: <comment URL or "parent">
Decision: <one sentence>
Why: <reason and evidence>
Applies to: #<a>, #<b>
```

`plan`, `decision`, `scope change`, `unblocked` and `issue claim`
are seat-only. Only the active coordinator holder posts them (`advisor` may
post `decision` proposals or `orch-adv` intake sign-offs via `rh board post
decision`, which take effect when confirmed by the coordinator). Another
agent's comment of one of these kinds takes effect only when the
coordinator confirms it.

For a trigger challenge, post the decision on the PR first. In `Decision`,
name the review seat, subject SHA and finding IDs. In `Why`, quote the bar
sentence that the trigger does not meet. Then send this text to the seat:

```text
Challenge for <ids>: <sentence>. Write the trigger again for a default environment, or rate the finding by the bar. Reply with the full receipt after RECEIPT-JSON.
```

### advisor-plan

With `gh` granted, post dispatch plans and triage proposals directly to GitHub
Board with `rh board post advisor-plan --target <n> --fields-file <path>`
(never write `/tmp` plan shadow files; when `gh` is disabled on `advisor`, send
the structured fields, `block`, and any validated manifest JSON inline via
`hc send` to the orchestrator for GitHub posting). JSON fields:
`baseline` (`<branch>@<sha>`), `summary`, `bundle_audit` (`[[#a, #b]]` bundling
audit), `merge_strategy` (sequential direct merge via `R9` vs per-PR merge evaluation),
`source_verified` (raw-source verification evidence), optional `supersedes`
(previous `advisor-plan` URL or `null`), and `block` (`protocol: 1`,
`kind: "repo-harness.advisor-plan"`, and string arrays `ready_to_dispatch`,
`blocked`, `ready_to_review_or_merge`, `needs_owner`). Whenever triage changes
are proposed for `rh board triage-apply --manifest <path>`, name the exact
`rh board triage-check`-validated `/tmp/rh-triage/<repo>-<parent>.json` path
in `Summary:` or `Bundle audit:` (or send the exact manifest JSON inline via
`hc send` when `edit` or `gh` is disabled). Missing or blank `bundle_audit`,
`merge_strategy`, or `source_verified` fails closed with
`board_post_fields_invalid`. After posting with `gh`, send pointer-only
`[rh-notice] advisor-plan <repository id> <comment-url>` to the orchestrator.

```text
repo-harness advisor-plan
Baseline: main@<sha>
Summary: <one-line dispatch or triage summary>
Bundle audit: <verified [[#a, #b]] units or reason singletons stay separate>
Merge strategy: <R9 sequential direct merge vs per-PR merge plan>
Source verified: <checked source paths and symbols>
Supersedes: <previous advisor-plan URL>   # omit when absent
Unavailable scopes: <comma-separated scopes>   # auto-emitted when context reads degrade; omit when absent
```

```json
{"protocol": 1, "kind": "repo-harness.advisor-plan", "ready_to_dispatch": ["#101 [tier:medium]: <unit>"], "blocked": ["#102: <reason>"], "ready_to_review_or_merge": ["PR #201: <state or R9 sequential merge order>"], "needs_owner": ["<I1/I2/deployment item or none>"]}
```

### Batch retro (on the closed parent issue)

Deliver batch retrospectives (`<= 30` lines) inline via `hc send` from
`advisor` to the orchestrator, and have the orchestrator post the retro comment
on the closed parent issue on GitHub Board (`advisor.md` §5; never write local
`/tmp` retro shadow files and never run raw `gh issue comment` from `advisor`).
Include the retro window/parent, top 1–3 bottlenecks with mechanism
(`over-engineered` / `over-relaxed`), wasted minutes/rounds, exact levers, and
note non-I1/I2 workflow levers routed into `orch-adv` dual-signoff intake.

### plan

Post it with `rh board post plan`. The fields are `coordinator`, `baseline`,
`supersedes`, optional `adopts`, and `block`; the block comes below.

```text
repo-harness plan
Coordinator: <coordinator claim URL>
Baseline: main@<sha>
Supersedes: <previous plan URL>   # omit on the first plan
Adopts: <advisor-plan URL>        # optional; without Adopts:, plan.merge_order governs
```

After the fields comes exactly one fenced `json` block: the plan block.
`decodePlanBlock` in `src/core/board/plan-block.ts` of repo-harness defines
its protocol and fields (merge order, holds, seat limit).

```json
{"protocol": 3, "kind": "repo-harness.plan", "merge_order": [[101, 102], 103], "holds": [{"issue": 103, "reason": "waits for the owner"}], "seat_limits": {"worker": 4}}
```

Each `merge_order` entry is one unit: an issue number, or an array of two
or more issue numbers that one worker takes as one bundle (one seat, one
worktree, one PR). An issue appears once in the whole order. The units
merge in this order; the issues of one unit merge together. A protocol 2
block is refused: post the plan again with `rh board post plan`.
`rh board --parent <n>` (and `rh board read --parent <n>`) decodes the newest
plan and fails on an invalid block. The block holds no dependency,
membership or tier: those are GitHub fields (Plan data, above).

The coordinator posts a `plan` on a parent with more than two children
before dispatch. A plan change is a new comment with `Supersedes:`. Never
edit the old plan. `rh board dispatch --parent <n>` honors an `advisor-plan`'s
`ready_to_dispatch` order only when the active coordinator `plan` carries
`Adopts: <advisor-plan URL>` (`"adopts": "<advisor-plan URL>"` in the
`rh board triage-apply` manifest or `rh board post plan` across initial `plan v1`
or superseding `plan v2`); without `Adopts:`, `plan.merge_order` governs.

### handoff

```text
repo-harness handoff
Role: writer | head owner | coordinator | integrator
From: <agent identity>, claim <URL>
To: <agent identity>
Authority: <the owner's instruction, quoted, or the prior holder's release>
State: branch <name>, head <sha>, done <...>, left <...>
Next command: <exact command>
```

The coordinator then posts the receiver's `issue claim` with
`Prior claim:`.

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

```text
repo-harness acceptance record
Claim: <acceptance claim URL>
Seat: <gatekeeper | reviewer>

| Round | Role | Subject | Verdict |
|---|---|---|---|
| <n> | <harness> (<model> or unobserved), read-only | `<full subject sha>` | <PASS or FAIL>: <finding counts, for example 1 P2, 2 P3, or none> |

Model relation: <different-family | same-family | unknown>

Findings:

- <P0 or P1> <id> at <path>:<line>: trigger: <trigger>; <evidence> -> <fix>
- P2 <id> at <path>:<line>: <evidence> -> <fix>
- P3 <id>: <message>
- none
```

Every review writes this record, one row per review. The fields are `Seat`
(`gatekeeper` or `reviewer`, written by `rh review publish` /
`rh review collect`), `Round`, `Role`, `Subject` (the full head SHA
in backticks), `Verdict` (`PASS` or `FAIL`, a colon, then the finding
counts) and the `Model relation` line. `rh review publish` writes it for
rounds 1 to 5 (`acceptor.md` §4). The board reads only this shape. A record
that it cannot read makes the PR state unknown, not accepted. The findings
section uses one line per finding or `- none` when the review has no findings.

### Review publish receipt

The seat writes one JSON object after `RECEIPT-JSON`. The protocol 3 fields
are listed below. The packet fills the round, head, tier and runtime.

```text
protocol: 3
kind: repo-harness-review-publish-receipt
round: <round>
subject_sha: <head sha>
risk_tier: low | medium | high
reviewer: { harness: <review runtime id>, actual_model: <model> | null }
verdict: PASS | FAIL
model_relation: different-family | same-family | unknown
summary: <one paragraph>
findings: [{ id, severity: P0 | P1, path, line, trigger, evidence, fix }
         | { id, severity: P2, path, line, evidence, fix }
         | { id, severity: P3, message }]
confirmed_fixed: [<review thread node id>]
```

Each P0 or P1 requires a non-empty `trigger`. Use `[]` for
`confirmed_fixed` when the review confirms no earlier fix.

### acceptance disposition (on the PR, coordinator only)

Post it with `rh board post disposition`; the fields are `record`,
`subject`, `findings` and `decision`.

```text
repo-harness acceptance disposition
Record: <FAIL acceptance record comment URL>
Subject: <full subject sha of the FAIL row>
Findings: <finding ids, comma separated>
Decision: <comment URL of the decision that resolves them, for example a boundary answer>
```

The board ignores a FAIL row only when the disposition names its record and
subject and lists every finding ID of that record. One unresolved finding, or a
record whose `Findings:` bullets do not follow the record shape, keeps the row
failing. A later PASS record never clears a FAIL row by itself.

### review reply (in the PR review thread)

```text
repo-harness review reply
Agent: <kind>, session <id>
Disposition: fixed <sha> | disputed | rejected | noted
             | confirmed fixed in round <n> on <sha>
Why: <reason; for fixed, the test that fails on the base; for confirmed, the acceptance record URL>
```

The head owner replies `fixed` or `disputed` and leaves the thread open.
Only the coordinator replies `rejected`, or `noted` for a P2 that stays
in the review record (`acceptor.md` §2.2), then resolves the thread (`board.md` rule 5).
`rh review publish` writes the `confirmed` reply. It posts it on each
thread in the receipt's `confirmed_fixed` list and then resolves that
thread (`acceptor.md` §6). Nobody writes this disposition by hand.
A comment from a reviewer without a claim role, such as an
outside contributor, is optional input: the head owner or the coordinator
decides whether to adopt it, and answers with the same reply. A review bot
comment follows `acceptor.md` §2.3: the coordinator answers every one.

### review-bot reference (plain PR comment, written by the coordinator)

```text
Review-bot reference: <comment id or thread> adopt|decline|outdated: <reason>
Review-bot reference: no findings at <sha>: no action
```

`acceptor.md` §2.3 defines the decisions. It is not part of the
`acceptance record`.

### unblocked

```text
repo-harness unblocked
To: head owner #<p>
Merged: #<dep> as <merge sha>; main is <sha>
Next: run `git merge-tree --write-tree origin/main <head>`. Clean: retarget to main (`gh pr edit <n> --base main`) before your next push, and merge main nowhere. Conflict: merge main once (no force push), then post integration status
```

### merge hold (on the parent, an issue or a PR)

Post a hold with `rh board post hold`; the fields are `issues`, `park`,
`default_action`, `after`, and `reason`. Never combine `issues` and `park`
in one `--fields-file` (that fails closed with `board_post_fields_invalid`).

1. **Scoped parent hold or ordinary stop hold** (`issues` optional on parent,
   omitted on an issue or PR; `reason` required):

```text
repo-harness merge hold
Issues: #<a> #<b>
Reason: <the stop decision, and who made it>
```

2. **Non-blocking auto-pilot park on one PR or issue** (`park`:
   `high_security_uncertain`, `deployment_request`, or `owner_question`, plus
   `reason`, optional `recommendation`; or CLI shorthand
   `--park <category> --reason "<text>" [--recommendation "<text>"]`; never sets
   `Issues:`). When `park` is `owner_question`, you may also pass paired
   `default_action` and `after` (or `--default <action> --after <duration>`,
   such as `30m`, `24h`, `7d`) to render `Default:` and `After:`, or an explicit
   ISO-8601 `deadline` (`--deadline <iso>`, cannot combine with `after`);
   `default_action` and `after` are required together with a canonical action
   (`proceed`, `release`, `defer`, `shelve`, `keep_held`) and fail closed on
   `high_security_uncertain`, `deployment_request`, or non-parked holds:

```text
repo-harness merge hold
Category: owner_question
Non-blocking: true
Default: <optional canonical default action; paired with After on owner_question only>
After: <optional relative duration such as 30m, 24h, 7d; paired with Default on owner_question only>
Reason: <the one-line decision needed>
Recommendation: <optional recommended choice>
Deadline: <optional ISO-8601 UTC timestamp; owner_question only, mutually exclusive with After>
```

### release set go (on the parent, an open issue, or an open PR)

Post with `rh board post release-set-go --target <n> --reason "<text>" [--recommendation "<text>"] [--deadline <iso> | --after <duration>]`
(or `--fields-file`). Never carries a `Default:` action. Closed only by a
strictly newer write-access `repo-harness decision` whose `Re:` names its
comment URL.

```text
repo-harness release set go
Reason: <the release-set GO question for the owner>
Recommendation: <optional recommendation>
Deadline: <optional ISO-8601 UTC timestamp; or After: <duration>>
```

`Issues:` is for the parent only; without it, the hold covers every item of the
thread. `rh board merge` reads it (`coordinator-gh.md` §9.3, `orchestrator.md` §9.4).

Post a release with `rh board post release` using the form that matches the
thread:

1. **Plain release (parent holds, ordinary stops, and issue holds including
   parks posted on an issue thread)** (`reason` only; omitting `category` and
   `subject`):

```text
repo-harness merge hold released
Reason: <the release decision, and who made it>
```

2. **Category-and-subject bound PR park release (PR threads only)** (required
   to clear a path-required auto-pilot PR park on a complete, non-truncated PR
   thread; requires paired `category` and full `subject` `head_sha` plus
   `reason` — passing only one of `category` or `subject` fails closed with
   `board_post_fields_invalid`, a plain `Reason:`-only release never clears a
   path-required PR park, and a bound release posted on an issue thread leaves
   the issue hold active):

```text
repo-harness merge hold released
Category: high_security_uncertain
Subject: <full head sha>
Reason: <the release decision, and who made it>
```

### integration status (on the PR)

```text
repo-harness integration status
Re: <unblocked or request URL>
Head: <new sha>, parents <accepted sha> + main <sha>
Delta: <files changed by the merge of main; "none beyond main">
Checks: <commands and results>; CI <state>
Review: <delta check rows needed for the new head (`acceptor.md` §2.2)>
```

Merge result (integrator, after `rh publication merge`):

```text
repo-harness integration status
Re: <PR URL>
To: <owner | head owner #<p>>
Merge: exit <0|3|4|5|6> <merged | acceptance_merge_off | <error> | merge_outcome_unknown | provider_rejected>
Merge SHA: <merge_commit_sha>, parent <parent_sha>
Revert: <revert command from the output>
Detail: <exit 3: "PR ready, owner merges" | exit 4: the blockers | exit 5, 6: the error as it is>
```

Write `Merge SHA` and `Revert` only for exit 0. For exit 4, `<error>` is the
error code in the executor JSON.

## Dispatch packet

Send through the host channel. The issues stay the requirement authority:
the packet names them and adds the bundle decisions, so the worker asks no
design question. `rh board dispatch` sends this text. The `Authority:` line is `WORKER_AUTHORITY` in
`src/effects/board/seats-dispatch/dispatch.ts`, which is the single source: change the
constant first, then this quote. `tests/board-dispatch.test.ts` keeps them
equal.

```text
Role: worker (read references/worker.md of repo-harness-issue-flow)
Goal: <one sentence>
Closes: #<a>, #<b>, #<c>        # the PR body has one "Closes #<n>" line for each; "Closes #a, #b" closes only #a
Slot: <PR slot or "whole bundle">
Files: <exact file boundary>
Decisions: <design choices already made>
Non-goals: <what the PR does not add>
Test: <exact fast test command>
Rounds: at most 2 review rounds (acceptor.md §2.2)
Stop: <another owner's path, a contract outside the boundary, user data, credentials, a release>
Worktree: /tmp/<repo>-wt-<issue>-<slug> on <type>/<issue>-<slug> from origin/main
Model: <model>
Report: DONE <PR> <head> or BLOCKED <one question> to <coordinator channel>
Authority: implement, push the PR branch as soon as checks pass, open the PR, run your own fix rounds. No merge, no deletion outside the issue, no credentials.
```

Paste this checklist under the packet when the issue does not already
state it (`coordinator-gh.md` §2 and §8):

```text
- One concern and one module in this PR; ask for a split before acceptance, not after.
- Keep the PR draft until the verification evidence exists.
- Low or docs-only: put the commands and outcomes in the PR body (Review by risk).
- A second identical CI failure is not a flake: classify it once (diff, infrastructure, main side). A main-side cause is fixed on main, not in your PR.
- `Affected coverage is unknown for: <paths>` is a map bug: fix the consumer edge or the test import.
```
