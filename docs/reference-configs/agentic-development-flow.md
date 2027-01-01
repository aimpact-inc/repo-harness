# Agentic development flow

- Default task worktrees use `/tmp/<repo>-wt-<slug>` on POSIX. Native Windows uses `os.tmpdir()` as the root. The location is a package constant; no repository file stores it. Commit or push work before a reboot or age-based tmp cleanup, such as `systemd-tmpfiles`. These cleaners can remove checkouts. Missing entries are pruned. The sweep saves missing registration identities before global prune. Later batches finish deferred branch cleanup. Unmerged branches remain.
- Closeout removes a merged, clean checkout and its branch. It releases only that checkout's own canonical marker after merge proof under the topology lock. The sweep keeps dirty, locked and marked worktrees. It keeps branch reflogs without a commit-creation message and missing or unreadable reflogs. Fast-forward, target-only automatic merges, reset and rebase-finish messages do not count. Dispatch must establish an unmerged commit or keep the worktree dirty, locked or marked. A merged, clean, unowned branch with its own commits can be swept.
- `start` recovers only a real target directory registered by this clone on the expected branch, under the topology lock, with no lock or other owner. Recovery requires a current-user-owned checkout directory without group or other write access, a regular owned Git pointer, its matching admin backpointer, and the original directory identity saved by start. Git metadata can be group-writable but must not be other-writable. Start still creates a checkout when uid is unavailable; recovery then refuses. Exact removal retires the identity after Git readback. Missing identity or a replacement directory blocks recovery. Files, symlinks, unregistered paths and other branches are refused. Cleanup refuses a registered worktree whose branch is missing. MCP cleanup also refuses active markers. Sweep reports name processed paths. Deferred entries are reported as counts. `kept` excludes deferred entries. A command timeout sends SIGTERM to the direct child only. A grandchild can briefly extend the deadline. No detached cleanup process starts. Herdr notifications accept registered default task worktrees and paths inside them. Other temporary paths and `rh-herdr-` labels stay filtered.

## Daily Flow
Direct Development in the current session is the default for single-writer features, refactors, and bug fixes, including work that delegates read-only research or diff review. Read-only assistance, concurrent writers, and persistent IPDD are independent axes: read-only helpers do not force PR splitting or coordination issues. Explore core contracts and prove one vertical path before adding file-disjoint concurrent writers (Collaborative Development) or multiple PRs. Enter `repo-harness-issue-flow` (Batch Development, with a dedicated `orchestrator` seat) only for multi-writer file-disjoint batches, cross-session handoff or recovery, or unattended auto-pilot queues. Mode selection uses no new config file, enum, or state machine.

1. Read the current request and `AGENTS.md`. If the repository has a [whiteboard](whiteboard.md), read its goal and the sections of your part. Load architecture or worker techniques only when relevant. In Evidence-Driven Development (EDD), scope the work to the intended observable outcome or affected code. For user-visible changes, use `repo-harness-feature-tree` and read only the relevant feature branch and scenarios, if present. For changes that affect an architecture decision or responsibility, read the relevant ADRs and trace the owning code and architecture facts. Do not load the full feature tree or architecture model for routine fixes.
2. Open a branch; isolate a worktree when concurrent edits overlap. Preserve unrelated work.
3. Make small, bounded commits. Record the goal, scope, changes, verification, risk and rollback in the PR description. Ordinary tasks need no separate plan, contract, review, notes or approval file. Record a one-time decision in the issue.
4. Freeze the candidate and run the required checks once. For code, use the project typecheck and affected tests where applicable. For prose only, check the changed documents. Keep checks that the project requires for every change. Reviewers and closeout consume the same evidence. Reopen acceptance only for blocking defects or changed inputs that affect the result. Record non-blocking improvements separately; do not change the frozen candidate for them.
5. A model may squash-merge into main only when the current task explicitly authorizes main publication, the required checks pass on that exact head, and GitHub has no outstanding change requests or unresolved review threads that a person started. A thread that a review bot (a GitHub App account such as Codex or Copilot) started is advisory and does not block the merge. An explicit no-merge instruction always wins. The next merge does not wait for the main push CI of the previous merge. Pending main push CI is not an extra acceptance gate. Read its status before the next merge; when it fails, the next merge is the revert or the fix. Each PR still meets its own exact-head requirement. Record the GitHub merge SHA and parent SHA. Record `git revert --no-edit <squash-commit>`. Do not create rollback tags.
6. Run the full suite daily, automatically open a repair task on failure, and produce the daily merge/check/rollback report. This nightly run does not start the [Lessons Retro](#lessons-retro); that retro has its own trigger events.
7. Use the [Report SOP](#report-sop) for formal progress, phase and final reports to the user, including the daily user summary. Raw automated CI reports are evidence inputs; they do not replace that summary and do not require this format.

## Implementation and verification

- Finish the main task first and report the PR outcome. Fix a small problem
  in scope directly. Open a GitHub issue before you start a large repair.
- Prefer the platform and its standard library, then installed dependencies.
  Use the smallest direct solution. Remove obsolete code before adding layers.
- Keep comments that explain active invariants, race windows and failure modes.
- For a bug, reproduce the failure before the fix when feasible, then verify
  the correction. A focused regression is preferred, not a mandatory test-first
  order. Select the smallest affected tests by observable risk at the runtime
  boundary. Include relevant error and recovery paths. For user-visible changes,
  use the affected scenarios and independent real-application evidence where
  applicable under the feature-tree skill. A model's simulated user response
  is not evidence from real users.
- Treat intent as a hypothesis that can improve with evidence. If evidence
  contradicts the expected outcome, propose the correction to the decision
  owner. Do not change a scenario or assertion just to pass. Record actual
  evidence and limits in the existing PR or issue. EDD adds no gate, checklist,
  approval or artifact; routine fixes need no new feature-tree entry or ADR.
- Use the project test runner. Extend existing coverage first. Leave full suites
  to CI unless the project or task requires a local run.
- Report added test lines, added product lines and added test files in the PR.
  These counts set no merge limit. Report failed, timed-out, incomplete and
  omitted checks. Never claim evidence you do not have.

## Architecture decisions

Use `interfaces/`, merged code and `docs/spec.md` for current behavior. Keep
proposals, pending approvals and rollout plans in an issue or an unmerged PR.
Only in-force `archcontext.adr/v1` decisions belong in `docs/adr/`. Omit
`status` and rollout prose. In the PR that changes a decision, use `git rm`
on the superseded file or replace the obsolete clauses in place. Summarize
dropped choices under `Retired Options`. If an ADR conflicts with the spec
or live code, raise an issue-flow boundary question or verify Git history
and remove the stale decision in the same change. Never combine conflicting rules.

## CI cost
Size PR CI by the diff, the same as step 4. A full suite on each small PR spends runner time and adds no evidence that the affected tests and the daily run do not already give. The repo-harness source repository uses this shape in `.github/workflows/ci.yml`.

- Triggers: run PR checks on `pull_request`. Do not also trigger `push` on feature branches; that runs each commit twice. A `push` to the default branch runs only the selection job in report mode, with no tests.
- Superseded runs: set `concurrency` to one group per PR number with `cancel-in-progress: true` for `pull_request` events only. Do not cancel scheduled runs.
- Selection: a first job reads the diff against the PR base and outputs a mode. Later jobs read the mode in a job-level `if:`.
  - A docs-only diff runs only the tests that name a changed document, including a deleted one. With no such test, it skips build and test jobs, and the required aggregate check still reports. One function names the documentation paths; in the repo-harness source repository it is `isDocumentationPath` in `src/core/ci/documentation-path.ts`. Keep link, format and advisory document checks. A document that is program input, such as a projected copy, a parsed contract or a generated region, is outside the documentation rule or has a test that names it, so a change to it runs its consumer tests.
  - A code diff runs typecheck plus the tests that the diff affects. Use the runner's change detection (`vitest --changed`, `jest --changedSince`, `nx affected`, `turbo run --filter=...[<base>]`, `pytest --testmon`) or an import-graph selector.
  - A change to a shared input (lockfile, root build or test config, CI workflow, a test helper with no mapped consumer) runs the full suite on that PR. A selector that cannot map a changed file widens the run; it never shrinks it.
- Required checks: skip a job with a job-level `if:`, not with workflow-level `paths` or `paths-ignore`. GitHub counts a skipped job as passing for a required check. A workflow that never starts leaves its required check pending and blocks the merge.
- Full suite: run it on `schedule` (daily) and `workflow_dispatch` against one default-branch SHA, and on the release SHA before a release. A daily failure opens a repair task (step 6).
- Matrix: each axis must change the runtime that the tests run on. When the test runner is pinned, for example one Bun version, a Node-version axis reaches only the scripts and tests that spawn Node. Run only that subset on the axis; a full suite on 3 OS × 3 Node versions repeats each OS run three times. Run the matrix in the daily run, where each cell runs its dependent subset. A PR waits longest for the platform with the fewest runners. Set `fail-fast: false` so one cell failure does not hide the others.
- Jobs per PR: put the fast static checks (types, lint, boundaries, ledgers) in one job as steps that all run. Each job waits for its own runner, so ten 20-second jobs can wait longer than one two-minute job. Shard only the slow tests. Build packages in the daily run and before a release.
- Limits: set `timeout-minutes` on each job; the GitHub default of 360 minutes lets a hung job spend all of it. Cache dependencies keyed on the lockfile.

Manual probe: a PR runs no macOS or Windows job in the repo-harness source repository. When a change adds or edits code for one of these systems, run its tests there before the merge. To see what named test files do on one runner for a branch head, dispatch `.github/workflows/probe.yml` with `gh workflow run probe.yml --ref <branch> -f runner=<ubuntu-latest|macos-15-intel|windows-latest> -f files='<test paths>'`. Do not open a probe PR and do not commit a temporary test case or a wide-selection edit. Lane `home-isolation` (default) runs each file as `Test HOME isolation` does, on any runner. Lane `affected-shard` (ubuntu-latest only, with `-f shard=<index>/<total>`) splits the files as the selection job does and runs `scripts/check-ci.sh affected` for the chosen shard only; an empty shard fails the run. To run the files of one shard from an earlier selection log (its `shard i/3:` line), pass that list with `-f shard=0/1`. For shard 0 of a full-width selection, pass the whole suite, `bun scripts/select-test-suite.ts full | cut -f2 | paste -sd' ' -`, with `-f shard=0/3`. `-f repeat=<1-5>` runs more rounds. Each lane fails when a named file is missing. A green `home-isolation` run proves that each named file ran: each file must leave a JUnit report. A green `affected-shard` run proves only that the files of the chosen shard ran; the log line `shard <index>/<total>: N of M files: ...` names them. The probe has a read-only token, is never a required check and writes no record: put the run URL and head SHA in the PR or issue. It does not run the daily mode, which stays main-only.

## Report SOP
- Give a Feynman report: explain the work to a reader who does not know this project. Use plain language. Explain the goal, user value, how it works, completed work and remaining gaps. Explain each technical term at first use.
- State the conclusion, changes, reasons, verification and remaining risks. Link each claim to its source or label it as an inference. Use observed results. Name failed, incomplete and omitted checks.
- Include a PlantUML progress diagram only for multi-PR or formal phase reports. Supply an editable `.puml` file or the complete PlantUML code. Use the same evidence snapshot for the report and diagram. State the snapshot date and relevant revision. Do not invent percentages or dates.
- Keep planned, dispatched, implemented, verified, merged and released states distinct. Mark unknown and failed states as such. A worker report or an Agent `done` signal is not proof of verification, merge or release.
- Render the diagram when a permitted renderer is available. If rendering fails or is unavailable, state the limit and keep the source. Do not upload private material to an external renderer without user authorization.
- Keep the report proportional to the work. Routine confirmations, short updates and tool logs do not require a full report. This SOP adds no approval gate or separate status store. Use existing task, PR and verification sources.
- Give a catch-up reply when a human returns to a task after time away and asks for status. Use the Feynman report for completion and full reviews. Use the catch-up reply for interim check-ins.
  - Keep the turn read-only. Collect side effects only, such as commits, pushes, evidence events, PR and check state, and worker reports. Do not start a job. Do not post anywhere.
  - Open with one sentence that says how many items need the human, or that none do. If nothing happened and nothing waits on the human, say so and stop.
  - Keep catch-up and interim replies text-only and under 150 words.
  - List open gates first. They are the action items (see the parked-gate rule in [Bot and worker](#bot-and-worker)).
  - An action item is a decision or step that only the human can take. Examples are a product choice, an approval, an irreversible action, or access that the Bot lacks. Give each item the recommendation and what happens if the human does not answer. Work that the Bot can still do is not an action item. Never invent an item to fill the reply.
  - Name each PR, branch, task and agent by a name that the human knows. Leave out hashes, paths, commands and test counts unless the human needs one to act.
  - Give each thread exactly one status tag. The tags are `[merged #N]`, `[open PR #N]`, `[in flight <branch>]`, `[verified, uncommitted]`, `[reverted #N]`, `[planned, not started]` and `[blocked: <reason>]`. A thread with no tag is not done.
  - Say what changed for the human, not how the Bot did it. Give the source of each fact or mark it as an inference. Keep planned, dispatched, implemented, verified, merged and released states distinct.
  - When the work ran unattended, end the reply with an `Attention` section. Name the reviewer model if an independent read-only review ran; a different family is useful, not required. List decisions with weak or missing evidence, verification that the work claims without proof, and choices that look risky in hindsight. If independent review was unavailable, say so. "No flags" is valid only after an actual check.
  - Adapted from the pstack ketchup and recall skills (cursor/plugins, MIT, Lauren Tan).

## Lessons Retro
`tasks/lessons.md` is the one lessons ledger. It has the role of a root `LESSONS.md`. Do not add a second lessons file. The retro and maintenance triage read the ledger. Sessions run `rh rules status --active` at start instead of reading the full ledger; read `tasks/lessons.md` directly only for a Lessons Retro or ledger edit. Current code and evidence take precedence. Keep the path; do not move lessons to docs/.

- The ledger keeps one watermark line before the first entry: `reviewed-through: <full commit SHA>`. If the line is missing, the first retro reviews the last 24 hours and adds it.
- Two events start a retro: the close-out of a batch parent (`repo-harness-issue-flow` `references/orchestrator.md` §10) and a release that shipped. No timer and no workflow starts one.
- The orchestrator starts the retro and dispatches a worker for the ledger PR. It also checks the watermark for the fallback condition at each close-out (`repo-harness-issue-flow` `references/coordinator-gh.md` §10).
- Fallback: a retro is due when the watermark commit is older than 7 days or more than 100 first-parent commits behind `origin/main`. Either threshold alone makes the retro due.
- Review the default-branch history after the watermark: `git log --first-parent <watermark>..origin/main`. Skip commits that change only `tasks/lessons.md`.
- Look for three signals: a fix that repairs recent work, a change that should not have merged, and verification that was too thin for the changed behavior. A revert or a follow-up hotfix is evidence.
- Add at most one entry for each theme on one day. Keep the fields that `rh run maintenance-triage` reads. `- Date:` starts each entry:

```markdown
- Date: <YYYY-MM-DD>
- Name: <2-5 word rule name>
- Mistake pattern: <stable theme key>
- Prevention rule: <rule>
- Enforced by: <path to check, test or guard> | judgment
- Missed by: self-verify | ci | independent-review | human | none | unknown
- Why: <what failed and what it cost>
- Triggered by correction: <commit SHA, PR or issue>
- Seen: <N>×
```

- `Mistake pattern` is the immutable theme key: lowercase words joined by `-`. For a repeat, copy the key exactly; `Name` can change. Maintenance triage and the `LedgerEnforcement` check group entries by the key. `Seen` is the cumulative event count of the theme, up to and including this entry. Do not edit `Seen` on older entries.
- A new correction event adds 1 to the last valid cumulative `Seen` value of the theme. A change of format, classification or enforcement adds nothing.
- A theme key never leaves the ledger. A rename changes only `Name`. A split keeps the key and its maximum `Seen` on the existing theme and starts a new key for the other part.
- A merge of one cumulative series keeps its key, the maximum `Seen` value, the `Promoted` and `Enforced by` values and every `Triggered by correction` reference of the entries it replaces. Add the consolidating PR to that list; never substitute it for the earlier references. Maintenance triage reads the ledger history and fails an entry whose only reference is a consolidation commit.
- A history migration sets the start value of `Seen` from the history evidence, not from the number of references.
- `Enforced by` names the file that fails when the mistake comes back. For an architecture or type fix, name the file that makes the mistake impossible. `judgment` means that no file catches the mistake.
- `Missed by` names the check layer that should have caught the mistake before merge. `unknown` means that the evidence does not show the missed layer; the entry's `Why` says which evidence is missing. `none` means that no layer applies and that this was checked.
- An entry with `Missed by: independent-review` adds its `Triggered by correction` PR/SHA and date to the row for the producer in `agents/fleet/known-gaps.md`. The producer is the model or harness in the `Agent:` line of the issue claim for the PR's branch; a claim that names none leaves the producer unknown and adds no evidence. Add or remove rows as that file requires. Do not copy the table here.
- From `Seen: 2×`, fix the mistake class in the PR that adds the entry. Use the highest level that works:
  1. Architecture or data structure: one owner for each state, one way to do each task, and no old path that an agent can copy.
  2. Types that cannot express the mistake.
  3. A check whose error names the fix: the file, type or function to use.
  4. A test.
  If no level works, write `Enforced by: judgment`.
- A new check or test must fail on the real commit that had the mistake and pass after the fix. Put both results in the PR.
- At `Seen: 3×` with `Enforced by: judgment`, promote the prevention rule into root `AGENTS.md` and root `CLAUDE.md` in the same PR. Add `- Promoted: <PR>` to that entry. A consolidated entry lists every `Promoted` reference of the entries it replaces, separated by `, `. A rule with a structural enforcer does not go into the root files.
- When the mistake can no longer occur, delete its text rule from the agent instruction files. Keep its ledger entries.
- Each retro advances the watermark to the last reviewed commit, also when it finds no lesson. If an earlier retro PR is still open, update that PR. Do not open a second retro PR.
- Reset: with the owner GO for the PR head, a PR may set `reviewed-through` to a named commit without a review of the skipped range. That PR body states the old watermark, the new watermark, the number of skipped first-parent commits and the reason. Merge that skipped-range reset PR only after explicit owner GO from the repository owner (Aimpact for repo-harness) for one reviewed head SHA (`gh pr merge <pr> --squash --match-head-commit <reviewed-sha>`). Task-level publication authorization does not replace that GO.
- Routine `tasks/lessons.md` updates (Lessons Retro runs and task corrections) ship through a Low docs-only PR using the normal Low PR path (executed verification commands and a rollback line in the PR body), without waiting for a separate owner GO on the head. Only a skipped-range watermark reset (above) requires explicit owner GO. Lessons are not task logs. Ordinary tasks record a one-time decision in the issue or PR.

## Internal and external PRs
Every PR is internal or external, never both. Classify it with the single rule in the `repo-harness-check` reference `references/pr-verification.md`, section Classification. An ambiguous result is external.

### Internal PR flow
An internal PR uses Daily Flow step 5 and the main-merge boundary in [Four operation boundaries](#four-operation-boundaries). The external PR flow does not apply to it. Routine `tasks/lessons.md` updates follow the Low PR path; only a skipped-range watermark reset follows the owner GO rule in [Lessons Retro](#lessons-retro).

### External PR flow
An external PR never uses the internal flow. A worker produces the ready-for-GO bundle from `references/pr-verification.md`, whose hazard scan uses the [change hazard list](#change-hazards). The PR merges only after automated checks pass and the repository owner gives an explicit GO for the reviewed head SHA. Merge with `gh pr merge <pr> --squash --match-head-commit <reviewed-sha>`. A new head SHA needs a new bundle and a new GO.

## Four operation boundaries
- Main merge requires explicit current-task authorization, current automated checks, no outstanding change requests or unresolved review threads that a person started, exact head/base and conflict safety.
- Only merged, clean, inactive worktrees/branches may be deleted automatically; other deletion requires the user.
- Credentials and secrets (I1) and deletion that git cannot restore (I2) require user approval of the exact change.
- Release and production effects require user approval of the exact artifact and operation.

## Bot and worker
PM is a shared role across Bot hosts. The PM handles user communication, task
breakdown, dispatch, follow-up and evidence-based reports. Coding agents own
source edits, tests and repairs. Follow the shared PM boundary in the
`repo-harness` Skill for the permitted tool surface and reporting duties.
Keep direct development sessions and explicitly assigned coding workers outside
that PM restriction. Each host owns coding-agent execution through its harness.
herdr-core (`hc`) owns terminals, and Herdr.app owns panes and visibility. A new Bot host adapts to that path; it does not add a new coding
runtime or task authority.

In the remaining unconfigured legacy seat workflow, the orchestrator is the coordinator and integrator of
`repo-harness-issue-flow`. Start it with the argv that
`rh seats argv orchestrator` prints. It dispatches work and follows
PRs and CI. It edits no product code. It may call the read-only role
`explorer` (and `research` with `Workspace: inherit` on Antigravity). Writes, the
gatekeeper review and the Codex cross-review never run as its sub-agents: they
run in Herdr seats, for worktree isolation and one writer per file.

For a configured logical PM in normal mode, evidence and risk determine whether to request independent review and what to propose to the owner. The owner explicitly decides whether to merge the exact head through native publication; neither a typed turn nor an observed continuation grants a PM merge tool. Native acceptance evidence, required checks, holds, permissions and outstanding review findings still apply. Never fabricate an independent PASS or infer worker reclamation from a merge. Night Shift is off by default and not yet implemented: any future bounded autonomous publication requires a separate explicit owner enablement, and real high-risk uncertainty remains parked. Other legacy orchestration paths retain their current review rules.

For both paths, the bot selects scope, worker and verification by risk. Use independent review for large changes, I1/I2 paths or model uncertainty; do not rerun a passing check or require multiple re-gates.

### Change hazards

A hazard is a change that runs or exposes code, secrets, data or network access on a machine or in CI. One hit on any item sets an internal PR to High under [Review by risk](#review-by-risk). An external PR stops and escalates under its protocol; that behavior does not change.

<!-- review-hazards:list:begin -->
The board rule R3 reads only the rows with `path_visible: true`: a changed path that matches one of their patterns is a hit. Reviewers apply every row.

| Hazard | Paths that R3 reads |
| --- | --- |
| Changes a workflow or other CI configuration under `.github/`. | `.github/**` |
| Changes a release, publish, update or install script, or a package script that runs at install or release. | None (`path_visible: false`) |
| Reads credentials, such as tokens, keys, `~/.ssh`, `~/.npmrc` or credential environment variables. | None (`path_visible: false`) |

R3 and the tier skip a `ci-config` hit on a modified file that matches `.github/workflows/*.yml` or `.github/workflows/*.yaml` when every YAML key that the diff changes is on or under `jobs.*.timeout-minutes`, `jobs.*.steps.*.timeout-minutes`, `on.*.paths` or `on.*.paths-ignore` (`*` matches one key or list index). The board reads the file at the merge base and the head commit. A cleared edit is at least Medium. An added, removed or renamed file, another changed key, and a failed read or parse stay High.
<!-- review-hazards:list:end -->

### Review by risk
The diff sets the tier. The author does not: a human change and a model change with the same diff get the same tier. One hit on a higher signal sets the higher tier. A `tier:high` label raises the tier; a `tier:low` or `tier:medium` label does not hold a diff above Low, and child issues do not need a `tier:low` label to take the Low path.

| Tier | Signals |
| --- | --- |
| Low | Default for ordinary features, refactors, file splits, bug fixes, tests, docs (outside `docs/spec.md` and `docs/adr/**`), and the generated projection PR (`archctx/projection`), of **any line count**. A hit on `docs/spec.md`, `docs/adr/**`, the High list, the change hazard list, an I3 path, an auto-pilot owner-park path (the source of a renamed file counts), an incomplete file list, or an open pull request with an unresolved review `FAIL` is never Low. |
| Medium | Product spec (`docs/spec.md`), durable architecture decisions under `docs/adr/**`, cleared workflow edits under `.github/workflows/`, other non-dual High-list or owner-park paths, or an open pull request with an unresolved blocking review. |
| High | Any hit on the [change hazard list](#change-hazards) or the [High list](#high-list): credentials, tokens and secrets (I1); deletion/overwrite guards (I2); release, publish and deploy, including `deploy/sql/`; repository-configured I3 paths; or a `tier:high` label. |

#### High list
<!-- review-high-list:list:begin -->
The board rule R5 reads only the rows with `path_visible: true`: a changed path that matches one of their patterns is a hit. Reviewers apply every row to the whole diff; a path outside the patterns can still be High.

| High signal | Paths that R5 reads |
| --- | --- |
| Reads, moves or exposes credentials, tokens or secrets, or changes guards for these operations. | None (`path_visible: false`) |
| Changes paths that delete files, worktrees, branches or seats, or guard against deletion or overwrite. | `src/effects/board/closeout.ts`, `src/cli/installer/uninstall.ts`, `scripts/ship-worktrees.sh`, `src/effects/state/coordination-worktree-topology.ts` |
| Changes release, publish or deploy, including `deploy/sql/`. | `deploy/sql/**`, `src/core/release/**`, `src/effects/release/**`, `scripts/check-npm-release.sh`, `scripts/check-release-published.sh` |
<!-- review-high-list:list:end -->

The fixed seat review schedule below retains its existing scope outside the configured logical PM path. For a configured logical PM, use [Bot and worker](#bot-and-worker) to decide whether to request independent review and propose an exact-head decision to the owner. The native acceptance and publication checks still apply; no PM judgment replaces their evidence. The tier and hazards remain risk facts.

Review depth, seats, rounds, carry and the finding bar live in [references/acceptor.md §1](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts), [§2.2](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds) and [§3](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings). The Acceptor SOP owns the round, findings and publish steps.

Low accept-seat skip: a Low PR (ordinary features, refactors, fixes, tests, and docs of any line count outside High/Spec/ADR/I1/I2/I3) whose `Required / CI` is SUCCESS on the PR head takes no accept seat and no acceptance record — both inside and outside auto-pilot (unless `low_tier_skip` is explicitly set to `false`). Do not dispatch a Codex or Herdr accept seat for it. `Required / CI`, author checks, and answered review-bot comments are the proof surface (`Rollback:` defaults to `git revert --no-edit <squash-commit>`). Medium and High keep the Acceptor SOP (1 independent review off I1/I2/I3; 2 parallel reviews for I1/I2/I3 dual heads).

Worked example (docs-only Low path): the PR edits `docs/bot-onboarding.md` only. The author runs one check command and records the command and its outcome (exit 0) in the PR body. `Required / CI` is SUCCESS on the PR head. The PR needs no reviewer, and it is eligible to merge with no accept seat and no acceptance record.

Rules for every tier (the fixed seat schedule applies to legacy paths, not the configured logical PM exception above):
- A model family is not a per-PR merge condition (owner decision [M9/P30](https://github.com/aimpact-inc/repo-harness/issues/4636)). Use a different family when it adds value. Optional read-only milestone review (for example Neon or Carbon if available) can identify recurring issues; it neither substitutes for required PR evidence nor blocks individual PRs.
- Start cross-model consultations (for example, `repo-harness-cross-review`) and peer-pane plan consultations only on explicit invocation or an unambiguous review request. Ordinary requests to check or improve code do not authorize a dispatch. Consult a peer mid-plan only for a design choice that remains open.
- Follow the active workflow profile. Lite work goes from brief to edit to targeted verification without plan or contract files. Work-package planning uses the repository's file-backed plan flow.
- Run one review per boundary. Reuse the verdict of a passing gate unless the user explicitly requests a second pass.
- The reviewer grades only the lines that the diff changes. A defect that main already has is a non-blocking note, never a `FAIL`. P2 and P3 findings stay in the review record; only a P0 or P1 defect or an owner-named item opens an issue.
- Outside issue-flow acceptance and the configured logical PM path, use one reviewer by default. If the diff touches I1 (credentials or secrets), I2 (irreversible deletion of user files or production data), or a repository-configured I3 path, run a second independent review in parallel on the same head. Allow up to two rounds. Round 2 covers only the round-1 fixes. Carry a round-1 pass unless the fix leaves the failing reviewer's files. In that case, the passing reviewer checks only that delta.
- Legacy issue-flow review depth and dual-review triggers follow [references/acceptor.md §1](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts). Its review rounds follow [references/acceptor.md §2.2](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds). The reviewer reads CI on the exact head and the recorded evidence, and does not rerun a passing check ([references/acceptor.md §2.1](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#21-evidence)).
- When an independent review ran, the PR description lists each finding with its disposition: fixed, or closed with the reason.
- The security bar is I1 (no user key, token or credential leaks) and I2 (no deletion or overwrite of a user file without authorization). The P0–P3 finding and trigger bar lives in [references/acceptor.md §3](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#3-findings).
- A low tier adds no compulsory seat review. A new test file or a rebase does not raise the tier.
- Changing implementation and test assertions together does not raise the tier. Within the tier's existing review, check whether assertions preserve the intended behavior and whether removed or weakened coverage has a valid requirement-based reason. At Low, the author performs this check in self-review. Record the reason for each assertion change in the PR; never change assertions only to make a test pass. Do not dispatch a separate test-review gate.
- A parent, coordinator or merge session reuses recorded acceptance when the reviewed diff, relevant base context, verification inputs and environment still match, and the review meets the current tier. The PR records the reviewed revision or diff, commands, results and finding dispositions. A change of session or reviewer is not a reason to repeat acceptance.
- After a change, verify the affected behavior. The review scope of each round after a change is in [references/acceptor.md §2.2](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds). Retain valid evidence for unchanged scope; add only missing tier coverage. A rebase alone does not require a new full review, but changed base behavior or conflict resolution can invalidate affected evidence. Reuse never substitutes for required checks on the current head or the current-main merge requirement.
- A downstream repository maps its own release surfaces, for example public API, wire format, DDL/SQL and permissions, to the High tier.

### When work stalls

- For `pending` CI or a live claim, watch the existing run and continue other ready work. Pending main push CI follows Daily Flow step 5. Check a stalled worker's claim, branch and last side effect before handoff. Follow the coordinator's stalled-worker procedure.
- A network drop or unknown failure permits one retry of a read-only or idempotent call. After two failures, stop repeating that approach. Narrow the work or change the route within the task. Keep the CI and review limits in issue-flow.
- For an uncertain write (`merge_outcome_unknown`, `unknown`, `ambiguous`, `unproven`), lost identity (`identity_lost`), malformed or empty lease directory, or recovery request (`reconciliation_required`, `recovery_required`), stop that operation fail-closed. Inspect the same request and provider receipt read-only. Never replay an unknown effect, launch a competing writer or treat missing evidence as success. If reconciliation needs the owner, park the affected work and its dependents.
- Clear conflicts first. Triage threads and watch CI in parallel. Classify failures before retry. A suspected flake gets one fresh build. An identical second failure needs diagnosis. Use the review-comment triage reference of `repo-harness-check`.
- Route technical questions to the coordinator first. Preserve explicit stops and the four operation boundaries. Under auto-pilot use the parking rules below. Continue independent work while a decision is pending.

Architecture docs remain references. Update them only when responsibilities or boundaries change; no per-edit drift queue, workstream sync or automatic agent-context block. Ordinary work has no plan/contract/review/notes prerequisite. Record a one-time decision in the issue; PRDs are for real new products.

Outside auto-pilot, park a gate and continue independent work. A gate is a decision that only the human can make. It is one of four kinds: an irreversible action, a product or preference call that no experiment settles, a standing rule that contradicts observed reality, or a dead end that survived a replan. Frontier nudges, retries, CI flake triage, review-thread triage, format fixes and "should I keep going" never reach the human. The GitHub issue and PR are the task authority. When the task has an issue, post a parked gate in the issue status comment (the `repo-harness issue status` format) under a `Gates:` list. When the task has a PR but no issue, park it under a `Gates:` list in the PR description. When the task has neither, park it in the catch-up reply of the current conversation. Give each gate an id, the question, the options, the recommended option, and what happens if no answer arrives by a stated time. Route the remaining work around the gate. The [catch-up reply](#report-sop) lists open gates first. A reply to a gate is a human comment on the same issue. The Bot reads that comment back and verifies the required authority before it acts. A comment alone cannot grant local authorization.

For a multi-PR coordination run, the issue and its PRs are the coordination state. The issue body lists the execution steps. A run log, when kept, is an append-only list of events. Derive an owner summary from the run log, or write the summary once at closeout. Approval text goes in the PR description, not in a separate file.

## Auto-pilot mode

Auto-pilot lets the `orchestrator` seat plan, dispatch, and merge batch-parent work without per-batch or per-PR owner approval when `publication.acceptance_merge` is `on`. Non-I1/I2/deployment standalone open issues auto-intake into the workshop batch after a dual sign-off of the orchestrator and a council member from a different model family (`rh seats council --issue <n> --members <member>`, then `rh board post decision`, `rh board triage-apply`) with no owner approval gate; unattended dispatch and merge execute batch-parent units once attached.

- **Local activation and stop.** Only the owner's local instruction (typed in the orchestrator's pane) turns auto-pilot on or off. A GitHub comment, issue text, PR body, webhook, or peer message alone never enables it. Run `rh autopilot start` to write local state (`<git-common-dir>/repo-harness/autopilot.json`). `/repo-harness-autopilot` without a subcommand turns auto-pilot on when off, shows status without changes when on, and reports an error without changes when the state cannot be read. Run `rh autopilot stop [--reason <text>]` to stop auto-pilot at once. Run `rh autopilot status` to inspect state, last dispatch, and active parked items. An explicit local stop or no-merge instruction always wins.
- **Dispatch planning and Board SSOT.** The orchestrator plans each dispatch wave itself and starts one attention watcher for each parent with `rh board attention start --parent <n> --review`. While auto-pilot is on and a parent of the repository is watched with `--deliver`, the Supervisor sends `[rh-notice] capacity-ready #<parent>` to the orchestrator mailbox when a worker slot frees up. The orchestrator reads `rh board read --parent <n> [--json]`, standalone open issues, open PRs, CI and review state, `rh quota` and active parked items, validates a triage manifest offline with `rh board triage-check --manifest <path>`, and posts decisions and holds with `rh board post decision` and `rh board post hold`. GitHub Board is the single source of truth: no plan or retro lives only under `/tmp`. With auto-pilot off, no unattended dispatch or merge starts, and work in an approved batch follows the normal dispatch rule.
- **Merge bar while auto-pilot is on.** `rh board merge` enforces the auto-pilot merge bar for batch-parent PRs and calls `rh publication merge` as its executor; never call `rh publication merge` directly to skip it. While auto-pilot is on, the attention watcher runs `rh board merge` when `boardMergeDecisions` returns a merge (plus worker FAIL/red-CI relay, closeout, and reap), logs each merge on the PR, and sends the orchestrator a pointer notice; dispatch stays with the orchestrator (owner, 2026-12-04 13:18 UTC "全部建，engine 自动合并派发", narrowed 2026-12-05 03:21 UTC "全部同意", #3901). The full auto-pilot merge bar, owner-parking path list and `low_tier_skip` rule live in [references/orchestrator.md §9.4](../../assets/skills/repo-harness-issue-flow/references/orchestrator.md#94-auto-pilot-mode), with review depth, rounds and carry in [references/acceptor.md §1](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#1-who-accepts) and [§2.2](../../assets/skills/repo-harness-issue-flow/references/acceptor.md#22-rounds).
- **Council restraint while auto-pilot is on.** When auto-pilot is off, keep the existing planning and consultation ladder. While auto-pilot is on, keep `rh seats council` at zero members by default, except for the one member that signs a decision without a PR ([orchestrator.md §3.2](../../assets/skills/repo-harness-issue-flow/references/orchestrator.md#32-second-signature-without-a-pr)). Start with one cross-family member when code inspection and probes do not settle a technical or architectural trade-off. Use two or three members only for a rare major contract or architecture fork. Never use council to decide I1, I2, or production deployment boundaries.
- **Non-blocking parking.** Only High security / I1 / I2 uncertainty (`high_security_uncertain`) and production release or deployment requests (`deployment_request`) ask the owner. Park an item with `rh board post hold --target <item> --park <category> --reason "<one-line decision>"`. Clear a path-required PR park only with a strictly newer write-access `rh board post release --target <pr> --fields-file <file>` on that non-truncated PR thread (`truncated: false`) carrying matching `category` and exact normalized full (40- or 64-hex) `subject` (`head_sha`); providing only one of `category`/`subject` fails closed with `board_post_fields_invalid`, and a plain `Reason:`-only release never clears a path-required PR park. Issue and parent holds (including parks posted on an issue thread and ordinary stops) clear with a strictly newer plain `Reason:`-only release on that same thread (a bound `Category:` + `Subject:` release leaves an issue hold active). Parked PRs silence attention rules A1, A14, A15, and A20. `rh board dispatch` skips a parked unit (`parked`), and ordinary dispatch skips its open `blocked-by` dependents (`blocked`). In `merge_order`, a park blocks only its own item and items with an open `blocked-by` path or stacked-PR dependency on it. Ordinary non-park holds keep their place in `merge_order`. Worked dependency case: `merge_order` is `[A, C, B]`, where A is parked for a deployment decision, B has an open `blocked-by` link to A, and C does not depend on A or stack on A's PR branch. A and B wait, and C merges past parked A once C's own gates pass.
- **Resilient attention watcher and owner notices.** `rh board attention --watch` wakes via `hcEvents` alongside polling deadlines, backs off `1m -> 5m -> 15m` on transient collect/source failures (`GhOutputLimitError` stays fatal) while emitting `[rh-attention] P1 watcher-collect-error #<parent>` on failure 3, and includes `A11`/`A14`/`A18`/`A20` in auto-pilot renudge eligibility. Every finding goes to `orchestrator`, `R1`–`R9` included. A22 compares the progress fingerprint `(screen_hash, child_pids_digest, transcript_bytes)` after `> 5m` of work. A stalled `orchestrator`, and a finding that stays open after `MAX_SENDS_PER_FINDING = 3` notices to it, give one owner notice on the configured notify channels, never another notice to the stalled seat. One stalled turn gives at most one owner notice, and a repository sends at most `OWNER_NOTICES_PER_DAY = 8` in 24 hours. The watcher emits `R9` (`batch_merge_opportunity` / `Batch-mergeable PRs`) when `>= 2` accepted file-disjoint same-base PRs qualify (direct sequential merge in plan merge order via `rh board merge` / `rh publication merge` with no `batch/*` integration branch, no new PR, and no new CI run). Native orchestrator reset requests are retired; historical unsettled evidence remains available for explicit PM cutover.
- **Soft concurrency target.** Keep about 5 busy writer seats and 5 CI runs active in parallel when disjoint ready issues exist, with auto-pilot on or off, within the 8 live-worker coordinator limit. Workers waiting for CI or review (`done` or `idle`) use no busy slot. This target is advisory, not a quota. Never create or propose synthetic issues to fill idle seats. One push per round and no duplicate CI runs still apply.
