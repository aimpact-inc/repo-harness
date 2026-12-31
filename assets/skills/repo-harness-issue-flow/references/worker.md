# Worker SOP

You deliver one claimed issue, bundle, or PR slot as one PR. Execute the brief, verify locally in your worktree, open a ready PR, and report to the coordinator. Use `board.md` for claim/dependency rules and `templates.md` for comment shapes.

## 1. Read and check

1. Read `.repo-harness/dispatch-input/<lead-issue>.md` first, using the path in the launch packet. Read the unit/claim metadata, issue bodies, relevant comments, matching ADRs, and verification commands.
2. If the file is absent or marks an item `unavailable`, recover online with `gh issue view <n> --comments` (paginated `gh api` for long threads) and `gh issue view <n> --json parent,blockedBy`.
3. For authorized early start on unmerged code, branch from the producer's PR head, set the PR base to the producer's branch, and keep the PR draft until the producer merges (`board.md`, Topology).
4. If the project has a whiteboard issue (label `whiteboard`), read its goal and the sections of your part (`rh docs show whiteboard`). You never edit it. To change it, post a proposal there and send the orchestrator the link. Compare the versions again before you report `DONE`, and name them in the PR. If the repository has `docs/feature-tree.yaml`, also read your feature there, by the label `feature:<id>` of the issue, with its scenarios and `excludes` (skill `repo-harness-feature-tree`). You never change them in this PR.
5. Match the launch packet's execution mode (`deep` owns root-cause tracing and convergence; `normal` follows locked boundaries; `fast` stays within one module and `<= 10` files with no sub-agents).

## 2. Claim

The coordinator claims the writer role for you before dispatch. Match each issue, claim URL, and branch in the input to your launch packet and worktree. Do not post a claim of your own. Without a claim that names you, do not start. Stop if another writer holds the role.

For online fallback, find the coordinator's comment, read the claim back, and check the required fields in `templates.md` § issue claim (`Agent:`, `Branch:`, etc.). If fields are missing, report them to the orchestrator with `rh mail send --repository-id <repository_id> --role orchestrator --purpose report --body '<missing claim fields>' --message-id <id>` (omit `--thread-id` and choose `<id>` before the first send, then keep it on a proved non-admission retry) and wait for `Status: released` plus a complete claim (`board.md`). A `mail_recipient_relaunching` refusal stores no content. Keep the error and retry only that proved non-admission with the same ID, never an uncertain action. Read the claim back before retrying any uncertain read or post.

Automated dispatch supplies the worktree. For manual dispatch, create it from `origin/main` (or the producer's head for early start):

```bash
git fetch origin main
git worktree add -b <type>/<issue>-<slug> /tmp/<repo>-wt-<issue>-<slug> origin/main
```

## 3. Implement within the task goal

Apply `Do`, `Boundaries`, and the delete list. Follow repository working rules: no unrequested compatibility shims, aliases, or fallbacks; remove retired paths in the same PR; explain any intentional test assertion changes in the PR body.

You may edit adjacent files and same-defect siblings needed to complete the task cleanly, and note them in the PR body (provided they stay outside another worker's active files and outside unlisted `I1`/`I2`/high-risk paths). Review `git diff origin/main...HEAD` before pushing.

### 3.1 Architecture loop (only on boundary/model changes)

Applies only when `rh arch projection status --json` reports `modelAuthority.source` `archcontext` and `modelAuthority.ready` `true`, AND the issue changes module/capability boundaries, adds an entrypoint, or binds `Refactor IDs:`. Otherwise skip it.

1. **Before first edit:** `rh arch prepare --task "<issue title>: <Goal>" --json`. On posture `intervention` or `proof-required`, stop and post a `boundary question`.
2. **After boundary edits:** `rh arch checkpoint --changed-path <path> --json`. Note `partial`/`unknown` coverage in the PR.
3. **Before PR:** `rh arch complete --head-sha <head> --json`; include findings in `Architecture slice` or fix them.
4. **Bound `Refactor IDs:` (`recommendation.<hex>`):** commit code first, run `rh arch refactor verify <id> --json` (`disposition === "resolved"`), run `rh arch refactor resolve <id> --resolution-digest <resolutionDigest> --reason "Resolved in #<issue>"`, commit `.archcontext/refactor-decisions/<id>.json`, and record `resolutionDigest` in the PR.

On setup errors (`AC_MODEL_ADOPTION_REQUIRED`, `AC_CODE_FACTS_UNAVAILABLE`, `AC_CODE_FACTS_NOT_READY`), note in the PR and continue.

## 4. When to stop and ask

Stop with a `boundary question` (`To: coordinator`, blocker, `file:line`/command evidence, smallest options) and `issue claim status` (`Status: blocked; claim remains active`) **only** when:

- The fix requires an unlisted `I1`/`I2`/high-risk path (`assets/review-high-list.v1.json`) or another active worker's file.
- A contract or product requirement is genuinely ambiguous or contradicts the brief.

Do not stop for routine adjacent-file edits or ordinary refactors within the task goal.

## 5. Verify

Run targeted local verification (typecheck, build, and the acceptance or affected tests) in your own worktree once on the candidate head before push or handoff, including negative cases. Write one test for each Acceptance line, at the boundary that the issue names, and take the expected value from that line. Leave full suites and repository-declared host-sensitive hazards (such as daemons, real credential stores, or live adapters) to CI unless the project or task requires a local run. When an issue declares no command, use the repository's documented typecheck and affected tests for code; for prose only, check the changed documents. Keep all required checks.

Record the revision, environment, commands, and actual outcomes under `## Verification` (`templates.md`), and note any gaps. On `verification_missing`, update the PR body with valid evidence for that head and run only missing or stale checks; a body correction alone needs no new commit, push, or review round.

For a High-tier `I2` change, include a PR table for every path that the change can remove, restore, or overwrite (absent, edited, recreated with same bytes, restored from backup, replaced by a link), naming the test or refusal for each.

## 6. Open the PR (ready by default)

- **Title:** `<type>(<scope>): <outcome> (#<issue>)`.
- **Body:** use `templates.md` § PR body. Put one `Closes #<issue>` line for each finished issue (`Refs #<issue>` for partial PRs). Concise `Goal`, `Changes`, `Verification`, and `Risk` suffice; `## Acceptance check` is optional, and `Rollback:` defaults to `git revert --no-edit <squash-commit>`.
- **Open ready by default (`gh pr create`):** open PRs **ready** so `Required / CI` runs once without a draft-first double CI queue. Use `--draft` **only** for a stacked consumer PR waiting on an unmerged producer branch (`board.md`, Topology); mark it ready (`gh pr ready <pr>`) once the producer merges and the base is retargeted.
- **Push and post status:** commit, push, and open the PR as soon as §5 passes (`pi` `magpie/codex/*` workers push directly; the coordinator pushes for native `codex` sandbox workers). Post an unwrapped `issue claim status` (`Status: ready for review; claim remains active`, PR URL, head SHA, verification state).

Optional non-blocking sections (`templates.md`): `## Rule opportunity` and `## Harness friction`; omit when empty.

### 6.1 Architecture slice in the PR

When the branch changes the model or a capability entrypoint, run `rh arch projection slice --base <ref>` after committing the change and paste its Markdown into the PR body. The slice links to each capability document at its path and SHA at the PR base. It marks a capability document absent at base when no base document exists. If the command fails, report the error in the issue claim status.

## 7. CI and review loop

You are the head owner; only you push to this branch. Never rewrite pushed history (fix findings with new commits).

- **One push per round.** Collect all findings or CI failures of a round, fix, run targeted local checks (§5), and push once. Do not push while a merge-evidence CI run is in progress. For a stacked PR, retarget the base before pushing, never after.
- **CI red.** Read the failing log and fix the cause. Rerun a job once for a proven runner/infrastructure flake. After three failed fix rounds, post `Status: blocked` with evidence and stop.
- **Reviews (High/ADR/I1/I2/I3 only).** Ordinary Low PRs skip review seats and merge on green `Required / CI`. When a review runs, read acceptance records and review threads directly (`gh pr view <p> --comments`, `gh api`) and run fix rounds without waiting for coordinator relay (`acceptor.md` §2.2).
  - Fix each P0 and P1 in this branch and reply with the fix SHA; do not resolve another reviewer's thread. If a finding requires touching an unlisted `I1`/`I2`/high-risk path, ask the coordinator before expanding scope. P2/P3 findings do not block merge (coordinator resolves P2 with `noted`).
  - **Fix the class.** Remove the trigger of the finding and each listed sibling in one table-driven test. Do not add unrequested guards or fallbacks. After a second finding in one bug family, stop and ask the coordinator before pushing another instance fix.
- **Main moved.** Do not merge `main` for a stale base. On a conflict (or after `unblocked` when `git merge-tree --write-tree origin/main <head>` conflicts), merge `main` once (no force push), run affected checks, and post `integration status`. Clean `merge-tree` needs only `gh pr edit <n> --base main`.
- **Handoff.** If another agent must push, post `handoff` with the next head owner and exact head SHA, then stop pushing.
- **Report to the orchestrator** with `rh mail send --repository-id <repository_id> --role orchestrator --purpose report --body 'DONE <PR> <head>' --message-id <id>` (omit `--thread-id`; the orchestrator role has the single thread `orchestrator`). `<repository_id>` is the repository ID from your launch packet (`REPO_HARNESS_SEAT_REPOSITORY`). Choose `--message-id <id>` before the first send and keep it. Quote the body as one argument. A `mail_recipient_relaunching` refusal stores no content. Keep the error as evidence and retry only that proved non-admission with the same ID after the recipient registers. An unknown outcome such as `mailbox_client_timeout` or `mailbox_client_failed` can have stored the message: keep the explicit ID and error evidence, report the unknown outcome to the orchestrator for reconciliation, do not resend it, and do not replay an uncertain action. A sender cannot query a sent message with `rh mail read`, even with the ID, because read is recipient only. The bound recipient orchestrator can use `rh mail read <message-id>` to verify uncertain ACK or `processed` and must not repeat the underlying work. Your mailbox binding belongs to your launch assignment: after a redispatch the replaced assignment is revoked and its queued mail becomes `superseded`, so a send, read or acknowledge from the old generation returns `mail_caller_unbound`. Report only from the current assignment and do not retry the old report through a pane. Workers cannot mark messages `processed`. Only the current bound orchestrator does that after handling. A native `codex` worker writes one local result under `.repo-harness/` with the explicit files, check results and PR draft, reports only its relative path and SHA-256 digest, and retains the file until the orchestrator acknowledges receipt. Prefix pointer notices with `[rh-notice] <kind> #<issue>` (pointer URL for board comments; `<= 3` lines for simple reports). For a blocking question, run `rh ask "<question>" --boundary <ordinary|i1|i2|wider_scope|release|deployment> --issue <n>` and end the turn; it records the open question and mails the orchestrator. Only an `ordinary` boundary can take a card answer; owner-only boundaries keep the owner's explicit answer in the orchestrator pane. Address the orchestrator directly; do not relay through another seat or pane, and do not send a report body through `hc send`. `[rh-wake]` is the only seat wake fallback, and an unadorned `[rh-wake]` is a wake reminder, not an owner line. `hc read`, `hc get`, `hc wait` and `hc events` remain for Herdr pane checks and control. Stop any background servers or daemons you started before reporting `DONE`.

## 8. Finish

The coordinator merges unless your claim names you integrator. After merge:

1. Post `issue claim status` (`Status: done` or `released`, PR, merge SHA).
2. Remove your worktree: `git worktree remove /tmp/<repo>-wt-<issue>-<slug>` then `git worktree prune`.
3. If interrupted, post a status comment with branch, head SHA, done/left items, and next command.
