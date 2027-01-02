# Architecture Overview

`repo-harness` is a repo-local workflow harness CLI and skill set. It is not a
hosted product runtime, agent gateway, or database service. It inspects a target
repository, installs or refreshes a file-backed workflow contract, routes public
command skills, and verifies that generated repo-local surfaces stay consistent.
Product intent and non-goals are in [the product spec](../spec.md).

The product has two layers that share one set of files (`README.md`, "Two
Layers"):

- **Session contract.** One human, one agent session, one issue. A skill routes
  the work. The GitHub issue and PR own task identity, claim, status and
  dependency; the PR and CI carry change, verification and risk.
- **Bot-scheduled programs.** External callers and the project PM drive the
  repo-harness CLI and Herdr task agents. repo-harness supplies state, tools
  and evidence. Users and agents decide what runs next.

## Architecture surfaces

- Model: `.archcontext/model/{nodes,relations,flows}/` owns boundaries, entry
  points, relations and flows. Change it through an archctx ChangeSet.
- Decisions: `docs/adr/` owns durable cross-module architecture decisions.
- Feature map: `docs/feature-tree.yaml` maps user-visible product features.
- Projection manifest: `docs/architecture/.projection-manifest.json` is written
  by ArchContext 0.25 with `"humanDocsRetired": true`. It tracks only the
  retained `agent-context` targets (`assets/{AGENTS,CLAUDE}.md`,
  `scripts/{AGENTS,CLAUDE}.md`, `src/cli/hook/{AGENTS,CLAUDE}.md`).
- Retained §3 notes: `docs/architecture/modules/<domain>/<capability>.md` keeps
  only remaining non-generated §3 notes while they are reviewed against ADRs,
  `.archcontext/model/` and current source. Retired notes are available in Git
  history; do not recreate them as module pages. Human architecture pages, generated regions,
  `runtime-topology.md`, `diagrams/runtime-topology.mmd`, `history.md`, and
  `archimap.html` are retired.

## Authority and State Map

Each datum has one authority. Every other representation is a projection.

| Datum | Authority (store) | Owner capability | Projections and readers |
| --- | --- | --- | --- |
| Workflow contract | `assets/workflow-contract.v1.json`; `.ai/harness/policy.json` opts a repository in | contract-assets | Templates, helper copies and reference configs are byte projections. |
| Architecture model | `.archcontext/model/{nodes,relations,flows}/`, written through archctx ChangeSets | contract-assets (files); global-runtime-reconciliation runs ArchContext | `rh arch` commands, `rh arch docs anchors`, and the Operator/Desktop Architecture workspace read the committed HEAD snapshot (`src/effects/architecture/model-reader.ts`). |
| Capability ownership | Policy-selected source: archcontext model or registry | contract-assets | Archcontext mode uses package-local `archctx resolve`; registry mode uses local longest-prefix matching. Components and parent chains participate in archcontext ownership. |
| Product intent | GitHub issues/PRs and `docs/feature-tree.yaml` | repo-harness-product drafts; project PM splits work via `rh board` | Issue bodies carry requirement, scope, boundaries, dependencies and acceptance. |
| Current task identity, claim, status and dependency | GitHub issue and PR | Human/agent decisions | Issue comments carry claim, status, scope and decisions. No local task file holds these facts; CI carries proof. |
| Historical coordination | Persisted Sprint rows, owner records and claim tokens | none | No reader parses Sprint rows, owner records or claim tokens. Retirement does not delete historical bytes. |
| Current execution admission | Protected approval under the OS account gates root, current provider goal and exact session/claim selection | acceptance-review; task-agent-host binds execution | `src/effects/admission/` reobserves authority and the exact execution binding. A board or native host attribution record cannot grant it. |
| Publication | Provider PR state on GitHub. Stored bytes under `<git-common-dir>/repo-harness/publications/v1` have no reader or writer. | publication | No code reads publication receipts. Current PR readiness observes canonical provider identity, expected head/base, checks and reviews, then reobserves identity. |
| Acceptance | `~/.repo-harness/gates/<sha256(worktree root realpath)>/acceptance.latest.json`, and immutable receipt records at `acceptance-receipts/<digest>.json` in the same directory | acceptance-review | Acceptance review validates exact subject and verification evidence. Each later review replaces `acceptance.latest.json`. A record keeps one receipt's exact bytes under its digest. Dependency authority and product acceptance read the record by digest. |
| Harness evidence | `.ai/harness/evidence/events/log.jsonl` and `.ai/harness/evidence/blobs` | evidence-ledger | Evidence event fold, attested imports and verification ledger views. |
| Task agent sessions | hc terminals on the herdr-core server; records under `.ai/harness/runs/task-agents` and task worktrees under `.ai/harness/runs/task-workspaces` | task-agent-host | Shared session discovery and current context revalidate exact bindings. Native host attribution grants no authority; runtime state does not set issue status. |
| Repository registry | `~/.repo-harness/registered-repos.json` | execution-primitives | The registration CLI and operator observations use its exact local repository scope. |
| Global configuration | `~/.repo-harness/config.json` | global-runtime-reconciliation | Projection policy (`src/effects/architecture/projection-config.ts`). |
| Merge | GitHub PR state, required checks, and `publication.acceptance_merge` policy on the PR base | publication; human/owner approval outside policy rules | Authorized batches merge through `gh`/API or policy-gated merge paths when required checks are green and no local stop applies. |

Storage roots, sharing scope, locks and retention of these stores are described
in the owning ADRs and
[the agentic development flow](../reference-configs/agentic-development-flow.md).

## Architecture update flow

- Hooks do not record architecture drift. The pull request is the update unit.
- When a change alters responsibilities, entrypoints, relations or flows, write
  the model change directly through an archctx ChangeSet. Do not regenerate
  retired capability pages or `archimap.html`.
- Read architecture state from the model on demand. Update real boundaries
  explicitly.
- Fact priority: current source > model > ADRs and retained §3 notes. When a
  document conflicts with `src/`, `scripts/` or `assets/`, the source wins.
- `rh arch resolve` (under `archcontext`) and
  `bun scripts/capability-resolver.ts match` (under `registry`) route through
  the policy-selected resolver. A provider failure is not permission to fall
  back to registry matching.
- The Desktop Architecture workspace reads the canonical ArchContext model
  directly. Do not regenerate standalone HTML or static architecture pages. The
  external `mermaid` skill remains available for separately requested diagrams.
