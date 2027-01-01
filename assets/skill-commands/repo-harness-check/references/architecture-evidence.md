# Architecture and refactor evidence

Bot reference. repo-harness supplies tools and evidence. The Bot decides what
to schedule. No hook schedules architecture or refactor work.

Read evidence in the target worktree for the subject revision. Read it again
after edits. `check` and `recommendations` write no repository files.
`apply` and `decide` write; run them only inside authorized scope.

## When to read

Read the cheap diff-scoped evidence when a worker reports `done` for a branch
that changed source, `.archcontext/model/` or `docs/architecture/` files. A
Herdr `done` push is one such report. Also read it before you request review of
such a branch, and when the user asks about architecture drift or ownership. A
`blocked` report or a branch without such changes needs no architecture
evidence.

At `done`, run only the cheap checks below: path ownership, and
`rh arch validate --json` when the canonical model changed. Do not run
`rh arch refactor recommendations --json` at `done` or on worker `Stop`
hooks. Run the repository-scoped scan once per merge on a fixed checkout and
branch (the `main` checkout after the merge), before a refactor is planned, or when
the user asks about refactors. A full-repo scan takes about 30 s and gives the
same output on every branch.

When a PR modifies `.archcontext/**`, `docs/architecture/**`, or carries
`tier:high` cross-module boundary changes, read
`rh arch verify --base <base-sha> --json` in the target worktree before
acceptance (never invoke `archctx` from `PATH`):

| Check status | Meaning | Review decision |
| --- | --- | --- |
| `pass` | Measured check passed with zero findings. | Clear on this check. |
| `findings` | Check counted active constraint or proof findings. | Grade findings in diff scope under P1/P2/P3; pre-existing `main` defects are non-blocking notes. |
| `unavailable` | Subject unmeasured (`AC_CODE_FACTS_UNAVAILABLE`, `AC_CODE_FACTS_NOT_READY`, or `AC_MODEL_ADOPTION_REQUIRED`). | Record an observation gap, never a clean pass. |
| `error` | Check or envelope failed (`RH_ARCH_VERIFY_*` or timeout). | Block acceptance until the check runs cleanly. |

Read the cheap signal first:

1. Ownership of new paths. Pipe the added, copied and renamed destinations,
   for example from
   `git diff --name-only --diff-filter=ACR <base>...HEAD -- . ':!.archcontext' ':!docs'`,
   to `rh arch resolve --paths-from - --json` (under `archcontext`) or
   `rh run capability-resolver match --repo <repo> --paths-from - --format json` (under `registry`).
   An entry with `"matched": false` has no capability owner. Act only on source
   or runtime config files. Plans, task files and CI files need no owner. Have a
   `repo-harness-architecture` worker claim an unowned source file in the same branch.
2. Model evidence. `rh arch module list --json` and
   `rh arch module review-prompt <id> --json` read the committed model, actual
   declared contract evidence, and linked ADRs. Their result is independent
   of generated Markdown. Do not infer model validity from a rendered page.
3. Model diff and validation. When the diff changes files under `.archcontext/model/`,
   inspect `git diff -- .archcontext/model/` and the inline `rh arch apply`
   output in the PR body. Confirm `rh arch validate --format json` and
   `rh arch flows check --json` pass at HEAD.

Canonical node prose has a citation signal. Run
`rh arch projection anchors --json`. The command is read-only
and writes no file. It lists cited paths that are missing, line numbers out of
range, symbols that are missing and lines that moved. The projection-specific command can also inspect human document text,
but the model review prompt keeps only findings originating in canonical node prose. A finding does not fail the command. The anchors report carries no
commit. Run the command at the same HEAD as the review, on a clean worktree.
Save the output to a file and give it to `rh arch module review-prompt <id> --anchors <file>`.
The prompt then has a STALE CITATIONS section.

## Static document retirement

Generated Markdown and HTML are not acceptance evidence. For an explicit
owner-approved retirement, review the official dry plan
`rh arch docs retire --json`, curate unique human facts and use the exact
approved `retirementDigest` (not the worktree digest alone). Retained graph facts and agent contract evidence
remain available through native reads.

## Refactor suggestions

Run `rh arch refactor recommendations --json` (repository-scoped so every
reported ID resolves in `decide` and `show`). Never
invoke `archctx` from `PATH`. The result `repo-harness.refactor-recommendations/v3`
carries `status`, `headSha`, `snapshotDigest`, `scope`, `coverage` (`imports`,
`gitHistory`, `reasonCodes`), `findings` and `suppressed`. Each finding lists
its `recommendationId`, `detector`, `severity`, `blocking`, `capabilityId`,
`affectedNodeIds`, `affectedPaths`, `killList`, `metrics` and bounded `evidence`
scalars. Inspect committed decisions with `rh arch refactor list --json` (whose
`openFindings` is best-effort; `recommendations` is the authoritative scan with
coverage) and `rh arch refactor show <id> --json`.

| Status | Bot decision |
| --- | --- |
| `recommended` | Show the findings and their evidence to the user, or schedule a bounded refactor task in the normal plan and pull request flow. |
| `no_action` | Schedule nothing. |
| `proof_required` | Read `coverage` and the message. Missing code facts: run `rh arch index seed --json`. `code-facts-import-limit`: run again with a larger `--import-node-limit <n>` and pass the same value to `decide`, `verify` and `resolve`. |
| `unavailable` | Read `code`, `action` and `message`. A missing model or provider means schedule nothing. A code with an `action` has a fix: do it first. |

Record only a decision that the user made:
`rh arch refactor decide <id> accept|defer|reject|acknowledge|waive --reason "<text>"`
(add optional `--kill-symbol <path#sym>`, `--kill-path <path>` or
`--kill-relation <id>` targets on `accept`, and pass `--import-node-limit <n>`
if the scan used one). `decide` writes `.archcontext/refactor-decisions/<id>.json` in Git in one step. Commit that
decision file with the work. After a code fix lands, verify it read-only with
`rh arch refactor verify <id> --json` (exit 0 only when `disposition === "resolved"`),
then close the decision with
`rh arch refactor resolve <id> --resolution-digest <resolutionDigest> --reason "<text>"`.
A finding is evidence. It does not authorize a refactor.
