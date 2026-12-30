# organization/task-fleet 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-organization-task-fleet" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:0df4c524f286f9668c9d76ce6af1b4509f9d6b2bb58a7e60cebab796353fb6c9" -->
> **狀態**:`active`
> **Capability ID**:`capability.organization.task-fleet`(kind `capability`)
> **Matched Prefixes**:`src/cli/commands/fleet.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Registers, lists and prunes explicit repository registry rows.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_organization_task_fleet_134b5125["Task Fleet"]:::component
  p1_component_execution_primitives_repository_registry_49e2fbe9["Repository Registry and Account Home"]:::component
  p1_component_task_fleet_primary_77e10674["Fleet Commands"]:::component
  p1_capability_organization_task_fleet_134b5125 -->|"Run the fleet command group for repository registry registration#44; pruning and removal"| p1_component_task_fleet_primary_77e10674
  p1_component_task_fleet_primary_77e10674 -->|"Register explicit primary checkouts and prune or remove named repository registry rows"| p1_component_execution_primitives_repository_registry_49e2fbe9
  p1_capability_organization_task_fleet_134b5125 -->|"Register#44; inspect and prune repository registry rows through the registry effects"| p1_component_execution_primitives_repository_registry_49e2fbe9
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:df5ea0ba1075dabb78d82ca6402602ca67536179f7a7d918d5626b71bab837bf`).
- Semantic nodes: `3`; declared relations: `3`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.task-fleet.command` | `src/cli/commands/fleet.ts#buildFleetCommand` | `sink.task-fleet.register` → `src/effects/repo-registry.ts#backfillRepoHarnessRegistry`、`sink.task-fleet.prune` → `src/effects/repo-registry.ts#pruneRepoHarnessRegistry` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`1–2` 個文件 / `50–100` 行
- 匹配前綴:`src/cli/commands/fleet.ts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `component.task-fleet.primary` — Run the fleet command group for repository registry registration, pruning and removal
- `calls` → `component.execution-primitives.repository-registry` — Register, inspect and prune repository registry rows through the registry effects

入向關係:

- `depends-on` ← `capability.verification.evals-checks` — Test Task Fleet behavior through its source modules.
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Register the fleet command

組件出向關係:

- `component.task-fleet.primary`:
  - `calls` → `component.execution-primitives.repository-registry` — Register explicit primary checkouts and prune or remove named repository registry rows

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.task-fleet.primary` | Fleet Commands | `1–2` 個文件 / `50–100` 行 | 未宣告 |

### 1.6 架構決策 (ADR)

- [Surface contract for read-only projections of core state](../../../adr/ADR-0002-surface-contract.md) (`ADR-0002-surface-contract`)
- [GitHub is the sole collaboration authority; local task state commits one-way at explicit checkpoints](../../../adr/ADR-0007-cloud-local-authority-boundary.md) (`ADR-0007-cloud-local-authority-boundary`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:df5ea0ba1075dabb78d82ca6402602ca67536179f7a7d918d5626b71bab837bf`); selectors `2/2`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_command_015216f4 as Fleet Commands
  participant p2_registry_06c63899 as Repository Registry and Account Home
  p2_command_015216f4->>p2_registry_06c63899: Register each explicit primary checkout by its derived repository id
  alt The registry lists the accepted repository rows and refuses rejected paths
  p2_command_015216f4->>p2_registry_06c63899: Write accepted repository rows under the registry mutation lock
    Note over p2_registry_06c63899: Leave rejected paths and repository directories unchanged
  else An explicit prune or remove request changes the named registry rows only
  p2_command_015216f4->>p2_registry_06c63899: Apply the previewed prune or remove under its exact expected revision
    Note over p2_registry_06c63899: Keep registered repository directories and unlisted rows unchanged
  else A path#44; repository id or expected revision is invalid
  p2_command_015216f4->>p2_registry_06c63899: Refuse the request before any registry row is written
    Note over p2_command_015216f4: Return a typed refusal without changing registry rows
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-organization-task-fleet" -->

## 3. P3: Retained fleet observations

- The fleet command group registers explicit primary checkouts by their derived repository id and previews, prunes or removes repository registry rows. It scans no directory and changes no provider issue, PR, claim or lease state.
- Registry rows live in the account-level `registered-repos.json`. The registry effects own their lock, normalization and exact expected revision checks; a rejected path or removed row leaves repository directories untouched.
- Global fleet offers and acquire, Engineer steer APIs and WorkEnvelope issuance are retired. `rh board` (capability `organization.board`) is the one board read model (#1507).
- A provider issue or PR owns current task identity, claim, status and dependency. A local board, Sprint row or lease record is a bounded observation. It cannot grant admission, transfer a claim or complete an issue.
- Worktree safety keeps exact worktree identity and merge-proof checks. Dirty, locked, marked or unknown worktrees stay protected. `ship-worktrees` journals operation progress, not task authority.
- The Task Inbox, its stored task messages, the `rh fleet message` and `rh fleet inbox` subcommands, the operator task message route and the Desktop inbox and follow-up sections are removed (#4359). Historical user files remain untouched; no reader or writer remains.
- Shared neutral source directories reuse implementations. They do not create another task state store.
- The publication feedback store is outside the fleet registry path.

## 4. 歷史決策記錄(append-only)

### 从无 owner 到 organization 域的独立能力 (2026-10-11)

- P1：本能力的文件此前没有 capability owner。`capability-resolver match` 对当时的 fleet acquire 模块返回 `root`（该模块已由 #959 删除）。
- P2：功能来自 PRD `fleet-acquire-publication-readiness`（2026-08-22 Approved）。主要提交：`1978de69`（fleet acquisition）、`38b91a39`（cross-repo board）、#265（消息与并发加固）、`4c466996`（Inbox 可移植存储路径）。
- P3：用户决定新建 `organization` 域，只放 task-fleet 与 publication。现有 engineer-* 能力留在 runtime-harness。现有 capability id 不改名，因为 id 是数据中的持久键。

### 删除旧 fleet 看板栈 (2026-11-03, #1507)

- P1：[src/core/fleet/board.ts](https://github.com/Ancienttwo/repo-harness/blob/a525f8716ecbda4dd1f0426ca0b2047a768ced58/src/core/fleet/board.ts) 与 [src/effects/fleet/board.ts](https://github.com/Ancienttwo/repo-harness/blob/a525f8716ecbda4dd1f0426ca0b2047a768ced58/src/effects/fleet/board.ts) 是旧 fleet 看板子命令（`board`、`watch`）的读模型。PR #1541 合并后，operator 不再导入它们。`summarizeTaskInboxForFleet` 与 `projectFleetFeedback` 只有这个看板读取。
- P2：两个文件、fleet 的 `board`、`watch`、`ready` 子命令和两个只给看板用的 helper 一起删除。两个只装看板文件的 layer component（`primary-core`、`primary-effects`）和 operator → task-fleet 的两条关系也删除，因为 operator 已没有对应的 import。
- P3：`rh board`（`capability.organization.board`）是唯一的看板读模型。task-fleet 保留 task inbox、`fleet register` 与 `fleet prune`。

### 2026-12-20 Task Inbox and task execution readers retired (#4359)

- Removed `rh fleet message` and `rh fleet inbox`, the Task Inbox store and layout migration, the task message core codecs and claim primitives, the operator task message route and the Desktop task inbox and follow-up sections. Task-fleet now keeps only repository registry registration, pruning and removal.
- Removed the per-task lock primitive and its retention projection because no live inbox or feedback writer used it. Historical Task Inbox files on disk are untouched.

## Optimization Backlog

- **repository registry 关系的目标（#1343）。** 导入只指向 `src/effects/repo-registry.ts`。这个文件现在归 `component.execution-primitives.repository-registry`。`relation.task-fleet.repo-registry` 已删除，由 `relation.task-fleet.repository-registry` 代替。task-fleet 与 mcp-sidecar 之间因此没有经过 registry 的环。
