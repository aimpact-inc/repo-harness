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

The original 2026-11-20 decision is recorded in the Context and Retired Options below and in repository history. This is the current operative contract. The project PM replaces the resident orchestration seat (ADR-0008); the owner withdrew mandatory per-PR cross-family review on 2027-01-01 ([Whiteboard M9/P30](https://github.com/aimpact-inc/repo-harness/issues/4636)). Retired role, Fleet and triage commands are not current execution authority.

### 1. Single logical model catalog decoupled from host transport

`src/core/board/model-catalog.ts` defines logical models and their transport routes. `seats-settings.ts` owns the stored seat configuration and role defaults. `recommended-models.ts` lists recommendations, not mandatory model choices. For worker seats the code keeps facts only: model id, paths, quota account and efforts. The owner configures which seat does which work in `seats.routing`.

- **Stored launch authority:** The configured runtime/model pair is used without silent runtime substitution. A configured review fallback is explicit and its effective route is observed. Credential-touching work (`touches:credentials`) excludes Pi proxy execution under the current dispatch contract.
- **Quota use:** Use the observed account share of today before its reset. Dispatch first selects eligible seats with share left today, then by configured priority, running workers and quota pace. An account without a reading does not acquire fabricated quota. Native quota sources, and their observed fallback readings where supported, supply these facts.

### 2. Project PM, current review roles and model-derived Worker seats

The configured project PM Bot is the coordination identity, separate from the native seats. It reads shared project facts, coordinates work and interacts with the Owner through the logical PM inbox. PM Brain configuration is separate from `seats`; no fixed orchestration or Council role is required to dispatch a Worker.

`ROLE_SEAT_IDS` defines four current review configuration roles: `gatekeeper`, `gatekeeper-fallback`, `gatekeeper-light` and `reviewer`. The fallback is an explicitly configured route for the effective gatekeeper, not a separate acceptance row; gatekeeper-light likewise uses the gatekeeper row when explicitly selected. Gatekeeper and reviewer receipt attribution uses the actual effective row, not the local default model. Current review risks and publication authority remain in the acceptance contract, not the seat label.

- Worker ids are derived from their configured model/effort route by `workerSeatId`; the reader rejects an id that does not agree. The product ships no preset worker seats; the owner chooses usable models and confirms routing.
- `ROUTING_CLASSES = ['deep', 'normal', 'fast', 'frontend']`: three difficulty lists and one UI list. Dispatch uses the selected route, chooses the hardest compatible route of a bundle, and does not mix frontend work with other lists.
- Each list entry has a priority. Ineligible, provider-unavailable, quota-exhausted or reserved Claude seats do not take ordinary dispatch. A blocked Worker is replaced only by an eligible configured entry in the same list, not by an unlisted model or an easier class. Explicit `--seat <id> --reason <text>` is subject to the same eligibility and records the reason.
- The owner may choose one Worker guidance profile, `guided` or `lean`; an unset seat uses guided without a configuration write. That profile changes the start brief and report guidance, not seat identity, route, native grants or approval. The writer claim records the effective profile.

### 3. Native harness subagents

Native harnesses own subagent topology, activation, credentials and context. RH coordinates at project PM/seat/work levels; it does not define or launch a fixed Fleet of explorer, reasoner or evaluator child roles. Native settings retain their actual meaning, including an explicitly configured Claude `advisor_model` passed to its native CLI. This is not the retired RH Advisor role. The native approval boundary and independent review authority are unchanged.

### 4. Acceptance attribution and model-family metadata

- Review collection records the observed acceptance seat (`gatekeeper` or `reviewer`) from the terminal's bound row in the acceptance record. Board attribution uses explicit metadata, not local model configuration.
- Observed model relation (different-family, same-family or unknown) is informative; it must not reject an otherwise eligible review or require another reviewer solely for its model family. A different-family seat can be preferred when available.
- Keep the current risk-based reviewer count, independent read-only acceptors, exact subject SHA, valid claims, blocking findings, required CI and owner publication authorization. Low-risk, single-review and dual-review behavior follow the current acceptance contract, not a separate review-family gate. Milestone review may use a different model when available.
- A review receipt does not grant execution permissions or publication authorization. Native permissions and owner release/production approval remain separate.

### 5. Pre-dispatch clustering

`rh board cluster --include-loose` combines loose open issues with unclaimed parent sub-issues. The current clusterer groups compatible work by target-file overlap and pattern labels, separates high-risk and frontend work, and avoids overlapping parallel units. The PM can inspect these observed facts and dispatch work through the current board protocol. There is no separate offline triage transaction or resident orchestrator to approve it.

## Consequences

- Model upgrades, provider additions and transport retirement use the model catalog, current seat config and explicit installation retirement rules, without maintaining duplicate ADR tables.
- The Claude saving threshold and account availability govern current Worker and review routing; saving/exhausted Claude is excluded as defined in the current route selector, not reserved for a retired control seat. A configured native Claude advisor is omitted in saving mode unless an owner override already supplies the effective route.
- A task reports no eligible route when its selected list cannot supply a Worker; it does not silently move to an easier class.
- Recognized retired seat configuration is handled by the current explicit installation retirement path (`rh install --clean-reinstall`), not automatic reinterpretation of old role values into new Brain authority. User-owned configuration is preserved as documented in the install contract.

## Retired Options

- **2026-12-09 (`#4198`) — Sol for Deep work:** Open-ended planning required capabilities that bounded execution did not. The team removed `gpt-6.2-sol` from Deep routing, retained it for bounded work, and excluded light workers from important Fast tasks. Dispatch reports `no_route` if no eligible Tier-S seat is available.
- **2026-12-11 (`#4265`) — Antigravity ACP on Pi:** The owner retired this provider because of account suspension risk. Pi moved to the Google AI Ultra provider. The native `agy` route stayed available.
- **2026-12-13 (`#4307`) — Sol on worker and gatekeeper:** The owner reported poor work quality on these two seats and chose Astra instead. Other review seats and selected sub-agents retained Sol. The feedback applied to the two named roles.
- **2026-12-22 (`#4467`) — Sonnet ban and Luna:** The owner refreshed the default routes for the current model lines. Sonnet 5.6 `medium` scored above Opus 5.5 `high` on FrontierCode 2.0 at a quarter of its cost, so the Sonnet ban of `#3352` no longer saves spend on bounded work. Opus 5.6 scored 56.0% at `medium` and 57.6% at `xhigh`, so Opus `medium` can do deep work too. Astra 6.3 is the only GPT model that the owner recommends, and the Codex `explorer` role moved to it from Luna. GLM models stay as the last fallback of each candidate list.
- **2026-12-22 (`#4469`) — Ranking by quota state:** Routes ranked `surplus`, `normal` and `tight` accounts before the list order, and skipped a seat at a tight 5-hour window. A seat without a quota account then waited until every metered account was exhausted, and most of a weekly quota could stay unused. The share of the day replaced both rules.
- **2026-12-22 (`#4469`) — Built-in worker seats, five route classes and shipped worker lists:** Six fixed worker ids, `seats.custom` and the classes `important_deep`, `important_fast`, `simple_deep` and `simple_fast` went away. A fixed id could disagree with its model, two classes had the same execution mode, and each new model line changed the code. Model admission rules for deep and frontend work, and the replacement of a blocked worker from the model pool, went away with them: the owner's lists state the same choice.
