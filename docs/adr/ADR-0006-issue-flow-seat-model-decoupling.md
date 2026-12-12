---
schemaVersion: archcontext.adr/v1
title: Decouple issue-flow seat roles, Magpie-vs-native model catalog, sub-agent topology, and pre-dispatch bundling
decidedAt: 2026-11-20
appliesTo:
  - capability.organization.board
  - capability.verification.acceptance-review
  - capability.workflow-engine.contract-assets
  - capability.runtime-harness.operator
  - capability.runtime-harness.hook-adapters
---

# ADR-0006: Decouple issue-flow seat roles, Magpie-vs-native model catalog, sub-agent topology, and pre-dispatch bundling

## Context

Owner decisions on 2026-11-20 ([#3343](https://github.com/aimpact-inc/repo-harness/issues/3343)) decouple `repo-harness-issue-flow` seat responsibilities from concrete vendor CLIs and host transport layers across multi-provider account pools (`Claude Max`, `Google Ultra`, `ChatGPT`, and Flash APIs).

At `main@8d7017ea6682ca840a84163f1d96c75675c80b54`, model metadata, transport flags, and seat policy were coupled across five modules:

1. **Scattered model metadata.** Vendor families, quota accounts, recommended seat models, and sub-agent targets were duplicated across `model-family.ts`, `recommended-models.ts`, `seats-settings.ts`, `seat-routing.ts`, and `task-role-profiles.ts`, causing silent drift and unintended premium-model spend on sub-agents.
2. **Transport coupling across `pi`, `codex`, `claude`, and `agy`.** No single catalog separated a logical model line from its execution transport (`native` CLI vs. `pi` provider extensions), or enforced that a saved `{ runtime, model }` pair launches without silent runtime substitution.
3. **Conflated worker routing tiers and single-vendor frontend lock.** UI/UX routing rejected non-Claude seats even when Claude entered quota saving, and open-ended `*_deep` meta-planning shared fallback paths with bounded fast-execution workers.
4. **Overloaded singleton `planner` seat.** `planner` collided with workflow planning commands and could not fan out `1..3` competing read-only architecture proposals in parallel.
5. **Review seat attribution coupled to local config.** `BoardV1` inferred review seats from the local machine's `seats.reviewer.model` family instead of explicit protocol metadata, and routed all non-Anthropic Medium reviews to `reviewer` (`Opus`).
6. **Over-privileged worker sub-agents.** Granting `deep-reasoner` to worker seats encouraged local design invention instead of escalating cross-module ambiguity via `boundary question`.
7. **Post-hoc bundling.** Issue clustering sliced buckets by issue number instead of target-file overlap and hid loose repository issues during parent reads.

## Decision

### 1. Single logical model catalog decoupled from host transport

`SEAT_RUNTIMES = ['claude', 'codex', 'pi', 'agy']` is backed by one code authority: `src/core/board/model-catalog.ts` (`MODEL_CATALOG`), paired with `src/core/board/seats-settings.ts` and `src/core/board/recommended-models.ts`.

- **Single source for concrete model IDs and presets:** `MODEL_CATALOG` owns the live logical model lines, vendor families (`anthropic`, `google`, `openai`, `zhipu`, `deepseek`), quota accounts, permitted planes, and per-host transport routes (`native`, `google-ai-ultra`, `magpie`). Concrete model versions and default seat presets evolve in `model-catalog.ts` and `seats-settings.ts` without duplicating mutable lookup tables in ADR prose.
- **Stored launch authority:** Once written to `~/.repo-harness/config.json#seats`, the stored `{ runtime, model }` is the sole launch authority (no silent cross-runtime fallback). Credential-touching work (`touches:credentials`) excludes `pi` proxy transports where host policy requires native CLI isolation.
- **Quota isolation:** Native `agy` accounts report `unknown` (`source: 'unavailable'`) without third-party usage scraping; dispatch selects an unknown-quota seat only after eligible seats with observed remaining quota or zero-account cost are evaluated.

### 2. Thirteen-seat role topology and tier-isolated routing chains

`SEAT_IDS` (`src/core/board/seats-settings.ts`) defines 13 built-in seat roles across four planes (plus optional `worker-<slug>` custom worker seats):

- **Control plane (`orchestrator`, `advisor`):** `orchestrator` owns L1 plans, dispatch, integration, and merges; `advisor` (`remote_only` / read-only repo, `/tmp` scratch only) owns pre-dispatch triage/bundling, L2 skeletons, L3 `council` synthesis, scheduled board audits, and batch retros.
- **Council plane (`council`):** Read-only L3 competing proposals (`N ∈ {0, 1, 2, 3}` across distinct model families) written to `/tmp/rh-council/<repo>/issue-<n>-<member>.md`. Workers never read `/tmp/rh-council/`.
- **Execution plane (`worker-opus`, `worker-neon`, `worker-neon-deep`, `worker-deep`, `worker`, `worker-light`):**
  - `ROUTING_CLASSES = ['important_deep', 'important_fast', 'simple_deep', 'simple_fast', 'frontend']` evaluate configured candidate seats strictly left-to-right after filtering disabled, reserved, or quota-exhausted seats.
  - `FRONTEND_SEAT_IDS = ['worker-opus', 'worker-neon']` keeps UI/UX routing resilient across two vendor families.
  - Tier-S `*_deep` routes admit only seats verified for self-directed meta-planning (`worker-opus`, `worker-neon-deep`, or an explicit owner-opted-in `worker-deep`) and fail closed with `no_route` rather than silently downgrading to a fast-execution seat.
  - Fast execution separates Fast Tier A (`important_fast`, excluding `worker-light`) from Fast Tier B (`simple_fast`, bounded `<=10`-file non-credential tasks).
- **Acceptance plane (`gatekeeper`, `gatekeeper-fallback`, `gatekeeper-light`, `reviewer`):** `gatekeeper-fallback` and `gatekeeper-light` launch under the effective `gatekeeper` acceptance row; `reviewer` provides the complementary cross-family acceptor and the second parallel row for Dual High (`I1/I2/I3`) PRs.

### 3. Bounded sub-agent (`fleet`) grants

Per-runtime sub-agent profiles (`explorer`, `deep-reasoner`, `harness-evaluator`) are owned by `src/effects/terminal/task-role-profiles.ts` and `model-catalog.ts`. Seat grants enforce decision escalation boundaries:

- **`advisor` (`['explorer', 'deep-reasoner']`):** Parallel `explorer` discovery plus read-only `deep-reasoner` boundary verification before escalating to `council`.
- **`orchestrator`, `council`, and Tier-S / Tier-A workers (`['explorer']`):** Offload codebase search to lightweight `explorer` models while keeping design authority in the primary seat; revoking `deep-reasoner` from workers forces cross-module ambiguity back to `orchestrator` via `boundary question`.
- **`worker-light` and all review seats (`[]`):** Bounded `<=10`-file tasks and diff-scoped acceptance reviews run without sub-agent fan-out.

### 4. Seat-decoupled cross-family acceptance projection

- `rh review collect` records `Seat: <gatekeeper | reviewer>` from the terminal's `repo-harness.seat` label directly in `acceptance claim` and `acceptance record`.
- `BoardV1` attributes acceptance rows by explicit `Seat:` metadata rather than local `config.json` reviewer model inference, while `acceptance` independently enforces `Model relation: different-family` via `modelFamily`.
- `planReview` selects `gatekeeper` for Medium PRs whenever `gatekeeperFamily !== writer_family`, selects `reviewer` when the writer shares `gatekeeper`'s family, and dispatches both in parallel for Dual High PRs.

### 5. `advisor`-led pre-dispatch triage and file-overlap bundling

- `rh board cluster --include-loose` combines loose open issues with unclaimed parent sub-issues, grouping compatible standard-tier work by target-file overlap and `pattern:<theme>` labels while isolating `tier:high` (`<=2` same-file issues), isolating `route:frontend`, and guaranteeing disjoint target files across parallel units.
- `advisor` validates `/tmp/rh-triage/<repo>-<parent>.json` offline with `rh board triage-check`; `orchestrator` audits red lines and commits one-way to GitHub via `rh board triage-apply`.

## Consequences

- Concrete model upgrades, provider additions, or transport retirements touch `src/core/board/model-catalog.ts`, `seats-settings.ts`, and one-shot `seats-settings-migration.ts` rules without creating dual-source drift against ADR tables.
- Claude Max quota is preserved for `orchestrator`, `worker-opus`, `reviewer`, and `council`; non-Anthropic Medium reviews default to `gatekeeper`.
- Tier-S `*_deep` work fails closed (`no_route`) when no Tier-S seat is available instead of silently degrading onto bounded fast models.
- Legacy `~/.repo-harness/config.json#seats` schemas fail closed with `SeatsConfigMigrationRequiredError` until migrated via one-shot `rh update`.

## Retired Options

- **2026-12-09 (`#4181`) — Defaulting `worker-deep` / `*_deep` routes to `gpt-6.2-sol` and including `worker-light` in `important_fast`:** Retired because `gpt-6.2-sol` excelled on boundary-locked `important_fast` tasks but underperformed on open-ended Tier-S meta-planning, and `worker-light` belongs strictly to bounded Fast Tier B (`simple_fast`).
- **2026-12-10 (`#4198`) — Allowing implicit Tier-S `*_deep` fallback onto non-Tier-S seats:** Retired in favor of explicit Tier-S seat eligibility and `no_route` fail-closed dispatch.
- **2026-12-11 (`#4265`) — `pi-antigravity-acp-provider` (`antigravity-acp/*` transport and `antigravity_acp` quota pool):** Retired and migrated via `seats-settings-migration.ts` to native `agy` and `pi` `google-ai-ultra/*` routes (`src/core/board/google-ai-ultra-models.ts`).
- **2026-12-12 (`#4307`) — Duplicating concrete per-seat model tables (`gpt-6.2-sol` on `worker`/`gatekeeper`) in ADR prose:** Retired when `worker` and `gatekeeper` moved to `gpt-6.3-astra`; `src/core/board/model-catalog.ts` and `seats-settings.ts` are now the sole authority for live model bindings.
