# PRD: Use ArchContext as the single architecture backend

- Baseline: RH `55c55a2eaead7123aa42f077579f3a2eb3b0248e`, ArchContext `3e316acb1e2b2e24d7f3d6d322b697f5750ff215`.
- Source: [RH #4739](https://github.com/aimpact-inc/repo-harness/issues/4739); [ArchContext #754](https://github.com/Ancienttwo/arch-context/pull/754), draft head `317382c13b765a6f6dec2fb543b5921a4ff5b253`.
- This proposal records the owner's package-boundary decision and [#4760](https://github.com/aimpact-inc/repo-harness/issues/4760) replacement order approved on 2027-01-01 HKT. Implementation and model changes still require their actual evidence; existing merge and release rules are unchanged.

## AI Quick-Read Card

One backend owns architecture facts. Its official thin SDK serves every RH consumer; pure contracts serve the browser. Remove the two stale RH ownership caches independently in Wave 0; retire the browser contract mirror when the released upstream replacement is proven. Retain RH workflow policy and presentation, not a second architecture engine.

## Problem

RH currently pins `archctx` and `archctx-contracts` at 0.22.0 (`package.json`). RH already delegates many operations to ArchContext, but maintains parts of the architecture read protocol and data derivation itself.

| Evidence at the baseline | Consequence |
| --- | --- |
| `src/effects/architecture/archctx-provider.ts` (55–72, 301–374) resolves a package-local executable and owns transport, deadlines, and envelope handling. `architecture-read.ts` and `src/effects/refactor/archctx-provider.ts` consume it. | RH maintains its own client instead of a published consumer contract. |
| `src/effects/architecture/archcontext-resolve-cache.ts` (15–61) keys by manifest, nodes, HEAD, and version. `src/effects/state/state-capability-ownership.ts` (76–104, 138–158) has a second memo which omits the manifest, relations, and flows. ArchContext's `packages/surfaces/cli/src/commands/model.ts` (237–266) calls the model loader, which reads manifest, nodes, relations, and flows (`packages/core/projection/src/model-loader.ts`, 13–61). | Same-HEAD source changes can make a previously accepted cache answer disagree with the backend, including a malformed model (#4739). |
| `desktop/app/contracts/archctx-browser.ts` mirrors protocol constants and substitutes undefined or throwing values for server-only APIs. For example, its native context schema string differs from the canonical value in #754. | Browser and server can disagree despite a typecheck. |
| `src/effects/operator/architecture-map-worker.ts` computes a local composite architecture view. `architecture-map-collector.ts` caches this view and adds RH workflow facts. ArchContext has its own `ExplorerProjectionService` in `packages/local-runtime/host/runtime-daemon/src/explorer-projection-service.ts` (37–42, 256–264). | The browser's architecture facts should come from the same backend projection, not a second calculation. |

The baseline findings were source observations. Wave 0 [#4762](https://github.com/aimpact-inc/repo-harness/pull/4762) later reproduced #4739 on RH `1d96e0f8` with a real unchanged-HEAD rejected flow and passed the focused case after cache removal; its architecture ChangeSet and full acceptance remain pending. Upstream v0.23.0 published backend and contracts, not the SDK. [ArchContext #761](https://github.com/Ancienttwo/arch-context/pull/761) proposes shared sync/async request and decoder paths and Bun-first staging; it is not a published dependency or proof of bare Node support.

## Users and direction

Primary users: owners and PMs who inspect architecture, decide changes, and follow evidence. Secondary users: CLI workers, Desktop readers, hook and CI callers, and the Architecture Steward.

The product direction is a single ArchContext authority, a thin official client, and a pure browser contract. This follows [ADR-0002](../adr/ADR-0002-surface-contract.md): one authority, one typed projection, no stale substitute. The PM plan (#4732, #4733, and [PM replacement](20261231-2110-pm-replaces-orchestrator.prd.md)) remains responsible for the configured Bot, its context, and workflow. This document does not repeat that design.

## Module behaviors (P0)

| Package or surface | Responsibility |
| --- | --- |
| `archctx-contracts` | Versioned protocol, schemas/types, and pure browser-safe constants. No transport, storage, provider, or architecture computation in the browser entry. |
| `archctx-sdk` (new official package in ArchContext) | Thin client for the existing ArchContext backend. Validate protocol/version, repository identity, source/snapshot, result envelope, deadline, and availability. Do not implement ownership, model validation, projection, refactor, or drift algorithms in the SDK. |
| `archctx` backend | Sole authority for native model, ownership, graph/code facts, constraints, debt, impact, refactor, drift, and Explorer projection; retain existing read and write service boundaries. |
| RH | Use the SDK for architecture reads/actions from CLI, hooks, Desktop operator, PM and CI. Apply RH project/issue/PR and review policy. Add RH PR/test/attention facts to presentation, never use that composite as architecture truth. |

### Source and availability contract

Architecture reads identify the registered repository and the requested ref or worktree. The authority returns its actual source identity, protocol/provider version, observation time, relevant digest, and complete, partial, invalid or unavailable result. Preserve exact reason codes and distinguish empty data from failed reads.

A **native profile inputDigest** identifies the inputs selected for the requested native context profile. A **full model modelDigest** identifies the authoritative model-validation input set. They have different scope and are not interchangeable. Ownership facts use the authority's complete resolve/model snapshot binding, not a digest re-created by RH, a native-profile digest assumed to be complete, or HEAD alone. A stale or mismatched answer is unavailable, not a valid ownership fact. A cache must not invent a new identity.

Read-only APIs may use the existing stateless native export or an already available authority snapshot. Hook observations remain non-starting: no daemon start or write, no local fallback, no last-good answer reclassified as current. An unavailable exact snapshot stays unavailable. Read availability and write availability are separate; an accepted read never grants a write. Existing daemon admission, project binding, I1/I2, user approval and exact-head review rules remain in force for writes. No transport or permission bypass is part of this change.

### Retirement and switch order

0. Independently retire `archcontext-resolve-cache.ts`, its cache-only ports and the state ownership memo using the current pinned authoritative provider. Prove same-HEAD invalidation, recovery and non-starting observation; preserve the existing batching and deadlines. Do not wait for the SDK or patch cache keys. Complete the official model ChangeSet before merging the implementation.
1. Consume the released upstream pure browser contract seam only after exact version/protocol and package compatibility are verified. RH pins supported released versions and frozen lockfiles together. 0.46 remains on 0.22.0; the official SDK is separate from the upstream 0.23.0 release.
2. Add the official SDK at the upstream owner. Reuse the native export and existing authenticated runtime service. Validate source-bound results with fixture and real local package tests; establish non-starting read/snapshot availability independently of write/daemon availability. Do not add another backend or a second RH wrapper.
3. Replace RH read transport/decoding in `archctx-provider.ts`, `architecture-read.ts`, the refactor provider and `providers.ts` with SDK calls. Keep CLI commands and project authorization, but retire duplicated transport, architecture decoders and provider branches once the official typed call is used. The cache paths are retired separately in Wave 0.
4. Desktop uses upstream browser-safe contracts directly. Retire `desktop/app/contracts/archctx-browser.ts`, mirrored constants, fake placeholders, its compatibility aliases and any shims used solely by that mirror. Architecture map inputs come from the authoritative Explorer projection/snapshot and delta. Retire duplicated domain fact computation from `architecture-map-worker.ts` and the derived architecture cache in `architecture-map-collector.ts`; retain an observation-bound presentation snapshot for non-starting GET and RH-only PR/test badges.
5. Move architecture action clients and CI verification onto SDK calls to existing backend service boundaries. Keep RH publishing schedules, PR creation/acceptance and user review rules as workflow. The Architecture Steward becomes a later PM-dispatched specialist with an exact finding and project scope, while ArchContext owns drift/constraint verification. Its current repair entry is not retired before that separate PM integration is accepted.

Cut over by one independently reviewable PR per seam. Retire old execution paths as each replacement passes acceptance. No permanent dual read, dual write, or compatibility layer.

## Success criteria and acceptance scenarios

| Scenario | Given / When / Then |
| --- | --- |
| Contract compatibility | Given published exact package versions, when CLI, Desktop and CI load them, then protocol values and rejection codes match. A browser bundle imports no Node APIs, transport, schema-building package, undefined placeholders or server stubs. A mismatched version is unavailable. |
| Authoritative ownership (#4739) | Given a successful read at a fixed HEAD, when only manifest, relation, flow or node bytes change, then the authority reports a new bound snapshot or invalid/unavailable. The same query through hook/state/CLI never returns the stale valid answer. Repeat for both formerly cached paths, malformed YAML, an unavailable source, restored input, dirty worktree, ref change, same-process repeats and concurrent project reads. |
| Read-only vs write | Given a stopped or unavailable backend, a read-only hook must not start it, mutate local state or fall back to old ownership. A stateless supported read, if available, returns its exact identity. A successful read does not establish write admission. Existing authorized writes report confirmed results or uncertainty without repeating an unknown effect. |
| Presentation | Given a source-bound Explorer snapshot and optional RH PR/test observations, Desktop and CLI show the same architecture facts. If a delta or source is partial, stale or unavailable, the UI names that state and does not mark it fresh. Separate projects and ref/worktree snapshots never borrow facts. PM reads the same source. |
| Specialist | Given an active drift finding, a repair is scoped to that finding. A changed base/head/snapshot, stale finding, failed check or missing evidence cannot be marked verified by a specialist reply; the new authoritative result decides. Existing review gates remain. |

The first proof point is the actual existing-provider ownership regression with both old caches absent. The later proof point is released browser contracts and SDK read parity without the RH mirror. The falsifier is a consumer returning a stale valid result against a changed or rejected model.

## Non-goals

No PM runtime/provider change, new model format, duplicate database, new daemon, separate RH architecture engine, local snapshot digest, new governance gate, release, deployment, or permission change. No release or merge authorization is implied by this PRD. No alteration of `Required / CI` or M9. No guarantee of live compatibility solely from simulated tests.

## Data model and performance targets

Use the authority's typed result and snapshot binding; RH retains only its own workflow records and presentation observations. Do not store a second computed architecture authority. Measure repeated reads on a fixed fixture against the baseline; retain existing bounded deadlines, cancellation, and non-blocking hook/GET behavior. Do not invent a latency promise or turn a missing response into a valid result.

## Known unknowns

| Item | Resolution path |
| --- | --- |
| [UNKNOWN] SDK protocol/version and release numbers after 0.22.0 | Upstream package proposal and immutable release readback before changing RH pins. |
| [UNKNOWN] Exact upstream snapshot/result operations needed by each current RH architecture action | Enumerate SDK/CLI parity in the implementation PR. No local digest fallback. |
| [ASSUMED] Retire consumers in the order above | Confirm or revise after the upstream API and fixtures are available. |
| [UNKNOWN] Packaged Windows, macOS, Linux and Desktop QuickJS acceptance on the new package boundary | Test release candidates in the appropriate approved environments. |

## Developer handoff

Upstream tests: contract/schema parity, browser-target build/package contents, SDK/backend fixture parity, snapshot identity tests for all model inputs, source-bound failures and independent read/write availability.

RH tests: both ownership-cache paths replaced, exact version/frozen clean-room install, `bun run check:archctx-integration`, `check:type`, `check:state-boundaries`, `check:cli-manifest`, affected ownership/provider/projection/desktop/steward tests using the existing test budget, and three-platform build/packaging checks. Required / CI and independent review remain required. Distinguish static review, deterministic fixtures, and real package/platform acceptance. Report exact heads, test counts, and untested environments. Roll back a cutover PR by reverting its squash; do not restore unknown architecture facts or claim a revert undoes external actions.
