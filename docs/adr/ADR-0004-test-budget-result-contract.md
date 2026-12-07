---
schemaVersion: archcontext.adr/v1
title: Test budget result contract
decidedAt: 2026-11-16
appliesTo:
  - capability.organization.publication
  - capability.runtime-harness.evidence-ledger
---

# ADR-0004: Test budget result contract

## Context

The `TestBudget` rule measures the test lines, product lines, and test files
that a pull request adds from the merge-base to head against the base commit's
`.ai/harness/policy.json`, and reports those numbers as non-blocking PR
telemetry ([#2816](https://github.com/aimpact-inc/repo-harness/issues/2816),
[#2817](https://github.com/aimpact-inc/repo-harness/issues/2817),
[#3181](https://github.com/aimpact-inc/repo-harness/issues/3181)).

Two repository constraints shape where the result lives:

- The evidence event log (`.ai/harness/evidence/events/log.jsonl`) is per
  worktree and gitignored, so a CI runner cannot write to a local seat's
  evidence ledger.
- `SubjectIdentity` in `src/core/evidence/types.ts` defines three kinds
  (`contract`, `review-admission`, `eval-catalog`), each requiring authority
  fields that a rule check does not own.

## Decision

### Producer

`.github/workflows/test-budget.yml` runs one job (`Test budget`) on non-draft
`pull_request` events (`opened`, `synchronize`, `ready_for_review`) under its
own concurrency group `test-budget-<pr>` (`cancel-in-progress: true`), keeping
it separate from `ci.yml`.

The job checks out full history (`fetch-depth: 0`) at the PR head and runs:

```sh
bun src/cli/index.ts rules check TestBudget \
  --base "$BASE_SHA" \
  --head "$HEAD_SHA" \
  --github-annotation \
  --github-summary "$GITHUB_STEP_SUMMARY"
```

The command prints the JSON result document to stdout, emits one GitHub Actions
`notice` annotation titled `repo-harness/test-budget-result/v1` with the JSON
document as its message (`githubNoticeCommand`), appends the Markdown summary
(`renderTestBudgetSummary`) to `$GITHUB_STEP_SUMMARY`, and writes human lines
(`describeTestBudget`) to stderr. A `TestBudget` result never fails the command
or workflow job: `pass`, `skipped`, and `error` all exit 0.

### Result schema `repo-harness/test-budget-result/v1`

Defined in `src/core/ci/test-budget.ts` (`TestBudgetResult`):

```json
{
  "schema": "repo-harness/test-budget-result/v1",
  "state": "pass | skipped | error",
  "bound": {
    "head_sha": "<40 hex, or null on error>",
    "diff_start": "<40 hex merge-base, or null on error>",
    "policy_digest": "<sha256 of canonical effective config, or null on error>",
    "implementation_version": 1,
    "exception_digest": null
  },
  "measured": {
    "added_test_lines": 0,
    "added_product_lines": 0,
    "added_test_files": 0,
    "ratio": 0,
    "ratio_cap": 2,
    "file_cap": 1
  },
  "over_budget": false,
  "error": null
}
```

- `state` is `"pass"` when the rule is enabled and measurement completes,
  including when the PR is over budget (`state: "pass"` with
  `over_budget: true`).
- `state` is `"skipped"` when the base policy has no `rules.TestBudget` entry
  or sets `rules.TestBudget.enabled` to `false`.
- `state` is `"error"` when the rule cannot read a valid policy or compute the
  diff.
- `measured` and `over_budget` are populated only for `state: "pass"`, and are
  `null` for both `"skipped"` and `"error"`.
- `measured.ratio` is `number | null`: test lines per product line rounded to
  two decimals, or `null` when `added_product_lines` is `0`. `measured.ratio_cap`
  and `measured.file_cap` come from the base commit's effective policy.
- `over_budget` is `true` when `added_test_files > file_cap`, when
  `added_product_lines === 0` and `added_test_lines > 0`, or when
  `added_test_lines > ratio_cap * added_product_lines`.
- `error` is `null` for `"pass"` and `"skipped"`, or `{ "code": string,
  "message": string }` for `"error"`.
- `bound` retains `{ head_sha, diff_start, policy_digest,
  implementation_version: 1, exception_digest: null }` for `0.34.0` readiness
  wire compatibility. On `"error"`, any bound input not yet computed is `null`.

### Policy read and error semantics

Implemented by `readTestBudgetConfig` (`src/core/ci/test-budget.ts`) and
`runTestBudgetCheck` (`src/cli/commands/rules.ts`):

- The configuration is read from `.ai/harness/policy.json` at the base commit
  (`git ls-tree` / `git cat-file`), so a PR cannot alter the parameters that
  measure it.
- A missing policy file or an absent `rules.TestBudget` key returns
  `status: "absent"`, yielding `state: "skipped"` with `policy_digest` equal to
  `sha256` of canonical `null`.
- A present `rules.TestBudget` object with `enabled: false` (and valid optional
  parameters) yields `state: "skipped"` with `policy_digest` equal to `sha256`
  of the canonical config object.
- An unreadable policy, invalid JSON, non-object `rules.TestBudget`, unknown
  fields under `rules.TestBudget`, non-boolean `enabled`, invalid parameter
  values (`ratio_cap`, `file_cap`, `test_paths`, `product_paths`), or
  `enabled: true` missing any required parameter yields `state: "error"`
  (`policy_unreadable` or `policy_invalid`). Invalid policy never downgrades to
  `"skipped"`.
- A shallow clone, missing merge-base, or unreadable diff yields
  `state: "error"` (`diff_unavailable` or `merge_base_unavailable`).
- `policy_digest` hashes the canonical effective `rules.TestBudget` config (or
  `null`), not the file blob SHA, so edits to unrelated policy keys do not
  change it.

### Storage and `SubjectIdentity`

The GitHub Actions check run (`notice` annotation and job summary) is the sole
output store. No file, artifact, or evidence-ledger event duplicates it. The
result document keeps its own schema and `bound` object without reusing or
extending `SubjectIdentity`.

## Consequences

- `TestBudget` runs as non-blocking PR telemetry; merge readiness and the merge
  executor do not read or gate on it (#3181).
- The evidence ledger gains no event type and `SubjectIdentity` stays unchanged.
- `bound.exception_digest: null` and `implementation_version: 1` remain frozen
  for `0.34.0` readiness wire compatibility until no released readiness client
  compares them.

## Retired Options

- **Blocking `violation` state and PR-body exceptions (`#2816`, retired in
  `#3181`)**: the `violation` result state, `exception` payload field,
  `Test budget exception` PR-body parser, and `edited` PR workflow trigger were
  retired when `TestBudget` became non-blocking telemetry.
- **Merge-readiness and merge-executor consumer gating (`#2816` / `#2818`,
  retired in `#3181`)**: `collectPullRequestMergeReadiness`
  (`src/effects/publication/merge-readiness.ts`), `prepareMerge`
  (`src/effects/publication/merge-executor.ts`), and required branch-protection
  gating on `Test budget` were removed.
