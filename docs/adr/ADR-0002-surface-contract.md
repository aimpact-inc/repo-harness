---
schemaVersion: archcontext.adr/v1
title: Surface contract for read-only projections of core state
decidedAt: 2026-11-02
appliesTo:
  - capability.runtime-harness.operator
  - capability.runtime-harness.mcp-sidecar
  - capability.organization.task-fleet
---

# ADR-0002: Surface contract for read-only projections of core state

- Date: 2026-11-02
- Origin: #1353 (#1287 step 1d). Proposal:
  https://github.com/Ancienttwo/repo-harness/issues/1353#issuecomment-6562512130.
  Decision (rule and act classification):
  https://github.com/Ancienttwo/repo-harness/issues/1353#issuecomment-6562568049.
  Updated with board projection (#1507), core-tier task-session reads (#1594),
  and CI plugin-internals enforcement (#1626, #1627, #1640).

## Context

#1287 splits repo-harness into a core and plugins. A surface plugin shows core
state to a person or to another agent: the operator console and MCP. The plugin
rules of #1287 require that a plugin reads core state, owns no authoritative
data, and keeps no second copy. This ADR fixes how a surface reads.

The parent-issue board reads in this way. `collectBoard`
(`src/effects/board/collect.ts`) produces the core read model `BoardV1`, and
`decodeBoard` (`src/core/board/board.ts`) validates its `protocol` and `kind`
before the operator serves it and the console consumes it, without re-classifying
cards.

## Decision

A surface reads core state only as a typed projection that core owns. Each
datum has one authority, one reader, and one projection.

### What a surface may read

| Datum | Authority | Projection |
|---|---|---|
| Workflow state of a repository | `resolveEffectiveStateReadOnly` → `EffectiveStateV2`, decoded by `decodeEffectiveState` (`src/core/state/types.ts`) | `CompactEffectiveState` (`src/cli/mcp/state-tools.ts`) |
| Board of one parent issue | `collectBoard` (`src/effects/board/collect.ts`) → `BoardV1`, decoded by `decodeBoard` (`src/core/board/board.ts`) | the same type |
| Merge readiness of one pull request | `collectPullRequestMergeReadiness` → `PullRequestReadinessV2` (`src/core/publication/merge-readiness.ts`) | the same type |
| Registered repositories and access mode | `readRepoHarnessRegistryStrictSnapshot` (`src/effects/repo-registry.ts`) | registry entries without absolute paths |
| Check and assessment records | no surface reader yet | to define in a later decision (#1353 S3) |
| Acceptance receipts | the Review contract (#1287 step 1c) | through that contract |

Task-session records are core runtime evidence. The task-agent-host plugin
owns task launch, request delivery, and result collection. The architecture map and history, Dev Activity, and collected CI
test artifacts remain plugin state. A surface reads plugin state only through
the contract of the plugin that owns it.

### Versions

- Each projection has an integer `protocol` and a literal `kind`.
- Core gives one decoder for each projection that crosses a process or HTTP
  boundary. The decoder checks `protocol` and `kind` first and refuses an
  unknown pair.
- On a refusal the surface shows that datum as unavailable. It does not read
  raw files instead, keep the last good copy, or map the fields that it knows.
  Other data still show.
- Any change of shape gives a new protocol. Core serves one protocol for each
  datum, and the same change updates every surface in this repository.
- The version of a surface payload is separate from the version of its
  source. The payload carries the source digest when the source has one.
- When plugins get a manifest (#1287 phase 2), the manifest names the `kind`
  and `protocol` pairs that the plugin reads, and core refuses to enable a
  plugin on a mismatch.

The Event contract (`repo-harness.bot-event/v1`,
`assets/herdr/github-events/bot-event.mjs`) is the sibling contract. An
event is a pushed notice that the reader checks again at the source. A
projection is pulled state. Each uses a versioned envelope and one decoder
that refuses the first invalid field. Core owns the projection decoders. The
Event decoder, `assertBotEvent`, lives in the Event contract file above.

### What a surface never does

1. Write core state: `.ai/harness/**` state and evidence, the registry, task
   state, and publication records.
2. Keep a second authority. A display copy holds its observation time and the
   source digest. Core and other surfaces never read it back, and it is never
   stored under `.ai/`. A plugin-owned cache of provider data under the
   repo-harness home is display data only.
3. Parse a core file itself. A surface uses the decoder.
4. Derive a value again: classify, count, or infer attention from labels.
5. Import the internals of another plugin, as identified by its owner in the
   architecture model rather than directory path (for example `task-agent-host`
   or `archctx-closure` internals).

### Acts

An act changes state, so it is outside this contract. Operator POST routes,
the MCP `publication_merge` tool, and the MCP write tools are acts. Each act
calls a core command. `worktrees_cleanup` deletes worktrees, so it must call
the core worktree command, not raw git. #1287 step 1e checks this.

## Consequences

- `collectBoard` (`src/effects/board/collect.ts`) produces `BoardV1` and
  `decodeBoard` (`src/core/board/board.ts`) validates it across the operator
  and console boundary, so the projection stays one shared typed contract
  (#1507).
- Operator no longer has a task execution state reader. Its former reader and
  the Task Inbox view were removed (#4359). Operator terminal reads still use
  core-tier `component.execution-primitives.hc-client`
  (`src/effects/terminal/herdr-core.ts`, #1626) and the execution-primitives
  notify read contract (#1627), leaving no operator imports of
  `task-agent-host` internals (#1640).
- The `archctx` constraint `constraint.surface.plugin-internals` fails
  `Required / CI` on any new import of `task-agent-host` or `archctx-closure`
  internals from `operator`, `mcp-sidecar`, or `task-fleet` (#1594, #1640).
- A contract module (`src/core/surface/`) and a shared error type come with
  step 1e, when the import rule has more than one consumer.
- The MCP readiness tool does not decode: it gets a typed value in the same
  process, so no boundary exists.
- Remaining MCP reads tracked under #1353 S3: `harness_status` has no version,
  `list_workflow_files` and `read_workflow_file` return raw `.ai/harness/*`
  files, and `latest_checks` orders evidence by file time.

## Retired Options

- **`FleetBoardSnapshotV2` and Fleet snapshot projection (#1507, #1541)**:
  `collectFleetBoard`, `FleetBoardSnapshotV2`, `projectOperatorFleetSnapshot`,
  and `decodeFleetBoardSnapshot` were removed and replaced by `collectBoard` →
  `BoardV1` / `decodeBoard`.
- **ChatGPT surface and MCP planner write tools (#1354)**: the ChatGPT bridge
  and MCP planner write tools were deleted rather than maintained as an
  additional surface.
- **`src/core/sessions/task-sessions.ts` (#1594)**: removed when
  `component.execution-primitives.task-session-record`
  (`src/effects/terminal/task-session-record.ts`) became the sole core-tier
  reader for task session records.

- **Operator task execution state and Task Inbox route (#4359)**: the
  `/api/v1/repositories/<id>/execution` and
  `/api/v1/repositories/<id>/tasks/<task_id>/messages` routes, their collectors,
  views and Desktop sections were removed. The task session record readers used
  by worktree closeout remain in core-tier execution-primitives.
