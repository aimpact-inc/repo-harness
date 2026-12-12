# Coordinator SOP (`gh` + `git` only)

You turn one goal into a parent issue and a set of child issues, manage claims
and boundaries, read CI and review records, and drive PRs through merge-ready
(and controlled merge once REST support lands, §9.4). You do not implement
child issues. Claim roles, dependencies and the comment board are in
`board.md`. Body and comment shapes are in `templates.md`. Review rules are in
`acceptor.md`.

This file owns the GitHub-only coordinator workflow. It runs on any host with
`gh`, `git` and the `rh` CLI (including a host on the `cloud` install profile,
`docs/reference-configs/install-profiles.md`), with no Herdr seats, no `hc`,
no local provider accounts and no local gateway. `orchestrator.md` extends this
file with Herdr-seat operations and does not repeat these steps.

Post your own `issue claim` with `Role: coordinator` on the parent before any
writer starts. Only you post `issue claim` comments: the claim for each worker
is yours, and it names the worker. Every later instruction to a worker is a
comment on its issue or PR.

Contents: Runtime boundary and local-host hand-offs · §1 Preflight · §2 Split ·
§3 Write the boundaries · §4 Parent issue (§4.1 Release set, §4.2 Intake
triage) · §5 Gap review · §6 Publish · §7 Claim and dispatch hand-off · §8
Follow up · §9 Merge and integrate (§9.1 Eligible PRs, §9.2 Merge order, §9.3
Board merge and holds, §9.4 Cloud GraphQL prerequisite) · §10 Close out.

## Runtime boundary and local-host hand-offs

A host on the `cloud` install profile fails closed with `remote_only` on every
command whose declared environment is `local` (inspect with `rh commands --json`
or `rh doctor --json`). Run
every GitHub-only step below directly. For each seat-dependent or local-only
step, stop and hand off the named inputs to a local host with Herdr (for
example through Remote Control, or report the step to the owner):

| Step | Local-only surface | Local-host hand-off |
|---|---|---|
| L2 advisor skeleton and L3 council (§3) | `advisor`, `rh seats council` | L1 runs here. Hand off L2 skeletons and L3 cross-vendor council to the local host (`orchestrator.md` §3.1, `advisor.md` §1.1). Never substitute a single-vendor cloud council (owner decision, #3875). |
| Advisor-led intake bundling (§4.2) | `advisor`, `hc send`, `rh board cluster`, `rh board triage-apply` | Apply the §4.2 triage table directly with `gh`. Hand off advisor-led `cluster` and `orch-adv` dual sign-off to the local host (`orchestrator.md` §4.2, `advisor.md` §1.2). |
| Cross-model gap review (§5) | Local cross-model channel (for example a Codex terminal in Herdr.app) | Hand off the draft issue set to the local host (`orchestrator.md` §5); record findings and dispositions on the parent here. |
| Quota routing and seat dispatch (§7) | `rh quota`, `rh board dispatch`, `rh seats launch`, `rh seats argv`, `hc send` | Post the `issue claim` and dispatch packet on GitHub here, then hand off the parent, unit, claim URL, branch and packet to the local host to launch the worker seat (`orchestrator.md` §7, §7.1). |
| Review seat launch, collection and trigger challenge (§8) | `rh board review`, `rh review round\|status\|close\|cancel`, `rh review collect`, `hc send` | Read published `acceptance record` comments and threads here. Hand off starting review seats, collecting `RECEIPT-JSON` and sending trigger challenges to the local host (`orchestrator.md` §7.1, §8; `acceptor.md` §4). |
| Live seats, watchers, events and triage queue (§8) | `rh board seats`, `rh board attention`, `rh board advisor-timer`, `rh events install`, `hc wait`, `hc read`, `hc events` | Read GitHub threads directly before each decision instead of watching seats (`orchestrator.md` §8, §8.1; `events.md`). Hand off stalled-pane inspection or advisor-pane verification (`hc read <advisor>`) to the local host. |
| Auto-pilot (§9) | `rh autopilot start\|stop\|status`, `rh board advisor-timer` | Hand off auto-pilot control and unattended sweeps to the local host (`orchestrator.md` §9.4). |
| Worker pane and worktree closeout (§10) | `rh board closeout`, `rh board reap` | Close the parent and run the Lessons Retro PR here. Hand off worker pane closure and local worktree removal to the local host (`orchestrator.md` §10). |
| Production release run (§4.1) | `scripts/release-owner-steps.sh`, npm publish | Plan the release set on GitHub here. Hand off the owner-authorized release run to the local host (`orchestrator.md` §4.1). |

**Cloud GraphQL limit (until #3880 lands).** Hosted cloud egress proxies refuse
GitHub GraphQL with HTTP 403 while REST (`gh api` REST endpoints, `gh issue
create|edit|comment|close`, `gh pr ready`, and REST-backed `rh board post`
kinds: `plan`, `decision`, `hold`, `release`, `question`, `release-set-go`)
succeeds. Until #3880 moves these calls to REST, these commands fail closed in
cloud containers: `rh board parents`, `rh board read`, `rh board cluster`,
`rh board triage-apply`, `rh board migrate-dependencies`, `rh board merge`,
`rh board post disposition`, `rh board post advisor-plan`, `rh review publish`,
`rh publication merge`, plus the `addSubIssue`, `addBlockedBy` and review-thread
resolution GraphQL mutations (`templates.md`). When a `gh issue view` or
`gh pr view` invocation hits GraphQL 403, read the same GitHub objects through
REST (`gh api repos/{owner}/{repo}/issues/<n>`,
`.../issues/<n>/comments`, `.../pulls/<p>`, `.../pulls/<p>/reviews`,
`.../pulls/<p>/comments`, `.../commits/<sha>/check-runs`). For controlled
merge under this limit, follow §9.4; never substitute a raw `gh` pull-request
merge command.

## 1. Preflight

1. Read the goal source: the user's request, a PRD, a design document or
   an existing parent issue. Note the requirement and scenario IDs. Issues
   cite them, so that acceptance can be traced.
2. Check the architecture authority. Run
   `rh arch projection status --json`. Split only when
   `modelAuthority.source` is `archcontext` and `modelAuthority.ready` is
   `true`. Otherwise stop splitting and follow `next` until the
   repository is adopted: `repo-harness-architecture`, section
   "Adopt ArchContext in a repository". A split made against an unadopted
   model writes boundaries that the capability documents do not have.
   The result of `rh arch projection check --json` does
   not carry `modelAuthority` or `next`. Do not use it as this gate.
3. Read the module map. Prefer `docs/architecture/archimap.html`. If the
   map is missing or older than the architecture model, refresh it first
   with the `repo-harness-archimap` skill. A split that is made against a
   stale map puts module boundaries in the wrong place.
4. Read the open issues and PRs in the area (`gh issue list`, `gh pr list`,
   then `gh issue view <n> --comments`; use REST `gh api` when GraphQL is
   refused). Record each active claim, linked PR and handoff. Reuse existing
   issues. Never open a duplicate for work that someone has already claimed.
5. Pin the base. Record `main@<short-sha>` for every "current state"
   section that you write.

## 2. Split

Make one child issue for each pair of module and observable outcome.

- **One write scope.** The files of one issue belong to one module of the
  map. Two issues that must touch the same file are one issue, or one of
  them goes first and the other depends on it.
- **Contract first.** For a cross-module change, the issue that owns the
  contract (wire format, API, schema, type, route) goes first. Producers
  and consumers depend on it. A consumer may start early only when its
  issue says so. It then stacks on the producer's PR branch and stays
  draft until the producer merges (see `board.md`). Early start is what
  lets three workers run at once on a chain of dependent modules.
- **Reviewable size.** One PR is one module + tier work package. Target
  150-500 product lines; 500 is a target, not a cap. The High-list split
  wins over size: do not mix a High-list path (credentials, deletion,
  release) with Medium or Low work. Split before acceptance,
  not after.
- **Seat fit.** Apply the [route labeling test](#21-route-labeling-test)
  to each issue. Schedule a wide mechanical change where no other open PR
  writes its files. Put it first or last in the set.
- **Order.** Contract and types → core logic → effects and adapters →
  CLI or server → UI → docs and map. Deletion of the old path goes with
  the change that replaces it, never as "cleanup later".
- **Bundles.** Fine child issues stay requirement units. Bundle related
  issues of one module and write scope by default into one bundle unit, an
  array entry of `merge_order` (`templates.md`, plan): one worker, one
  worktree, one PR, one CI run, one review. Keep a single-issue unit only
  when no compatible sibling shares `target_files`, `pattern:`, or write
  scope, or when a split red line requires it. The plan block is the only
  record of bundle membership. A `tier:high` issue never shares a unit with
  a Low or Medium issue; Low and Medium may combine. A High unit holds only
  issues of one file and one rule, two at most: in the #2841 retro 30 of 38
  High PRs failed round 1, a High PR can close after round 2, and a larger
  High diff makes that close more probable and then costs the whole unit. A
  P2 or P3 review finding stays in the review record and gets no issue.

### 2.1 Route labeling test

Apply the FreeHand test before dispatch. Check whether a 15–30 line skeleton
can close the implementation decisions. For bounded work, check the Fast-B
criteria first and place high-stakes fixes in Fast-A.

| Band | Operational test |
|---|---|
| Tier S, `*_deep` (`important_deep` or `simple_deep`) | The worker must trace a root cause across files, reason across contract or state-machine boundaries, or converge through several exploratory steps. Use this band when the needed reasoning cannot fit a decision-complete skeleton before dispatch. |
| Fast Tier A, `important_fast` | The backend, CLI or state-machine work has locked boundaries and closed decisions, which can include an L2 skeleton. Use this band for high-stakes bounded fixes too. |
| Fast Tier B, `simple_fast` | The Low or Medium work is bounded to one module and at most 10 files, with a deterministic verification command. |

Use the label's configured chain in [orchestrator.md §7.1](orchestrator.md#71-quota-check).
Keep `route:frontend` for frontend work and use `tier:` for review risk.

## 3. Write the boundaries

Write each child issue so that a literal and cautious worker produces the
same code as a careful senior engineer. Before writing `要做的 / Do`,
check whether relaxing one non-I1/I2 requirement or reusing an existing
authoritative value removes code; record each dropped case and its reason
in `不做 / Out of scope`. Keep changes deeper, not bigger: probe
uncertain technical choices before encoding them in `要做的 / Do`, and
leave only non-experimental preference choices to the owner. Make every
decision in the issue:

| Decision | Write it as |
|---|---|
| Module and file scope | Put the module ID from the map in the `module:` label. List the main files and test files in `模块与位置 / Module and files` |
| What must not change | `边界 / Boundaries`: forbidden files and modules, invariants that must hold |
| What gets deleted | `边界`: a delete list of old functions, flags, routes, files. Deleted in this PR |
| Compatibility | `边界`: "No compatibility path. <old thing> is removed, not aliased." When compatibility is really needed, name the exact migration, who runs it and when it is deleted |
| Error behavior | `要做的 / Do`: each failure case with its exact error code, status or message. On an I1/I2 path: "Fail closed with X", never "handle errors gracefully". Elsewhere: the error and its handling |
| Out of scope | `不做 / Out of scope`: items that a worker would plausibly add. Name the issue that owns each, when one exists |
| Proof | `验收 / Acceptance`: observable checks that start from raw inputs (live files, real protocols, real CLI/CI outputs) with test file names and scenario IDs, at least one negative check for what must NOT happen, and at least one external check beyond the writer and reviewer instead of self-confirming mocks only |
| Verification commands | `验收`: the exact commands, for example typecheck plus `test:files <files>` |

Words that leave a decision open: "robust", "graceful", "backward
compatible", "flexible", "handle edge cases", "as needed", "etc.". Replace
each one with the concrete case, or delete it.

Give the reason for a boundary when it is not obvious. A worker that knows
why a route stays server-only will not put it in the client "for
convenience".

Write the brief by responsibility, not by file list. Name the paths that
another worker owns, and the stop conditions: another owner's path, a
contract or wire format outside the issue, user data, credentials, a
release. Inside the boundary the worker edits every file the change needs.
Give the decision, not a menu: exact names, limits and the variables to
remove. Default to a clean refactor: change every caller, delete the old
path and update the tests in the same change. Keep compatibility only
where the issue names a concrete reason.

Add a blocked-by link only when writing or testing the issue requires the
merged code of the blocker. Name the required symbol or file in the plan
note. Use `merge_order` to sequence PRs that share files. After the earlier
merge, the later writer rebases unpublished work once. For a pushed branch
that conflicts with main, follow `worker.md` §7.

**Planning tiers (L1 here; L2/L3 local-host hand-off).** For **L1**
(single-module, UI/UX, bounded fixes), write `Do`, `Boundaries` and the delete
list directly (`N = 0`). **Local-host hand-off:** **L2** (advisor skeletons)
and **L3** (cross-vendor `rh seats council` for new large modules, cross-module
contract refactors or contested invariants) run on a local host with Herdr
(`orchestrator.md` §3.1, `advisor.md` §1.1); never substitute a single-vendor
cloud council. Paste only the decisions you accept into the issue's `Do` and
`Boundaries`. The GitHub issue stays the single requirement authority.

## 4. Parent issue

The parent issue holds the goal, the child table and the done criteria. Use the
parent template (`templates.md`). Keep the table current. Edit the status
column when a child changes state, so that the parent is one screenful of
truth.

The role/status column uses only `unclaimed`, `unclaimed · waits for #n`,
`writer <agent> · active`, `writer <agent> · PR #p` and `merged`. The claim
comment wins over the table.

A parent with more than two children gets a `plan` comment before
dispatch. Its plan block holds the merge order, the holds and
the seat limit (`templates.md`, plan). Post it with `rh board post plan`, so
its block decodes before `rh board --parent <n>` (or `rh board read --parent <n>`)
reads it. A plan change is a new `plan` with `Supersedes:`; never edit the old
comment. A parent with two children or fewer needs no plan.

The merge order follows the dependencies, not the order of filing.
`board merge` stops at the first open entry of the merge order, so one held
entry blocks each ready PR behind it. Put a held issue, and an issue that
waits for an owner answer or an external release, at the tail. Move it
forward again when its blocker goes.

Put the rest of the plan in GitHub fields (`templates.md`, Plan data):
link each child as a sub-issue of the parent, add one blocked-by link for
each dependency, set the milestone of the release window, and add one
`tier:` label. Do not write `Depends on` lines. Nothing reads them. A
dependency is done when its blocker issue is closed.

A parent whose open children still hold old `Depends on` / `依赖` lines
moves them once, in two steps:

1. Run `rh board migrate-dependencies --parent <n>`. It writes
   nothing. It lists every planned label and every planned link as
   `#X blocked by #Y (line N: <source line>)`, each existing item, each
   skipped line, the refused or unparsed lines that stop a write, and the
   plan digest.
2. A person checks every listed link against its source line. Then run
   `rh board migrate-dependencies --parent <n> --apply --plan
   <digest>`. It plans again and writes exactly the planned items. When the
   new plan differs from the checked one, it writes nothing
   (`dependency_plan_changed`); start again at step 1.

A refused or unparsed line stops every write. A body with a code or HTML
marker refuses all of its declarations, and only the template forms parse.
Delete the refused line from the body (add the link by hand if it is
needed), then run again.

**Cloud GraphQL note.** `addSubIssue`, `addBlockedBy` (`templates.md`) and
`rh board migrate-dependencies` call GitHub GraphQL. When a cloud proxy refuses
GraphQL with HTTP 403 (until #3880 lands), record the parent/child table,
milestones, labels and `plan` comment (`rh board post plan`, which uses REST)
here, and hand off sub-issue and blocked-by link creation to the local host.

### 4.1 Release set

A release costs the owner an approval and each user an update. Plan its
content before the work, not after the merges.

- **Cadence.** Ship one scheduled release set per week under one weekly
  milestone. An urgent fix that users need before that cut is the one reason
  for an earlier patch release.
- **Train.** A train is a blocked-by chain of issues that delivers one
  result, for example one contract issue and its consumers. Read the trains
  from the blocked-by links and the file overlaps of the open issues, across
  every batch parent.
- **Set.** The release set is the list of trains that the week's milestone
  ships. Each issue of the set carries that milestone; an issue without the
  milestone is not in the set. A train with an external blocker or an owner
  hold is in no set until the blocker goes, so that it cannot hold the
  release.
- **Critical path.** Name the longest serial chain of the set. Dispatch its
  head first and give it the scarce seats: the release date is its end.
- **Record.** Post one `decision` comment (`rh board post decision`) on each
  batch parent with the weekly milestone and the train table: train, result,
  order, state. Update it when a train changes.
- **Local-host hand-off (advisor proposal and release run).** The advisor's
  weekly set proposal (`advisor.md` §4) and the owner-authorized release run
  (`bash scripts/release-owner-steps.sh run <version>`, `orchestrator.md`
  §4.1) run on the local host.

### 4.2 Intake triage

Each new issue costs a dispatch slot and moves the end of the batch. Sort
each open or new issue once, and log the call in one line on the parent
plan:

| Call | When | Action |
|---|---|---|
| `DO` | It blocks the release set, records a P0 or P1 defect, or the owner named it | Put it in a bundle of its module |
| `CONSOLIDATE` | An older issue has the same requirement (a duplicate), or an open bundle has the same write scope | A duplicate: copy the missing text into the older issue, then close the newer one with a link. A distinct requirement in a bundle's write scope stays open: add it to the bundle claim and to the PR's `Closes` list |
| `SHELVE` | An owner roadmap item, or an item that a vendor or upstream blocks | Label `status:deferred` and keep it open, off the dispatch board. It closes only on the owner's word |
| `CLOSE` | An agent-spawned P2 or P3 issue | Close it as not planned |

When a symptom or request is ambiguous, list 2–3 candidate root problems with
each candidate's observable distinguishing sign before filing or bundling so
intake solves the right problem.

A defect of one rule in one file costs one PR, one CI run and one review.
Three rules keep it that way:

- **Single-issue hold window.** Before dispatching a single-issue unit,
  check whether another same-module issue entered recently or lacks
  `target_files` (on a local host, `unbundled_candidates` from `rh board
  cluster`). Hold a single-issue unit for at most one cadence in that case.
  Never hold a P0, P1, release-set blocker, owner-named item, or a
  single-issue unit when a writer slot is free with no other ready unit.
- **Absorb into a running unit.** Pre-PR, absorb a compatible sibling issue
  directly when its `target_files` lie inside the unit's claimed write
  scope. Post-PR before review round 1, absorb a compatible Low or Medium
  issue only when the combined diff stays at or below 500 product lines and
  both orchestrator and advisor sign off (`Joint decision`, local-host
  hand-off when no `advisor` seat is active). Never absorb during or after
  review round 1, and never mix `tier:high` with Low or Medium.
- **Same-rule sibling.** A writer sends `[rh-question] sibling <file:line>
  <size>` before PUSHED (`worker.md` §3). Answer `CONSOLIDATE` when the
  sibling is in the same file or function, has the same tier, and the
  total stays inside the reviewable size (§2). The sibling then joins the
  PR. Post one line on the issue, and add a `Closes` line only when an
  issue for the sibling exists. Otherwise name the reason. A sibling in
  another module follows the contract-first order (§2). Before the PR is
  open, the call is yours. On an open PR it grows the scope, so it needs a
  joint decision (`orchestrator` + `advisor` on the local host).
- **Base defect in round 1.** A round-1 row can name a base defect of the
  same rule and the same file. Decide it before the merge. It joins the
  round-1 fix only when that fix already changes the same function.
  Otherwise it is one issue, and its dispatch may start from the merged
  branch state. Round 2 absorbs nothing: it checks only the round-1 fixes,
  and a new P1 inside them ends the loop.
- **Standalone lane.** Two open issues with one rule and one file go to one
  writer as one bundle with two `Closes` lines; issues with different write
  scopes keep separate units. On a local host, non-I1/I2/deployment
  standalone open issues auto-intake into the active workshop batch via
  `orch-adv` dual sign-off (`orchestrator.md` §4.2).

Before you file a new issue during a batch:

1. Search the open issues and PRs for the same design and consolidate a
   duplicate into the older issue.
2. File it only for a P0 or P1 defect, a blocker of the release set or an
   owner-named item. A P2 or P3 review finding stays in the review record.
3. Give it its parent, its `module:`, `tier:` and `route:` labels, its
   blocked-by links and its milestone at once. Add a `pattern:` label
   when the defect matches a known theme key.
4. Read an owner instruction at the scope of its words before it becomes an
   issue. A one-time authorization is an operation for now, not a product
   change; ask for the standing rule when the product needs one.

**Local-host hand-off (advisor-led bundling and `triage-apply`).**
Advisor-led `rh board cluster`, `/tmp/rh-triage/<repo>-<parent>.json`,
`orch-adv` dual sign-off via `hc send`, and `rh board triage-apply` (also
GraphQL-blocked until #3880) run on the local host (`orchestrator.md` §4.2,
`advisor.md` §1.2).

## 5. Gap review (local-host hand-off)

Before you publish a set of three or more issues, or any set that crosses
more than one module boundary, send the drafts to a reviewer from a
different model family. Ask it to find holes only:

- a file that no issue owns, or that two parallel issues own;
- a dependency that is missing or circular;
- a decision that is still open (see the word list in §3);
- an acceptance check that cannot be observed or run, or that relies only on
  self-confirming mocks instead of the owning runtime boundary or an external
  check;
- a requirement ID from the source that no issue covers.

**Local-host hand-off.** Cross-model gap review uses the local host's
cross-model channel (for example a Codex terminal in a Herdr.app pane,
`orchestrator.md` §5). Hand off the draft issue set to the local host when no
cross-model channel exists here. You decide what to fold in; the reviewer does
not rewrite the split. Record the review in the parent issue as one comment
that lists the findings and the disposition of each.

## 6. Publish

1. Write each body to a file in your scratch directory and create it with
   `gh issue create --title <title> --body-file <file>`. Never build bodies
   with shell interpolation.
2. Create children in dependency order, then edit the parent table with the
   real numbers (`gh issue edit <parent> --body-file <file>`). Add the
   sub-issue links, the blocked-by links, the milestone and the
   `module:`, `tier:` and `route:` labels. When a cloud proxy refuses GraphQL
   for `addSubIssue` or `addBlockedBy` (until #3880), hand off those two link
   mutations to the local host.
3. Read every issue back (`gh issue view <n>`, or REST `gh api` when GraphQL
   is refused) and check the links and the rendering.

Title shape: `<area> <phase>.<n>｜<module>：<outcome>（<requirement IDs>）`
when the repository uses phases, otherwise `<module>: <outcome>`. The
module is in the title so that a list view shows the write scopes.

## 7. Claim and dispatch hand-off

- **Decision-complete packet.** One bundle goes to one worker as one
  decision-complete packet (`templates.md`, dispatch packet): the goal, the
  `Closes` list, the exact file boundary, the design choices already made, the
  non-goals, the exact fast test command, the round cap and the stop
  conditions. The issues stay the requirement authority; the packet names them
  and adds the bundle decisions, so the worker asks no design question. The
  worker replies `DONE <PR> <head>` or `BLOCKED <one question>`.
- **Review-round pre-check in the brief.**
  Review rounds converge by the round rules in `acceptor.md` §2.2. Include
  this rule in the worker brief: before asking for round 2, check the fix
  delta against the open findings for sibling cases, missing test branches and
  changelog fragment text against behavior. The pre-check writes no record and
  does not replace the review.
- **Bundle rules.** A bundle unit needs one tier label on each issue, never
  mixes `tier:high` with a lower tier, and never mixes `route:frontend` with
  another route; its route is the join of the member routes (one
  `important_*` makes it important, one `*_deep` makes it deep). A unit starts
  only when every open issue of it is ready (all open `blocked-by` blockers
  closed, unless early start is allowed and neither the unit nor its blockers
  has an active park).
- **Post and verify the claim on GitHub.** Post the coordinator `issue claim`
  on the parent first, then post the writer `issue claim` (`templates.md` §
  issue claim) on each open issue of the bundle, carrying `Agent:`,
  `Runtime:`, `Branch:`, `Scope:`, `Not in scope:`, `Coordinator: <parent
  claim URL>`, and `Issues:` for a bundle. Read back every posted claim
  (`board.md`); release and repost an invalid claim. The claim is the worker's
  identity on the board, and the worker never posts one. Update the parent
  child table status (`writer <agent> · active`).
- **Never wait for the review bot.** Answer every bot comment by `acceptor.md`
  §2.3, and triage a bot finding after merge once.
- **Local-host hand-off (quota and Herdr seat launch).** Checking `rh quota`
  (`orchestrator.md` §7.1), opening worktrees and Herdr.app tabs (`rh board
  dispatch --parent <n>`, `rh seats launch`, `rh seats argv`),
  enforcing busy/live seat caps (8 busy / 16 live), and waking seats via `hc
  send` are `remote_only` on the `cloud` install profile. Hand off the
  repository, parent `#<n>`, unit issue numbers, claim URL(s), branch and
  dispatch packet to the local host (`orchestrator.md` §7).

## 8. Follow up

Without live Herdr seats, `rh board attention`, or the GitHub events Worker,
read the parent, open children, linked PRs, CI check runs, comments and review
threads directly with `gh` (or REST `gh api` when GraphQL is refused) before
each decision. Never poll CI with sleeps.

- **Worker PR.** A worker pushes its branch and opens its PR as soon as its
  checks pass (`worker.md` §6, §7). Do not send a push or PR go. You keep
  claims, boundary answers, thread resolution, review-bot triage, `gh pr ready`
  promotion, and merge.
- **Draft PR and `ready_for_review` handoff.** Low PRs open ready as today and
  run full `Required / CI` directly. Keep the ready-first workflow (open ready
  and pass full `Required / CI` before review) in downstream repositories that
  lack the four draft fast checks (`Select test coverage`, `State boundaries`,
  `Typecheck`, `LedgerEnforcement`) and `ready_for_review` trigger, and for
  non-stacked PRs targeting a non-default maintenance/release branch (where
  `reviewGateSkip` treats `base_ref !== default_branch` as a stacked draft).
  For unblocked Medium/High PRs targeting the repository's default branch
  (`main`) in repositories with those four draft fast checks and
  `ready_for_review`, open as draft; acceptors run Round 1 on that draft head
  once fast checks pass. If Round 1 returns `PASS` on the draft head (with
  zero unresolved human threads blocking), mark the PR ready with
  `gh pr ready <pr>` (`ready_for_review`) on that same head so full
  `Required / CI` runs once after review; if that full run later fails
  (`CI red`), hand off the fix and run Round 2 / delta-check rules
  (`acceptor.md` §2.2) on the fix head without resetting to Round 1. If Round
  1 returns `FAIL` on a Medium or High draft PR, mark the PR ready
  (`gh pr ready <pr>`) on the Round-1 fix head so full `Required / CI` runs
  **before** Round 2 starts (covering any full-CI affected-test issues
  alongside Round 1 fixes inside the review round cap without spending Round 2
  on a draft). Stacked consumer draft PRs keep their existing draft rule until
  their producer merges (wait for producer merge and base retarget to `main`
  before review or `gh pr ready`).
- **Frontier.** Work on the lowest unmerged PR in the plan block's merge
  order first. Do not spend fix or review rounds on a PR above a red PR in the
  same chain.
- **Low and docs-only PR.** Read the status and report it. Do not push fix
  rounds of your own. Confirm the author's verification evidence in the PR body
  before merging under the Low accept-seat skip
  (`docs/reference-configs/agentic-development-flow.md`, Review by risk).
- **CI red.** The worker owns the fix. Report the failing job name and log
  excerpt to the worker on the issue or PR. Allow one rerun for a known flake.
  A second identical failure is not a flake. Classify it once, as the diff,
  the infrastructure or the main side, and act on that class: the worker fixes
  the diff, an infrastructure failure reruns once and then opens a tracking
  issue without blocking on the owner unless it blocks the release set, and a
  main-side cause is fixed on main once, in one PR. No PR merges main for this
  class: that merge makes a new head, a new CI run and new delta rows on every
  open PR. After the main fix lands, only the PR that is next to merge gets a
  CI re-trigger on its unchanged head, so its records stay valid. The other
  PRs wait until they are next. The re-trigger is a close and reopen, and it
  works once the workflow takes the `reopened` event (#3068). Until #3068
  lands, a head with no usable run gets one same-tree amend push (`git diff`
  is empty) and one confirmation row that records the tree identity. A job
  that was cancelled or timed out with no failed assertion is infrastructure:
  it starts no fix round. Rerun the failed job once on the same head. On a
  second identical infrastructure cancel or timeout, file a tracking issue and
  escalate to the owner only when it blocks the release set.
- **Uncovered path.** A CI selection failure `Affected coverage is unknown
  for: <paths>` is a map bug. The worker fixes the consumer edge
  (`scripts/ci-path-consumers.ts`) or the test import. Never widen to the
  full suite unless a real full-suite input changed.
- **Sibling question.** Answer a `[rh-question] sibling` before the writer
  pushes, and decide a round-1 base defect before the merge (§4.2).
- **Boundary question.** Decide fast. Either amend the issue (edit the body
  and post a `scope change` comment that says what changed and why), or open a
  new issue for the extra work and keep the PR narrow. Never let the worker
  widen the PR without an issue change or a logged `Joint decision
  (orchestrator + advisor)` naming the extra scope on the PR (requires the
  local `advisor` seat). When a reviewer finding requires changes in an
  unlisted architecture module or an unlisted high-risk
  (`I1`/`I2`/`assets/review-high-list.v1.json`) path, open a follow-up issue
  instead of expanding the PR silently.
- **Defensive code.** Reject compatibility branches, fallbacks and speculative
  guards that the issue did not ask for, even when the tests pass. Quote the
  boundary line. This is the most common reason to send a PR back.
- **Review records, threads and review-bot comments.**
  - Select the review depth, seats, rounds and carry from
    [acceptor.md §1](acceptor.md#1-who-accepts) and
    [acceptor.md §2.2](acceptor.md#22-rounds).
  - Read published `acceptance claim`, `acceptance record` and inline review
    threads on the exact PR head SHA. Apply the finding bar (`acceptor.md` §3).
  - Ship the whole verdict bundle of a round before the worker pushes: the
    worker fixes and pushes once per round, not once per finding.
  - A P2 and a P3 do not block the PR and open no issue: the `PASS` record
    carries them, and you resolve their threads with the `noted` reply
    (`acceptor.md` §2.2, §6, `templates.md`). Replying in a thread uses REST;
    resolving a review thread uses GraphQL (when GraphQL returns HTTP 403
    before #3880 lands, post the `review reply` here and hand off thread
    resolution to the local host).
  - Answer and resolve every review-bot comment (`acceptor.md` §2.3) with
    `Review-bot reference:` and `review reply`.
  - Make the second-finding choice of the class rule (`worker.md` §7). For a
    design change, post a `scope change` with one mechanism rule covering the
    class and require the fix to prove the rule on each case found.
  - Post `acceptance disposition` (`rh board post disposition`) only when a
    `decision` resolves every finding ID of a `FAIL` record (`templates.md`;
    uses GraphQL via `gh pr view` until #3880 -> hand off to the local host if
    GraphQL returns HTTP 403).
- **Owner wait.** Do not open a blocking question modal. When one task waits
  on the owner, park only that item with
  `rh board post hold --target <item> --park <category> --reason "<decision>"`
  (never pass `--default` or `--after` for `high_security_uncertain` or
  `deployment_request`), ask the owner in plain text, and continue other ready
  units.
- **Local-host hand-off (review seats, collection, trigger challenge, live
  seats and watchers).**
  - Starting review seats (`rh board review`, `rh review
    round|status|close|cancel`), collecting `RECEIPT-JSON` (`rh review
    collect`), sending a trigger challenge (`hc send`), reading live seat
    panes or stalled workers (`rh board seats`, `hc wait`, `hc read`, `hc
    events`, A12/A19/A21/A22), running `rh board attention start`, `rh board
    advisor-timer`, or `rh events install`, and verifying owner instructions
    typed in the advisor pane (`hc read <advisor>`) are `remote_only`. Hand
    off each of these steps to the local host (`orchestrator.md` §7.1, §8,
    §8.1).
  - `rh review publish` queries and resolves PR review threads through GitHub
    GraphQL and fails with HTTP 403 in cloud containers until #3880 lands;
    hand off receipt publishing to the local host until then (`acceptor.md`
    §4).

## 9. Merge and integrate

You are the integrator. Confirm the risk-tier review (§8) before you call the
merge path. The workers produce the check results and CI. The acceptor reviews
those results. The executor does not read the acceptance record. It checks CI,
review threads, change requests, closing references and branch protection
itself.

Merge only through the policy-controlled path: `rh board merge --parent <n>`
for batch-parent PRs (§9.3, which calls `rh publication merge` as its
executor), or `rh publication merge` directly only for standalone PRs outside
a batch parent. Never call `rh publication merge` directly to bypass `rh board
merge` on a batch-parent PR, and never substitute a raw `gh` pull-request
merge command.

```bash
rh publication merge --repository <owner/name> --repository-id <id> --pr <n> --head <sha> --base <sha> --json
```

`--head` is the SHA you reviewed, and `--base` is the PR's `baseRefOid`,
read again before the attempt.
`publication.acceptance_merge` in `.ai/harness/policy.json` on the PR base
decides whether the executor merges; a missing switch means `on`. The
executor requires the base protection's required checks (and ruleset
required checks); on a base with neither, it requires every check that ran
on the head. There is one lane: a direct squash. The checks
need not be strict, and a base that requires a GitHub merge queue is not
supported (the provider rejects the squash, exit 6).

`Required / CI` runs one time for each PR head. A PR whose base is behind
main needs no sync: the squash lands on the current main. The executor
proves that the one parent of the merge commit is the `--base` you
reviewed or a descendant of it. For a descendant it also proves that the
tree of the merge commit is a clean `git merge-tree` of that parent and
`--head`; it fetches the commits from the checkout's `origin` with your
own git setup, so run it in a checkout of the repository. No run tests
the merge result before the merge. The daily full run finds two PRs that
pass alone and fail together.

Act on the exit code. Post every result as `integration status` on the PR.

| Exit | Meaning | Action |
|---|---|---|
| 0 | Merged | Post the merge SHA, the parent SHA and the revert command. Post `unblocked` on each dependent PR |
| 3 | Switch is off (`acceptance_merge_off`) | Post `To: owner`: the PR is ready, the owner merges. Do not merge another way unless the owner asked for this merge (SKILL.md Hard rules) |
| 4 | Refused before any merge request | Diagnose the blocker first. Resolve fixable blockers or hand the PR to its head owner with the `blockers`. Escalate to the owner only when the cause needs owner authority (`publication_policy_invalid` or unresolved `provider_unavailable` after diagnosis) |
| 5 | `merge_outcome_unknown` | Stop. Report to the owner. Never retry |
| 6 | `provider_rejected` | Post the GitHub error as it is and diagnose the cause first (stale base, required check, or branch conflict goes to the head owner). Escalate to the owner only for an owner-only repository restriction or an unresolved provider error |

- Use `Closes #N` only in the PR that finishes the issue. Earlier PRs of a
  multi-PR issue use `Refs #N`. Before merge, check the closing references
  (`gh pr view <n> --json closingIssuesReferences`, or inspect the PR body
  when GraphQL is refused). An edited body can keep an old closing link. The
  executor also checks the closing references and refuses with
  `closing_references_mismatch`, also for a closing keyword that targets a
  pull-request URL.

### 9.1 Eligible PRs

Merge each eligible PR on its own, in the order of §9.2. When two or more
open non-draft, accepted, `Required / CI`-passing, hold-free PRs target the
same base with non-empty pairwise-disjoint `files` (checked for exact paths
and path-component prefixes), merge them sequentially in plan merge order
through `rh board merge` / `rh publication merge` with no `batch/*`
integration branch, no new PR, and no new CI run (combining N already-tested
PRs onto a `batch/*` PR costs N+1 CI runs instead of N). Do not sync a PR with
main for publication. A sync makes a new head, and each new head needs its own
CI run and its own review rows (`acceptor.md` §2.2). Only a conflict with main
needs a merge of main; the head owner makes it.

A PR is eligible when all of these are true:

- It is open and not draft (for draft-first Medium/High PRs targeting `main`
  with draft fast checks enabled, mark ready with `gh pr ready <p>` on Round 1
  `PASS` or on the Round-1 `FAIL` fix head before Round 2 starts; downstream
  repos without draft fast checks and non-default target branches stay
  ready-first).
- Its required checks are SUCCESS on its own head.
- Its tier review passed on a subject SHA. A review that returns `PASS`
  with a P2 needs no fix round: the P2 stays in the review record. A Low PR
  needs no review, but its PR body must hold the author verification evidence
  (`docs/reference-configs/agentic-development-flow.md`, Review by risk).
- Its head equals the reviewed subject. Rows of an earlier head do not
  count for a later head.
- It has no unresolved review thread that a person started. A review bot
  thread is advisory input and does not block. You resolve a P2 thread with
  the `noted` reply first (`acceptor.md` §6).
- Every review-bot comment has a response (`acceptor.md` §2.3), the PR body
  keeps its `Rollback:` line, and its closing references are correct.

```bash
gh pr view <p> --json state,isDraft,headRefOid,statusCheckRollup,closingIssuesReferences,reviewDecision
```

When a cloud proxy refuses GraphQL for `gh pr view`, check the same fields
through REST (`gh api repos/{owner}/{repo}/pulls/<p>`,
`.../commits/<head>/check-runs`, `.../pulls/<p>/reviews`,
`.../pulls/<p>/comments`, and `.../issues/<p>/comments`).

### 9.2 Merge order

Use the plan block's merge order. A parent with two children or fewer
and no plan uses blocked-by order: a blocker lands before the issue it
blocks. `rh board merge` and `rh board review` refuse a parent with more
than two children and no plan (`plan_unavailable`); post a plan first.
The Order column of the parent table is only a view.

Fix the merge order of in-flight PRs that touch the same files before
their CI runs: such PRs either wait or join one batch, so a later PR does
not re-cut after the earlier one lands. A stacked consumer is retargeted
to its new base before its next push, never after. A retarget takes the
`edited` event and a push to a PR whose base conflicts starts no CI run,
so a retarget after the push leaves the head with no run.

### 9.3 Board merge and holds

A GitHub comment is a log; a local decision and CI act. For an
owner-approved batch, merge through `rh board merge`:

```bash
rh board merge --parent <n> [--pr <p>] [--dry-run]
```

The command reads the board once and merges at most one PR through
`rh publication merge`, squash only. Without `--pr` it takes the
first eligible PR in plan merge order. A PR is eligible when all of these
are true:

- `publication.acceptance_merge` is `on` on the default branch, and the
  plan comment is observed.
- The PR is open and not draft, and every issue that it closes or refs
  (the parent excluded) is an item of the parent.
- No hold record is in force on the parent, on the PR's issues or on the PR.
- The plan does not hold its issues, its issues are in `merge_order`, its
  open issues are in one plan unit, and every issue of each earlier unit
  is closed. A PR whose open issues span two units is refused: split it.
  The command checks unit boundaries only; closing every open issue of
  the unit is the worker's bundle rule (§7).
- An acceptance record has a PASS row for the head, at every tier (except Low
  PRs under the auto-pilot `low_tier_skip` bar in
  [orchestrator.md §9.4](orchestrator.md#94-auto-pilot-mode)). Outside that
  skip, the provisional `tier_low` status is not enough: post the Low record
  after you check the verification evidence. Required review rows and carry on
  fix heads follow [acceptor.md §1](acceptor.md#1-who-accepts) and
  [acceptor.md §2.2](acceptor.md#22-rounds).
- `Required / CI` passed on the head, and the readiness verdict is ready.

The executor keeps all its own gates. Exit codes follow the §9 table; exit 4
with no merge also means that no PR is eligible, and the output names the
first failed condition of each PR. Before you run the command, answer each
review-bot comment (`acceptor.md` §2.3): the command does not read bot
comments.

A hold record narrows only. When a stop is decided locally (the owner's local
instruction, or your call on a "stop" or "no" comment), post the `merge hold`
with `rh board post hold` in the same turn, before any other action. A hold on
the parent holds the whole batch, or only the issues of its `Issues:` line. A
hold on an issue or a PR holds that issue or PR. Each hold stays in force
until a `merge hold released` on the same thread that is strictly newer than
the hold; post that one with `rh board post release` (adding paired `category`
and full `subject` fields when clearing a path-required auto-pilot park;
`orchestrator.md` §9.4). A release with the same time does not end the hold.
When the newest 50 comments of a thread hold no release and older comments
exist, the command refuses with `hold_unknown`. Before you post a release to
clear it, read the full thread: a release ends every older hold on that
thread.

### 9.4 Cloud GraphQL prerequisite and local-host merge hand-off

Both `rh board merge` and `rh publication merge` currently read PR protection,
review threads and squash-merge mutations through GitHub GraphQL, which hosted
cloud egress proxies refuse with HTTP 403 (#3880).

- **While GraphQL returns HTTP 403 (before #3880 lands):** Drive the PR
  through **merge-ready** by confirming every gate in §9.1–§9.2 (CI `SUCCESS`
  on exact head, required acceptance rows verified, zero unresolved human
  threads, every review-bot comment answered, `Rollback:` line and closing
  references checked, merge order satisfied, zero active holds). Then stop and
  hand off the exact controlled merge command to the local host (for example
  through Remote Control):
  - Batch-parent PR: `rh board merge --parent <n> --pr <p>`
  - Standalone PR outside a batch parent (authorized):
    `rh publication merge --repository <owner/name> --repository-id <id> --pr <p> --head <sha> --base <sha> --json`
  - Never substitute a raw `gh` pull-request merge command, and never call
    `rh publication merge` directly to bypass `rh board merge` on a
    batch-parent PR.
- **Once #3880 lands REST paths for both commands:** Run `rh board merge`
  (batch-parent PRs) or `rh publication merge` (standalone PRs) directly from
  this flow under their exact refusal codes and the §9 exit-code table
  (including any fail-closed refusal where GitHub exposes no REST equivalent).
- **Local-host hand-off (auto-pilot).** Turning auto-pilot on or off (`rh
  autopilot start|stop|status`) and running unattended sweeps stay on the
  local host (`orchestrator.md` §9.4).

## 10. Close out

1. All children are closed or shelved (`status:deferred`).
2. When module boundaries, APIs or flows changed, the architecture model
   and `docs/architecture/archimap.html` are current (`repo-harness-archimap`).
3. Post a closing comment on the parent: merged PRs, shelved issues,
   remaining risk. When all children are closed or shelved (`status:deferred`)
   and no active hold keeps the parent open, close the parent automatically
   without waiting for a separate owner close-parent approval.
4. **Local-host hand-off (worker panes and worktrees).** Closing finished
   worker panes and removing merged local worktrees (`rh board closeout --pr
   <n>`, `rh board reap`) is `remote_only`; hand off to the local host
   (`orchestrator.md` §10).
5. Start the Lessons Retro for the range after the watermark
   (`docs/reference-configs/agentic-development-flow.md`, Lessons Retro):
   `git log --first-parent <watermark>..origin/main`. The retro is also due
   when the watermark commit is older than 7 days or more than 100
   first-parent commits behind `origin/main`. Add an entry only for a
   mistake that repeated or that a rule would have prevented. Ship the
   ledger update as a Low docs-only PR (`tasks/lessons.md`) through the
   normal Low PR path (with verification evidence in the PR body), without
   waiting for a separate owner GO on the head.

Rigor rules in §3, §4.2, and §5 are adapted from pstack (`cursor/plugins`, MIT): `pstack/skills/sharpen/SKILL.md` (`bf0c7cd80abd`) and `pstack/skills/reframe/SKILL.md` (`9e278fe4d4ec`).
