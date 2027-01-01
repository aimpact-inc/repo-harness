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

The 2026-11-20 decision below records its original model routing. The later owner decision in §6 supersedes the per-PR model-family requirements in §2, §4 and Consequences; the review risk and seat contracts remain in force.

### 1. Single logical model catalog decoupled from host transport

`src/core/board/model-catalog.ts` defines logical models and their transport routes. `seats-settings.ts` owns the stored configuration contract and the default candidates of the role seats. `recommended-models.ts` defines the recommendations for each role seat. For worker seats the code keeps facts only: model id, paths, quota account and efforts. Which model does which work is the owner's choice, stored in `seats.routing`.

- **Stored launch authority:** Once written to `~/.repo-harness/config.json#seats`, the stored `{ runtime, model }` is the sole launch authority (no silent cross-runtime fallback). Credential-touching work (`touches:credentials`) excludes `pi` proxy transports where host policy requires native CLI isolation.
- **Quota use:** The owner wants the weekly quota used before its reset. Each account has a share for the present day: the weekly quota left at the start of the day divided by the days left. Dispatch first selects among the seats whose account has share left today. An account without a weekly reading has no share, so its seats go by priority. Readings come from the provider CLIs; Magpie supplies the ChatGPT reading when the native read fails.

### 2. Six role seats, and worker seats named by their model

`ROLE_SEAT_IDS` (`src/core/board/seats-settings.ts`) defines the role seats. `seats.workers` holds the worker seats:

- **Control plane (`orchestrator`):** Owns L1 plans, pre-dispatch triage and bundling, L2 skeletons, L3 `council` synthesis, dispatch, integration, and merges.
- **Council plane (`council`):** Read-only L3 competing proposals (`N ∈ {0, 1, 2, 3}` across distinct model families) written to `/tmp/rh-council/<repo>/issue-<n>-<member>.md`. Workers never read `/tmp/rh-council/`.
- **Execution plane (`seats.workers`):**
  - The id of a worker seat is `worker-<model>-<effort>`, derived from its route (`workerSeatId`). The reader refuses an id that does not agree, so a name always states the model that does the work.
  - `ROUTING_CLASSES = ['deep', 'normal', 'fast', 'frontend']`: three difficulty tiers and one list for UI work. The orchestrator picks the list when it labels the issue. A bundle takes the hardest tier of its members, and `frontend` does not mix with other lists.
  - Each entry has a priority. The gates drop disabled, reserved, unavailable and quota-exhausted seats. Then the seats with share left today go first, and the priority decides.
  - A blocked seat is replaced by the next entry of its list, never by a model that the list does not name. Dispatch refuses when the list is empty or no entry passes the gates.
  - `--seat <id> --reason <text>` starts another worker seat for one unit. The same gates apply, and the claim records the reason.
  - The product ships no worker seat. At setup an agent sorts the usable models into the lists, and the owner confirms them.
  - The owner confirms one optional `harness` per worker seat. `guided` adds five process steps to the shared start brief. `lean` replaces them with a two-sentence short form and uses shorter report and check rules. An unset seat runs as `guided` without a config write. A runtime can run models with different guidance needs, so the launch reads the seat choice directly.
  - The harness stays with the seat across lists, explicit selection and retired-model updates. It has no effect on the seat id, routes, tier limits, grants or approvals. The writer claim records the value that the launch used.
- **Acceptance plane (`gatekeeper`, `gatekeeper-fallback`, `gatekeeper-light`, `reviewer`):** `gatekeeper-fallback` and `gatekeeper-light` launch under the effective `gatekeeper` acceptance row; `reviewer` provides the complementary cross-family acceptor and the second parallel row for Dual High (`I1/I2/I3`) PRs.

### 3. Bounded sub-agent (`fleet`) grants

Per-runtime sub-agent profiles (`explorer`, `deep-reasoner`, `harness-evaluator`) are owned by `src/effects/terminal/task-role-profiles.ts` and `model-catalog.ts`. Seat grants enforce decision escalation boundaries:

- **`orchestrator`, `council`, and workers (`['explorer']`):** Offload codebase search to lightweight `explorer` models while keeping design authority in the primary seat; revoking `deep-reasoner` from workers forces cross-module ambiguity back to `orchestrator` via `boundary question`.
- **`fast` tasks and all review seats:** Bounded `<=10`-file tasks and diff-scoped acceptance reviews run without sub-agent fan-out. The execution mode of the task states it for a worker.

### 4. Seat-decoupled cross-family acceptance projection

- `rh review collect` records `Seat: <gatekeeper | reviewer>` from the terminal's `repo-harness.seat` label directly in `acceptance record`.
- `BoardV1` attributes acceptance rows by explicit `Seat:` metadata rather than local `config.json` reviewer model inference, while `acceptance` independently enforces `Model relation: different-family` via `modelFamily`.
- `planReview` selects `gatekeeper` for Medium PRs whenever `gatekeeperFamily !== writer_family`, selects `reviewer` when the writer shares `gatekeeper`'s family, and dispatches both in parallel for Dual High PRs.

### 5. Pre-dispatch triage and file-overlap bundling

- `rh board cluster --include-loose` combines loose open issues with unclaimed parent sub-issues, grouping compatible standard-tier work by target-file overlap and `pattern:<theme>` labels while isolating `tier:high` (`<=2` same-file issues), isolating `route:frontend`, and guaranteeing disjoint target files across parallel units.
- `orchestrator` checks `/tmp/rh-triage/<repo>-<parent>.json` offline with `rh board triage-check` and commits one-way to GitHub via `rh board triage-apply`.

### 6. 2027-01-01 — Superseding per-PR model-family rule

The owner withdrew mandatory cross-model review in [M9/P30](https://github.com/aimpact-inc/repo-harness/issues/4636). A review receipt's different-family, same-family or unknown model relation is observed metadata, not an acceptance or dispatch condition. Do not require an additional reviewer or reject an otherwise eligible independent acceptor solely because of family.

Keep the risk-based reviewer count, separate read-only acceptor seats, valid claims and current subject SHA, blocking findings, required CI and owner authorization. Model recommendations remain optional; a read-only milestone review can use Neon or Carbon when available. This decision does not change non-PR council decisions, cosign authority, native permissions, release or production approval.

## Consequences

- Concrete model upgrades, provider additions, or transport retirements touch `src/core/board/model-catalog.ts`, `seats-settings.ts`, and one-shot `seats-settings-migration.ts` rules without creating dual-source drift against ADR tables.
- Claude Max quota serves `orchestrator`, `reviewer`, `council` and the Claude worker seats. Below `claude_saving_below_remaining` it is reserved for `orchestrator`. Non-Anthropic Medium reviews default to `gatekeeper`.
- A task fails closed when no seat of its list is available. It does not move to an easier tier.
- Legacy `~/.repo-harness/config.json#seats` schemas fail closed with `SeatsConfigMigrationRequiredError` until migrated via one-shot `rh update`.

## Retired Options

- **2026-12-09 (`#4198`) — Sol for Deep work:** Open-ended planning required capabilities that bounded execution did not. The team removed `gpt-6.2-sol` from Deep routing, retained it for bounded work, and excluded light workers from important Fast tasks. Dispatch reports `no_route` if no eligible Tier-S seat is available.
- **2026-12-11 (`#4265`) — Antigravity ACP on Pi:** The owner retired this provider because of account suspension risk. Pi moved to the Google AI Ultra provider. The native `agy` route stayed available.
- **2026-12-13 (`#4307`) — Sol on worker and gatekeeper:** The owner reported poor work quality on these two seats and chose Astra instead. Other review seats and selected sub-agents retained Sol. The feedback applied to the two named roles.
- **2026-12-22 (`#4467`) — Sonnet ban and Luna:** The owner refreshed the default routes for the current model lines. Sonnet 5.6 `medium` scored above Opus 5.5 `high` on FrontierCode 2.0 at a quarter of its cost, so the Sonnet ban of `#3352` no longer saves spend on bounded work. Opus 5.6 scored 56.0% at `medium` and 57.6% at `xhigh`, so Opus `medium` can do deep work too. Astra 6.3 is the only GPT model that the owner recommends, and the Codex `explorer` role moved to it from Luna. GLM models stay as the last fallback of each candidate list.
- **2026-12-22 (`#4469`) — Ranking by quota state:** Routes ranked `surplus`, `normal` and `tight` accounts before the list order, and skipped a seat at a tight 5-hour window. A seat without a quota account then waited until every metered account was exhausted, and most of a weekly quota could stay unused. The share of the day replaced both rules.
- **2026-12-22 (`#4469`) — Built-in worker seats, five route classes and shipped worker lists:** Six fixed worker ids, `seats.custom` and the classes `important_deep`, `important_fast`, `simple_deep` and `simple_fast` went away. A fixed id could disagree with its model, two classes had the same execution mode, and each new model line changed the code. Model admission rules for deep and frontend work, and the replacement of a blocked worker from the model pool, went away with them: the owner's lists state the same choice.
