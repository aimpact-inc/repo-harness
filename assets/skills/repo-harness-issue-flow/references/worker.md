# Worker SOP

You deliver one claimed bundle or PR slot as one PR. Execute the coordinator's
brief and report evidence on the board. Use `board.md` for claim and dependency
rules and `templates.md` for comment shapes.

## 1. Read and check

1. Read `.repo-harness/dispatch-input/<lead-issue>.md` first, using the path
   in the launch packet. Read the unit and claim metadata, parent plan slice,
   issue bodies and relevant comments. Apply coordinator decisions and scope
   changes. Open the matching ADRs and named files. Treat bot comments marked
   as reference material. Use the verification commands in the input.
2. If the file is absent or marks an item `unavailable`, recover the missing
   issue, claim, parent plan or dependency information online. Start with
   `gh issue view <n> --comments` for each affected issue. Use paginated
   `gh api` for long threads and `gh issue view <n> --json parent,blockedBy`
   for relationships. Read relevant linked PRs for stacked or existing work.
3. Work from closed dependencies or the authorized early-start plan. When
   early work needs unmerged code, start from the producer's PR head, use
   its branch as the PR base and keep the PR draft until it merges
   (`board.md`, Topology). Compare the named files, architecture slice and
   ADRs with your base. Raise a boundary question if they conflict with the
   brief.
4. Follow the launch packet's execution mode and the dispatch input's budget
   metadata (`Time ceiling`, `Dispatched at`, `Resource posture`):
   - `deep (Tier S)`: own self-directed exploration, root-cause tracing and
     convergence within the declared boundaries and acceptance checks. Use
     available time to reach verified convergence; do not stop early for
     handoff unless blocked.
   - `fast-a (boundary-locked)`: follow the locked boundaries and L2 skeleton
     literally. You may use `explorer` for read-only discovery. Stop with a
     boundary question on any unclosed design branch (§4).
   - `fast-b (strict-bounded)`: stay strictly within the `<=10`-file
     single-module scope with no sub-agent fan-out. Run the declared
     verification command and stop with a boundary question on any gap (§4).

## 2. Claim

The coordinator claims the writer role for you before dispatch. Match each
issue, claim URL and branch in the input to the launch packet and worktree.
Use your claim identity in board comments. Do not post a claim of your own.
Without a claim that names you, do not start. Stop if another writer holds
the role. Silence and age leave a claim in force.

For online fallback, find the coordinator's comment. Read the claim back
and check the required fields in `templates.md` § issue claim, including
`Agent:` and `Branch:`. Report a missing or invalid claim to the coordinator.
For an invalid claim, name the missing fields and wait for the coordinator's
`Status: released` comment and a complete claim (`board.md`). Stop on an
uncertain read or post and verify it before retrying.

Automated dispatch supplies the worktree. For manual dispatch, use the
coordinator's base and branch to create it if needed:

```bash
git fetch origin main
git worktree add -b <type>/<issue>-<slug> /tmp/<repo>-wt-<issue>-<slug> origin/main
```

For authorized early start, use the producer's head in place of `origin/main`.

## 3. Implement inside the boundary

Apply `Do`, `Module and files`, `Boundaries` and the delete list. Follow the
repository's working rules for implementation and tests. Run the acceptance
checks, including the negative cases. Explain in the PR which existing
assertions changed because the issue changed the expected behavior.

Search the changed files for siblings of the same defect and tier. In
`deep (Tier S)`, consolidate same-file same-tier siblings directly and report
them in the PR body. For cross-file siblings, or for any sibling in
`fast-a (boundary-locked)` or `fast-b (strict-bounded)`, send
`[rh-question] sibling <file:line> <size>` to the coordinator before PUSHED.
Act on a `CONSOLIDATE` response inside the affected files. Report siblings
outside these files in the PR body (`coordinator-gh.md` §4.2).

Review `git diff origin/main...HEAD` against the issue's file scope,
deletion list, error behavior and acceptance criteria before you push.

### 3.1 Architecture loop

This loop applies only when two conditions hold: `rh arch projection status
--json` reports `modelAuthority.source` `archcontext` and
`modelAuthority.ready` `true`, and the issue changes module or capability
boundaries, adds an entrypoint, or binds `Refactor IDs:`. Skip the loop when
either condition does not hold.

1. **Before the first edit:** `rh arch prepare --task "<issue title>: <Goal section>" --json`.
   Read `posture`, `constraints` and `resources` from the answer. On
   posture `intervention` or `proof-required`, stop coding and post a
   `boundary question` with the posture and `recommendedTargetState`.
2. **After each group of edits that changes a module boundary or adds a
   file:** `rh arch checkpoint --changed-path <path> --json`, one
   `--changed-path` for each changed path. Read `items` and
   `actionsRequired`. An empty `items` with `coverage` `partial` or
   `unknown` is not proof of no debt. Say so in the PR body.
3. **Before you open or update the PR:** `rh arch complete --head-sha <head> --json`.
   Put each item of the answer in the PR body section `Architecture slice`,
   or fix it. On a `stale-context` finding, run step 1 again.
4. **When the issue binds `Refactor IDs:` (`recommendation.<hex>`):** commit your
   code fix first, run `rh arch refactor verify <id> --json` to confirm
   `disposition === "resolved"` and read `resolutionDigest`, then run
   `rh arch refactor resolve <id> --resolution-digest <resolutionDigest> --reason "Resolved in #<issue>"`,
   record that pre-commit `verify`/`resolve` `resolutionDigest` in the PR body,
   and commit the updated `.archcontext/refactor-decisions/<id>.json` file on
   the PR branch. Committing the decision file advances `HEAD` and shifts
   subsequent live `resolutionDigest`, while `verify` preserves the committed
   digest in `historicalReceipt.resolutionDigest`.

This section names commands only. Practice text, matching rules and
checker logic stay in ArchContext. A model change follows the
`repo-harness-architecture` skill.

The loop is advice, not a gate, except step 4 when `Refactor IDs:` are
explicitly bound on the issue. When a command exits non-zero for a setup
reason (`AC_MODEL_ADOPTION_REQUIRED`, `AC_CODE_FACTS_UNAVAILABLE`,
`AC_CODE_FACTS_NOT_READY`), report it in the PR body and continue.

## 4. When the boundary is wrong

Stop when the work needs a file outside scope, conflicts with a contract,
or leaves an error case or design decision open. Use the same rule when a
simpler existing path would change the brief. Post a `boundary question`
with `To: coordinator`, the exact blocker, `file:line` or command evidence,
and the smallest options. Post `issue claim status` with
`Status: blocked; claim remains active`. Resume after a coordinator
`scope change` or `decision` answers the question.

## 5. Verify

Run the acceptance commands once on the head you will push. Use the
repository's documented typecheck and affected tests if the issue declares
no command. For a Medium or High draft-first PR (§6), run the declared fast
test command before each push. A manual packet gives it as `Test:`. This
check supplies behavioral evidence until full `Required / CI` runs. Record
the head SHA, commands, pass counts and platform in the PR. The acceptor
reads this evidence and CI (`acceptor.md` §2.1).

For a High-tier I2 change, include a PR table for every path that the change
can remove, restore or overwrite. Cover absent, edited, recreated with the
same bytes, restored from backup, and replaced by a link. Give each state a
test or a reason that the step refuses. Use the identity recorded at write
time to prove ownership of a file.

## 6. Open the PR

- Title: `<type>(<scope>): <outcome> (#<issue>)`.
- Body: use the PR template. One `Closes #<issue>` line for each bundle
  issue that this PR finishes. Otherwise use `Refs #<issue>`. A PR stacked on a producer PR has
  the producer's branch as its base. Before marking ready or requesting review,
  populate `## Acceptance check` with one line per top-level `- ` bullet under
  `## Acceptance` across all closed issues (excluding `Verify:` command lines and
  nested sub-bullets): `- [x] <bullet> — <test name, command or file:line>` or
  `- [ ] <bullet> — deferred: <reason and owning issue #<n>>`. Keep diffs within
  your closed issues' declared modules, named high-risk paths, and
  `review.scope_line_limit`.
- Open **Medium** and **High** PRs as **draft** (`gh pr create --draft`) when
  targeting the repository's default branch (`main`) and the repository's CI
  provides the four draft fast checks (`Select test coverage`, `State boundaries`,
  `Typecheck`, `LedgerEnforcement`) plus `ready_for_review` handling. Keep the
  **ready-first** workflow (`gh pr create` without `--draft`, running full
  `Required / CI` before review) for: (1) downstream repositories without those
  four draft fast-check jobs and `ready_for_review` trigger, and (2) non-stacked
  PRs targeting a non-default maintenance/release branch (because `reviewGateSkip`
  treats non-default bases as stacked drafts). Keep **Low** PRs **ready** as
  before (unless a dependency is unmerged), so Low PRs run full `Required / CI`
  once without waiting on draft review. Keep a stacked consumer PR (or any PR
  with an unmerged dependency) draft until its producer merges (`board.md`,
  Topology).
- Commit, push and open the PR when §5 passes. Pi `magpie/codex/*` workers
  push directly. The coordinator pushes for a native `codex` sandbox worker
  in a linked contract worktree (`board.md`, One pusher per PR). On a
  draft-first PR, the coordinator promotes the Round 1 `PASS` head. The
  worker promotes a Round 1 `FAIL` fix head per §7.
- Post `issue claim status` with `Status: ready for review; claim remains
  active`, the PR URL, the head SHA and the fast-check / verification state, in
  the shape of `templates.md` § issue claim status: not wrapped in a fence,
  header first.

Use the optional `## Rule opportunity` section from `templates.md` when a
check or review exposed a missed rule. Use the optional non-blocking
`## Harness friction` section from `templates.md` when you observe friction in
an environment, tool, rule, SOP or budget surface; omit it when none occurred.

### 6.1 Architecture slice in the PR

Run `rh arch projection slice --base <ref>` after committing the change. Paste its Markdown into the PR body when the branch changes the model or a capability entrypoint. The slice links to each capability document at its path and SHA at the PR base. It marks a capability document absent at base when no base document exists. If the command fails, report the error in the issue claim status.

## 7. CI and review loop

You are the head owner. Only you push to this branch.

- **One push per review round.** Collect the whole verdict bundle of a
  round, then fix and push once. Do not push while a CI run that is merge
  evidence is running: a push cancels that run and starts another. A
  stacked writer commits locally and pushes after its producer merges.
  Retarget the PR to its new base before that push, never after: a
  retarget is an `edited` event, and a push to a PR whose base conflicts
  starts no CI run. A late retarget leaves the head with no run at all.

- **CI red.** Read the failing log and fix the cause. For a draft-first PR,
  run §5 before pushing. When Round 1 returns `FAIL` on a Medium or High
  draft, push the Round-1 fix once and mark the PR ready (`gh pr ready <pr>`
  when the producer has merged or there is no producer). Full `Required / CI`
  runs before Round 2. On a ready PR, keep the existing review round and
  apply the fix-delta rules in `acceptor.md` §2.2. Rerun a job once for a
  proven unrelated failure, such as a runner fault, and record it on the board.
  After three failed fix rounds, post `Status: blocked` with the evidence and
  stop.
- **Acceptance records.** Read the acceptance records and review threads
  on your PR yourself (`gh pr view <p> --comments`, `gh api`). Run each
  fix round without a relay from the coordinator: fix, run the affected
  checks, push, answer the threads. The fix-loop rule of `SKILL.md` and
  `acceptor.md` §2.2 sets the rounds. The coordinator starts each review
  with `rh board review`; you do not start one.
- **Review threads.** Fix each P0 and P1 in this branch. Reply in the
  thread with the fix SHA. Do not resolve another reviewer's thread. When a
  reviewer finding requires changes in an unlisted architecture module or an
  unlisted high-risk (`I1`/`I2`/`assets/review-high-list.v1.json`) path, ask
  the coordinator to open a follow-up issue instead of expanding the PR silently
  (unless a logged `Joint decision (orchestrator + advisor)` approves the extra
  scope on the PR). A P2
  stays in the review record, with no fix round and no issue: the
  coordinator resolves its thread. For a P3 or a finding that you dispute, reply with
  your reason and leave the disposition to the coordinator.
- **Fix the class.** A fix removes the trigger of the finding and of each
  sibling that the finding lists. A new guard, migration or fallback that
  no finding names needs the word of the coordinator first. Cover the
  listed inputs in one table-driven case and name them in the fix commit. After a
  second finding in one bug family, push no other instance fix. The
  coordinator first chooses a design change or rule 3 of `acceptor.md`
  §2.2.
- **Pre-check before review.** Before asking for Round 2, check the delta for
  sibling cases, missing test branches and changelog accuracy. Claude and
  non-light Pi workers may use `explorer` for discovery. `worker-light` does
  a self-check. The pre-check writes no review record.
- **Main moved.** A PR whose base is behind main merges with no sync, so
  merge main into your branch only for a conflict with main. A stale base
  is not a reason (`coordinator-gh.md` §8, CI red). When the coordinator
  posts `unblocked` for a stacked PR, test the head against main with `git
  merge-tree --write-tree origin/main <head>`. A clean result needs no
  merge of main and no new head. A conflict takes one merge of main (no
  force push), the affected checks and an `integration status` with the
  new head, the delta and CI; that new head takes its delta rows
  (`acceptor.md` §2.2, New head).
- **Never rewrite pushed history.** Other PRs may be stacked on yours.
  Fix review findings with new commits.
- **Someone else must push.** When a repair or integration must come from
  another agent, post a `handoff` that names the next head owner and the
  exact head SHA. Then stop pushing.
- **Report to the coordinator only `DONE <PR> <head>` or `BLOCKED <one
  question>`.** `DONE` means the PR is open, its checks pass and it is
  ready for review. `BLOCKED` is a boundary question or a fix-loop stop:
  a stop or coordinator-decision gate of this section (three failed CI fix
  rounds, the second finding in one bug family) or of `acceptor.md` §2.2
  (a blocking finding after round 3, an unconfined round-2 fix, a grown scope). Send no notice for a
  push, a green CI run or a FAIL that you fix yourself. Every host message
  to the coordinator starts with `[rh-notice] <kind> #<issue>`. Select the form by content:
  - **Simple:** a fact or a question that changes no board state and
    needs no decision. Examples: dispatch received, a factual question
    about the code. Send it as a message only, at most 3 lines, with no
    log text. `<kind>` is `info` or `question`.
  - **Complex:** a `boundary question`, an `issue claim status`, a
    `handoff` or an `integration status`. Post the comment first. Then
    send `[rh-notice] <kind> #<issue> <comment URL>` and a one-line
    summary. The comment holds the content. A report with evidence goes
    in an `issue claim status` (its `PR` and `CI` fields) or in the PR
    body.
  - When you are not sure, use the complex form. When the coordinator's
    answer to a simple question changes scope or decides an open point,
    it posts that answer as a `scope change` or `decision` comment.

## 8. Finish

The coordinator merges. You do not merge unless the issue's claim names
you as integrator under the owner's authorization. After merge:

1. Post `issue claim status` with `Status: done` (or `released`), the PR
   and the merge SHA, in the `templates.md` § issue claim status shape: the
   posted comment is not wrapped in a fence, and its first line is the
   header.
2. Remove your worktree: `git worktree remove /tmp/<repo>-wt-<issue>-<slug>`.
   Then `git worktree prune`.
3. If you lose access before you finish (quota, crash, session end), the
   last thing you do is post a status with the exact state: branch, head
   SHA, what is done, what is left, and the next command. The next writer
   continues from that comment.
