# Lean Agentic Development PRD

2026-12-30 · @Ancienttwo

## Conclusion

Daily software engineering separates from unattended batch governance. Code facts in this PRD are checked against `main` `3533057a6`.

- **No forced escalation.** Task complexity does not escalate a session into Issue-PR Driven Development (`repo-harness-issue-flow`).
- **Three behavioral modes, zero new state.** Mode selection uses no new config file, no new profile enum, and no new state machine.
  - **Direct Development** (default): the current session acts as Lead Engineer. It edits code directly, delegates read-only research or diff review, and delays PR splitting until contracts stabilize.
  - **Collaborative Development**: the Lead Engineer adds file-disjoint concurrent writers only after interfaces stabilize.
  - **Batch Development**: a dedicated `orchestrator` seat (`REPO_HARNESS_SEAT_EDIT_SCOPE=none`) runs persistent queues and unattended work through the GitHub Board SSOT, Mailbox, Supervisor, and Autopilot.
- **Three orthogonal axes.** Multi-agent usage (read-only research or review) is separate from concurrent writers, and concurrent writers are separate from persistent IPDD.
- **Lightweight delivery.** Direct and Collaborative modes share pure diff-risk classification (`low | medium | dual`). They do not pull the Board's GitHub `Acceptance Claim / Record` or issue-claim `writerAttribution` into issue-free development.
- **Safety invariants stay intact.** Invariant `I1` (credentials), invariant `I2` (unauthorized deletion), `publication.acceptance_merge`, exact-head merge verification, and explicit owner authorization for npm releases and production deployments do not relax.
- **Rollout splits into two batches.** Batch 1 ships four file-disjoint slices in parallel. Batch 2 defers deeper batch-executor slimming until Batch 1 lands and benchmark evidence runs.

## Decision record

| Date | Decision | Source |
|---|---|---|
| 2026-12-30 | Separate daily engineering from unattended batch governance with three behavioral modes and no new config file or state machine. | Owner, Gemini Carbon, GPT synthesis |
| 2026-12-30 | Split multi-agent read-only assistance, concurrent writers, and persistent IPDD into three independent axes. | Owner, Gemini Carbon, GPT synthesis |
| 2026-12-30 | Keep Board `Acceptance Claim / Record` and `writerAttribution` inside Batch Development. Do not build a local writer-identity attestation store for Direct Development. | Owner, Gemini Carbon, GPT synthesis |
| 2026-12-30 | Fix `--harness lean` inversion, split `'evidence_unavailable'` from `'scope_growth'`, remove dead `review.scope_line_limit`, and add `rh rules status --active` plus `rh rules risk` in Batch 1. | Owner, Gemini Carbon, GPT synthesis |
| 2026-12-30 | Defer lazy Supervisor `input-checked` inspection and `Acceptance Claim + Record` consolidation to Batch 2. | Owner, Gemini Carbon, GPT synthesis |

### Empirical evidence from `boki` Code Mode (`#75`–`#88`)

| Observation | Evidence | Implication |
|---|---|---|
| Direct vertical PRs land fast | `#75`–`#79` landed in 3–9 minutes each as direct vertical slices. | One Lead Engineer with direct edits keeps churn low before contracts freeze. |
| Premature splitting causes overlap | `#80` and `#81` shared 13 files and spent 8+ hours in draft/re-scope cycles with two `Joint decision` rounds. | PR splitting before interface freeze turns implementation into coordination work. |
| Multi-PR batches drift across files | M4 (`#84`–`#86`) overlapped on 32 of 57 changed files (`56%`). | Concurrent writers need stable interfaces and disjoint file ownership. |
| Unscoped personal delegation leaks | Personal `## Delegation` rules bled IPDD constraints into repositories that did not opt into batch orchestration. | Opt-in delegation guidance must name repository and orchestrator scope explicitly. |

### Empirical evidence on `repo-harness@3533057a6`

| Surface | Measured state | Source |
|---|---|---|
| Codebase weight | `src/` contains 785 TypeScript files (`183,934` LOC). The board paths (`src/core/board`, `src/effects/board`, `src/cli/commands/board`) account for `48,633` LOC (`26.4%`). | Checkout count at `3533057a6` |
| GitHub protocol noise | 105 of 183 recent GitHub comments (`57.4%`) are protocol records. | 2026-12-30 comment audit |
| `--harness lean` inversion | `GUIDED_STEPS` in `src/core/board/seats-dispatch/seat-launch-brief.ts:129` (`412` bytes) drops engineering due diligence in `lean` while worker coordination boilerplate stays in both modes. | Source read at `3533057a6` |
| Conflated skip reason | `checkScopeGrowth` in `src/core/board/acceptance-gate/review-gate.ts:38` returns `reason: 'scope_growth'` for four unobserved-evidence branches (`pr.files === null`, `pr.rename_sources === null`, `board.review_i3_paths === null`, and linked `bodyState?.status !== 'observed'`). | Source read at `3533057a6` |
| Wasted cosign probes | `runReviewLocked` in `src/effects/board/acceptance-gate/review.ts:977` calls `input.readScopeCosign(...)` whenever `checkScopeGrowth(board, pr) !== null`, even when evidence is missing. | Source read at `3533057a6` |
| Redundant session-start reads | `tasks/lessons.md` holds `826` lines (`61,962` bytes) and `81` entries (`43` structural, `13` promoted, `25` unpromoted). `rh rules status --json` reduces these to `76` themes (`42` `structural`, `12` `judgment_promoted`, `22` `judgment_unpromoted`). A compact `key: prevention_rule` projection of the `22` unpromoted themes is `4,148` bytes (`93.3%` smaller). | Checkout read and `rh rules status --json` at `3533057a6` |
| Dead policy knob | `review.scope_line_limit` remains in `10` files after `#4298` (`2c623e2bd`) with zero live decision consumer. | `git grep scope_line_limit` at `3533057a6` |

## Scope and non-goals

This PRD covers behavioral workflow defaults, the Board review-gate skip taxonomy, dead policy cleanup, worker launch briefs, and two read-only `rh rules` projections. It also records the deferred Batch 2 plan and benchmark target.

This PRD does **not**:

- Add a new configuration file, workflow-mode enum, or state machine.
- Relax `I1`, `I2`, `publication.acceptance_merge`, exact-head merge verification, or owner-only authorization for npm releases and production deployments.
- Create a local writer-identity attestation store to force issue-free Direct Development through `planReview()`. Direct Development runs stateless diff-risk checks and ad-hoc cross-family diff review when risk is `medium` or `dual`. `Board` keeps `Acceptance Claim / Record` and `writerAttribution` for unattended batch merges.
- Replace GitHub issues and PRs as the Board source of truth in Batch Development.
- Move or delete `tasks/lessons.md`. The ledger stays the single source of truth; sessions read a filtered projection instead of the full file.
- Include Batch 2 executor changes inside Batch 1 PRs.

## Four core layers

Each layer owns one responsibility. Upper layers consume lower layers without duplicating rules.

| Layer | Responsibility | Applies to | Authority |
|---|---|---|---|
| **Safety** | Enforce `I1` credentials, `I2` unauthorized deletion, `publication.acceptance_merge`, exact-head merge verification, and owner-only release/deployment approval. | All modes | Hooks, branch protection, GitHub Environment rules, policy |
| **Engineering** | Map affected code, trace one real input to output, make the smallest change at the rule owner, stop after three failed fixes, and run affected checks once. | All modes | Lead Engineer or worker brief, `tasks/lessons.md` active rules |
| **Delivery** | Classify diff risk (`low | medium | dual`), run required local checks, route cross-family review when risk requires it, and state verification and rollback in the PR body. | All modes | `rh rules risk`, `hazards.ts`, `documentation-path.ts` |
| **Batch Orchestration** | Manage persistent queues, seat leases, Mailbox delivery, Supervisor restarts, `Acceptance Claim / Record`, `writerAttribution`, and unattended Autopilot merges. | Batch only | GitHub Board SSOT, Mailbox, Supervisor, `repo-harness-issue-flow` |

### Three orthogonal axes

| Axis | Low end | High end | Escalation rule |
|---|---|---|---|
| **Multi-agent assistance** | Single session reads and edits | Parallel read-only research or diff review sub-agents | Available in every mode. Read-only helpers never force PR splitting or IPDD. |
| **Concurrent writers** | One writer (Lead Engineer) | Multiple file-disjoint writers | Enable only after shared contracts and interfaces stabilize. |
| **Persistent IPDD** | Issue-free PR with stateless diff risk | GitHub parent issue, Board SSOT, Mailbox, Supervisor, Autopilot | Enable only when work requires a persistent queue or unattended multi-PR execution. |

### Mode selection

| Mode | When to use | Lead role | Review and merge path |
|---|---|---|---|
| **Direct Development** (default) | Single-PR features, bug fixes, refactors, docs, and exploratory slices before interfaces stabilize. | Current session edits directly and may invoke read-only research or review agents. | Run `rh rules risk`. Request ad-hoc cross-family review for `medium` or `dual` diffs. No Board claims or protocol comments. |
| **Collaborative Development** | Independent slices with frozen interfaces and disjoint file sets. | Lead Engineer coordinates file-disjoint workers and integrates results. | Same stateless Delivery checks per PR. Delay splitting until contracts stop moving. |
| **Batch Development** | Persistent backlogs, multi-wave execution, or unattended Autopilot runs. | Dedicated `orchestrator` seat (`REPO_HARNESS_SEAT_EDIT_SCOPE=none`). | Board SSOT, `planReview()`, `Acceptance Claim / Record`, `writerAttribution`, Mailbox, and Supervisor. |

## Batch 1: parallel implementation slices

Batch 1 splits into four file-disjoint slices. One worker owns each slice. Workers do not cross slice file boundaries.

### Slice 1 (`workflow-rules`): mode defaults and scoped delegation

**Owned files** (canonical source under `assets/`; regenerate projections with `bun scripts/sync-reference-configs.ts --write`):

- `assets/reference-configs/global-working-rules.md` (projected to `docs/reference-configs/global-working-rules.md`)
- `assets/reference-configs/harness-workflow.md` (projected to `docs/reference-configs/harness-workflow.md`)
- `assets/reference-configs/agentic-development-flow.md` (projected to `docs/reference-configs/agentic-development-flow.md`)
- `assets/skills/repo-harness-issue-flow/SKILL.md`

**Required changes:**

- Set Direct Development as the default engineering flow: the current session acts as Lead Engineer, edits directly, uses read-only sub-agents freely, and delays PR splitting until contracts stabilize.
- Document the three orthogonal axes and the three modes without introducing a new config file or state machine.
- Scope the opt-in `## Delegation` section in `global-working-rules.md` explicitly to repositories with `.ai/harness/policy.json` and dedicated `orchestrator` seats so IPDD rules do not leak into non-adopted repositories.
- Replace instructions to read the full `tasks/lessons.md` file at session start with `rh rules status --active` (falling back to checking whether `tasks/lessons.md` exists only when `rh` is absent in a non-adopted repository). Keep `tasks/lessons.md` as the ledger path for retros and updates.
- Keep `repo-harness-issue-flow/SKILL.md` scoped to Batch Development and persistent queues.

**Verification:** `bun scripts/sync-reference-configs.ts --check`, `bun scripts/check-protected-paths.ts --tracked`, and `bun run test:files tests/reference-configs.test.ts --timeout 60000 --max-concurrency 1` (or the affected reference-config test suite).

### Slice 2 (`board-gate`): split `'evidence_unavailable'` and delete dead `review.scope_line_limit`

**Owned files:**

- `src/core/board/acceptance-gate/review-gate.ts`
- `src/effects/board/acceptance-gate/review.ts`
- `src/cli/commands/board/acceptance-gate.ts`
- `src/core/workflow/policy-schema.ts`
- `assets/templates/helpers/capability-resolver.ts`
- `src/core/board/acceptance-gate/hazards.ts`
- `src/core/board/board-contract.ts`
- `src/core/board/board-snapshot/board.ts`
- `src/core/board/board-snapshot/board-validation.ts`
- `src/effects/board/acceptance-gate/collect-review-evidence.ts`
- `src/effects/board/collect.ts`
- `tests/board-review.test.ts`
- `tests/test-budget-rule.test.ts`

**Required changes:**

- Add `'evidence_unavailable'` to `ReviewSkipReason` in `src/core/board/acceptance-gate/review-gate.ts:10`.
- In `checkScopeGrowth` (`src/core/board/acceptance-gate/review-gate.ts:38`), return `reason: 'evidence_unavailable'` when `pr.files === null`, `pr.rename_sources === null`, `board.review_i3_paths === null`, or a linked issue body has `bodyState?.status !== 'observed'`. Keep `reason: 'scope_growth'` only when observed evidence shows unlisted high-risk paths without a verified scope cosign.
- In `runReviewLocked` (`src/effects/board/acceptance-gate/review.ts:977`), invoke `input.readScopeCosign(...)` only when `checkScopeGrowth(board, pr)?.reason === 'scope_growth'`. Do not probe cosign comments on `'evidence_unavailable'`.
- Add `'evidence_unavailable'` to `REVIEW_FRICTION` in `src/cli/commands/board/acceptance-gate.ts:64` so telemetry records missing evidence separately from scope growth.
- Delete `review.scope_line_limit` and its dead plumbing (`DEFAULT_REVIEW_SCOPE_LINE_LIMIT`, `readReviewScopeLineLimit`, `reviewScopeLineLimit`, `review_scope_line_limit`, `scopeLineLimit`) across all 10 files listed above. Project profile is `users: "seed"` (confirmed `2026-12-26`), so perform a direct cutover with no compatibility alias.

**Verification:** `bun run check:type`, `bun run check:state-boundaries`, `bun run check:cli-manifest`, and `bun run test:files tests/board-review.test.ts tests/test-budget-rule.test.ts --timeout 60000 --max-concurrency 1`.

### Slice 3 (`seat-brief`): fix `--harness lean` inversion

**Owned files:**

- `src/core/board/seats-dispatch/seat-launch-brief.ts`
- Existing seat-launch brief test file under `tests/`

**Required changes:**

- Emit concise engineering and verification steps (`GUIDED_STEPS`, currently gated on `workerHarness(config) === 'guided'`) in both `lean` and `guided` worker briefs.
- Keep worker coordination boilerplate concise in `lean` mode while keeping every hard safety boundary, mailbox report command, and no-git Codex worker boundary intact.
- Preserve existing `orchestrator`, `council`, and `review` seat brief contracts.

**Verification:** `bun run check:type`, `bun run check:state-boundaries`, and `bun run test:files <seat-launch-brief test> --timeout 60000 --max-concurrency 1`.

### Slice 4 (`rules-cli`): add `rh rules status --active` and `rh rules risk`

**Owned files:**

- `src/core/ci/rule-candidates.ts`
- `src/cli/commands/rules.ts`
- Existing `rules` CLI / `rule-candidates` test file under `tests/`

**Dependency note:** Slice 4 imports path classifiers from `src/core/board/acceptance-gate/hazards.ts` and `src/core/ci/documentation-path.ts` read-only. It does not edit either file, so it remains file-disjoint from Slice 2. Verify no intra-layer import cycle with `CodeBoundaries`.

**Required changes:**

- Add `--active` to `rh rules status` (`src/cli/commands/rules.ts:601`). Project only `judgment_unpromoted` themes through the existing `rule-candidates.ts` authority (`describeRuleStatus` or compact sibling formatter, no second ledger parser). In text mode, emit one compact line per unpromoted theme (`<key>: <prevention_rule>`), cutting the default read from `61,962` bytes to about `4,148` bytes (`93.3%` reduction at `3533057a6`). In `--json` mode, preserve schema identity and filter `themes` to `governance === 'judgment_unpromoted'`.
- Add `rh rules risk [--base <rev>] [--head <rev>] [--repo <path>] [--json]` in `src/cli/commands/rules.ts`. Reuse pure path helpers from `src/core/board/acceptance-gate/hazards.ts` (`pathHighHits`, `pathHighTierHits`, `pathHazardHits`) and `src/core/ci/documentation-path.ts` (`documentationOnly`, `isArchitectureDecisionPath`) to output stateless diff risk classification:
  - `low`: documentation-only diff (excluding `docs/spec.md` and `docs/adr/`), or paths with zero hazard/high/invariant hits (subject to review policy).
  - `medium`: product/config/decision-doc (`docs/spec.md`, `docs/adr/`) diff with non-invariant path hazards or general code changes requiring one independent review.
  - `dual`: diff hitting `I1`/`I2` invariant signals (`secrets`, `deletion`) or repository `review.i3_paths`.
- Fail closed (exit non-zero, no synthesized `low`) when `--base`, `--head`, git diff, or policy `review.i3_paths` cannot be read.
- Do not write GitHub comments, local state, or writer-identity attestations.

**Verification:** `bun run check:type`, `bun run check:state-boundaries`, `bun run check:cli-manifest`, and `bun run test:files <rules tests> --timeout 60000 --max-concurrency 1`.

## Batch 2: deferred batch-executor slimming

Batch 2 is out of scope for Batch 1 PRs. Start Batch 2 after Batch 1 merges and baseline metrics are captured.

1. **Lazy `input-checked` inspection.** Move `rh seats input-checked <sequence>` out of per-turn LLM execution into a lazy Supervisor pre-restart `hc` pane check. Remove the per-turn tool-call tax while keeping the restart safety check observable.
2. **Consolidate Reviewer `Acceptance Claim + Record`.** Merge the separate Reviewer `Acceptance Claim` and `Acceptance Record` GitHub comments into one idempotent record keyed by PR number, head SHA, and review seat receipt digest. Preserve exact-head merge verification and replay protection.
3. **Harness profile benchmark.** Measure the updated default path against `evals/harness/reports/profile-comparison.md` (previous baseline: `no-harness` `535,060` tokens / `0` task artifacts; `adaptive-lite` `1,775,916` tokens / `6` task artifacts; `strict-harness` `2,502,266` tokens / `12` task artifacts). Target metrics:
   - `>= 70%` reduction in default session process context bytes compared to full rule and ledger startup reads.
   - `0` mandatory GitHub coordination comments in Direct Development.
   - No regression in `I1`/`I2`/`I3` review-tier classification or exact-head merge safety.

## Verification and rollout

- Each Batch 1 slice opens as an independent Ready PR against `main`, touches only its owned files, and passes `Required / CI`.
- Run `bun run check:type`, `bun run check:state-boundaries`, `bun run check:cli-manifest`, and affected `bun run test:files` per code slice. Run `bun scripts/sync-reference-configs.ts --check` for Slice 1.
- Every slice is reversible with `git revert --no-edit <squash-commit>`.
- Residual risks:
  - Deleting `review.scope_line_limit` rejects any downstream `.ai/harness/policy.json` that still declares that key; acceptable under `users: "seed"`, and PR notes will name the removed key explicitly.
  - `rh rules risk` classifies path-visible signals only; non-path hazards still require human or reviewer judgment, which the command output must state plainly.
  - Splitting `'evidence_unavailable'` from `'scope_growth'` changes the skip reason string for unobserved-evidence skips; telemetry dashboards matching `'scope_growth'` must include `'evidence_unavailable'` after Slice 2 lands.
