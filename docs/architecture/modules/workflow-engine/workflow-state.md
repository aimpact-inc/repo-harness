# workflow-engine/workflow-state 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-workflow-engine-workflow-state" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:c4eee39ab7afb3db8c3f6831c6c1b9bd8a3e0944c6efa931960eac19f2b76f5d" -->
> **狀態**:`active`
> **Capability ID**:`capability.workflow-engine.workflow-state`(kind `capability`)
> **Matched Prefixes**:`src/core/state/**`、`src/effects/state/**`、`src/core/workflow/**`、`src/core/worktree-location.mjs`、`src/core/worktree-location.d.mts`、`src/cli/commands/project-profile.ts`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Owns workflow policy, project profile, capability ownership helpers, and worktree topology safety.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_workflow_engine_workflow_state_c0df5f05["Workflow State"]:::component
  p1_component_workflow_state_coordination_plane_01b22a1b["Task Session Admission and Historical Worktree Safety"]:::component
  p1_component_workflow_state_coordination_plane_core_3d2e2fd5["Task Session Admission and Historical Worktree Safety (core)"]:::component
  p1_component_workflow_state_primary_d0fb4045["Workflow State Core"]:::component
  p1_component_workflow_state_primary_cli_1f36a09d["Workflow State Commands (cli)"]:::component
  p1_component_workflow_state_primary_effects_8c542428["Workflow State Helpers (effects)"]:::component
  p1_component_workflow_state_primary_scripts_401176d3["Effective State Resolver (scripts)"]:::component
  p1_capability_workflow_engine_workflow_state_c0df5f05 -->|"Observe task session admission and retain explicit historical task parsing and exact worktree safety"| p1_component_workflow_state_coordination_plane_01b22a1b
  p1_component_workflow_state_coordination_plane_01b22a1b -->|"Read workflow policy values and schedule bounded worktree sweeps"| p1_component_workflow_state_primary_d0fb4045
  p1_capability_workflow_engine_workflow_state_c0df5f05 -->|"Parse workflow artifacts#44; decode workflow policy#44; and schedule worktree sweeps"| p1_component_workflow_state_primary_d0fb4045
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:cc85abed6830bcf768407375e7d2c10eaf390aa9fd7ff504a6cf7cc717dd6441`).
- Semantic nodes: `7`; declared relations: `3`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.workflow-state.policy-file` | `src/effects/state/policy-file.ts#readWorkflowPolicyFile` | `sink.workflow-state.policy-decode` → `src/core/workflow/policy-schema.ts#decodeWorkflowPolicy` |
| `entrypoint.workflow-state.policy-update` | `src/effects/state/policy-update.ts#updatePolicy` | `sink.workflow-state.policy-ledger-write` → `src/effects/fs-transaction.ts#applyAdoptionPlan` |

組件入口:

- 組件均未宣告 `source.entrypoints`。

### 1.3 規模信號

- 規模量級:`10–20` 個文件 / `2000–5000` 行
- 匹配前綴:`src/core/state/**`、`src/effects/state/**`、`src/core/workflow/**`、`src/core/worktree-location.mjs`、`src/core/worktree-location.d.mts`、`src/cli/commands/project-profile.ts`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `component.workflow-state.coordination-plane` — Observe task session admission and retain explicit historical task parsing and exact worktree safety
- `depends-on` → `capability.verification.acceptance-review` — Read the diff fingerprint for Effective State.
- `depends-on` → `capability.runtime-harness.evidence-ledger` — Hash workflow state inputs and projections.
- `depends-on` → `capability.runtime-harness.global-runtime-reconciliation` — Resolve the helper platform for coordination worktrees.
- `calls` → `component.workflow-state.primary` — Parse workflow artifacts, decode workflow policy, and schedule worktree sweeps

入向關係:

- `reads` ← `component.acceptance-review.primary` — Resolve the workflow profile and policy for change assessment and review publication
- `depends-on` ← `capability.public-surface.adoption` — Resolve worktree locations during adoption planning.
- `depends-on` ← `capability.organization.board` — Read coordination worktree topology during closeout.
- `calls` ← `component.contract-assets.contract-worktree-lifecycle` — Create and remove task worktrees and sweep merged managed worktrees at start under the worktree topology lock
- `depends-on` ← `capability.verification.evals-checks` — Test Workflow State behavior through its source modules.
- `depends-on` ← `capability.runtime-harness.evidence-ledger` — Read state artifacts and read-only observations for evidence.
- `reads` ← `component.architecture.archctx-closure` — Read the capability ownership type for archctx resolve results
- `calls` ← `component.global-runtime-reconciliation.cli-diagnostics` — Read the workflow policy and the capability registry authority for the doctor report
- `calls` ← `component.global-runtime-reconciliation.cli-root` — Register the project-profile command
- `calls` ← `component.hook-adapters.edit-guards` — Resolve failure log and canonical repository paths
- `calls` ← `component.hook-adapters.primary` — Resolve capability ownership for SessionStart architecture notices
- `depends-on` ← `component.operator.console-collectors` — Reuse inspectWorktree and the sweep merge predicates for the read-only worktree inventory.
- `depends-on` ← `capability.runtime-harness.operator` — Read state types and artifacts for Operator projections.

組件出向關係:

- `component.workflow-state.coordination-plane`:
  - `calls` → `capability.workflow-engine.execution-primitives` — Take task and backlog locks, read the worktree topology, and write coordination records durably
  - `calls` → `component.workflow-state.primary` — Read workflow policy values and schedule bounded worktree sweeps
- `component.workflow-state.coordination-plane-core`:
  - 無。
- `component.workflow-state.primary`:
  - `calls` → `capability.workflow-engine.contract-assets` — Match changed paths to capability ids through the pure capability registry
  - `calls` → `capability.workflow-engine.execution-primitives` — Take the state lock and commit the version owner under the Git common dir
- `component.workflow-state.primary-cli`:
  - 無。
- `component.workflow-state.primary-effects`:
  - 無。
- `component.workflow-state.primary-scripts`:
  - 無。

### 1.5 組件結構

| 組件 | 名稱 | 規模量級 | 宣告入口 |
| --- | --- | --- | --- |
| `component.workflow-state.coordination-plane` | Task Session Admission and Historical Worktree Safety | `5–10` 個文件 / `2000–5000` 行 | 未宣告 |
| `component.workflow-state.coordination-plane-core` | Task Session Admission and Historical Worktree Safety (core) | `2–5` 個文件 / `20–50` 行 | 未宣告 |
| `component.workflow-state.primary` | Workflow State Core | `5–10` 個文件 / `500–1000` 行 | 未宣告 |
| `component.workflow-state.primary-cli` | Workflow State Commands (cli) | `1–2` 個文件 / `50–100` 行 | 未宣告 |
| `component.workflow-state.primary-effects` | Workflow State Helpers (effects) | `2–5` 個文件 / `500–1000` 行 | 未宣告 |
| `component.workflow-state.primary-scripts` | Effective State Resolver (scripts) | 未宣告 `source.include` | 未宣告 |

### 1.6 架構決策 (ADR)

- [Repository settings and state live under the harness home, not in the repository](../../../adr/ADR-0009-configuration-scopes.md) (`ADR-0009-configuration-scopes`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:cc85abed6830bcf768407375e7d2c10eaf390aa9fd7ff504a6cf7cc717dd6441`); selectors `2/2`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_capability_4262990f as Workflow State
  participant p2_core_ae6e9157 as Workflow State Core
  p2_capability_4262990f->>p2_core_ae6e9157: Read .ai/harness/policy.json and decode its schema
  alt Valid or absent policy decodes cleanly
  p2_capability_4262990f->>p2_core_ae6e9157: Apply validated policy updates through the transaction ledger
    Note over p2_capability_4262990f: Return the decoded policy or committed update
  else Malformed policy JSON or invalid root fails closed
  p2_capability_4262990f->>p2_core_ae6e9157: Reject invalid policy input without modifying state
    Note over p2_capability_4262990f: Throw a typed policy validation error
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-workflow-engine-workflow-state" -->

## 3. P3:設計決策與不變量

Effective State 解析器、版本 owner 与 `rh state` 命令已退役（2026-12-31 核对）。本 capability 现在拥有 workflow policy、project profile、capability ownership 解析与 worktree 安全。

### 3.1 必须保持的不变量

1. **一个 policy 读取入口。** `src/effects/state/policy-file.ts#readWorkflowPolicyFile` 从磁盘读取 `.ai/harness/policy.json` 并交给 `decodeWorkflowPolicy`。文件缺失与内容无效是不同的结果。
2. **policy 写入有前置条件。** `src/effects/state/policy-update.ts#updatePolicy` 拒绝路径上的 symlink 和非普通文件，只改目标成员，并用读取时的内容哈希拒绝并发改写。写入经过 adoption transaction，所以 ledger 记录它。
3. **纯核心不做 IO。** `src/core/state` 与 `src/core/workflow` 在纯核心 `src/core` 内（`src/core/ci/state-boundaries.ts#CORE_ROOTS`）。门禁命令是 `bun run check:state-boundaries`。
4. **workflow profile 解析确定且 fail closed。** 风险信号缺失、无效，或显式 profile 低于计算出的 risk floor 时，`src/core/workflow/profile.ts#resolveWorkflowProfile` 返回失败。
5. **仓库路径保持在仓库内。** `src/effects/state/collect-state-inputs.ts#repoPath` 同时按 POSIX 与 Win32 语法检查路径，并在解析 symlink 后再检查一次。
6. **worktree 清理只删除已证明安全的目标。** 清理前重新确认 task runtime 已关闭（`src/effects/terminal/task-session-record.ts#taskWorktreeRuntimeClosed`）。

#### 已退役的 Effective State 不变量（历史）

以下条目描述已删除的解析器及其适配器，不约束当前代码。

1. **GitHub issue/PR 拥有当前任务身份。** Effective State 投影 Git、worktree 和 capability 事实。Handoff/resume 指针和 review/verification evidence 是 recovery 或 acceptance 输入，不授予任务所有权。Effective State 没有持久化的 JSON 读模型，旧 `.ai/harness/state/effective.json` 没有 reader。
2. **纯核心不做 IO。** `src/core/state`、`src/core/workflow` 与 `src/core/capabilities` 在纯核心 `src/core` 内（`src/core/ci/state-boundaries.ts#CORE_ROOTS`）。它们不能导入 `fs`、`child_process` 等运行时模块（`#FORBIDDEN_CORE_MODULES`），也不能导入 `src/cli` 或 `src/effects`（`src/effects/rules/code-boundaries.ts#checkStateBoundaries` 的 `CORE_REVERSE_IMPORT`）。门禁命令是 `bun run check:state-boundaries`，即 `rh rules check StateBoundaries`。
3. **版本 owner 是唯一的持久化输出。** `commitStateVersionAfter` 在 Git common dir 的锁内先重读权威源哈希，再写版本记录。revision 未变时它不写文件。写入失败不会暴露已消耗的版本号。
4. **写路径在仓库状态锁内串行。** 生产代码里只有 `rh state resolve` 调用 `resolveEffectiveState`。它先取 `.ai/harness/state/effective.lock`。锁目录从 canonical repository root 起逐级创建并验证；任何 symlink、非目录或 identity 变化都 fail closed。artifact 路径必须同时按 POSIX 与 Win32 语法保持在仓库内。源在稳定性循环之后又变化时，整轮只重试一次，第二次仍不一致就抛 `StateResolutionUnstableError`。
5. **只读路径不写任何东西。** `resolveEffectiveStateReadOnly` 走同一个稳定性循环，但不取锁，也不分配版本。它不取版本锁，直接报告最后发布的 `state_version`。每个 hook 事件、MCP `summarize_repo_harness_state` 和 Strategy 都只用这条路径。
6. **身份来自 GitHub issue/PR。** `task_id` 只是一个 64 位小写十六进制路径片段。Sprint 行解析已删除。
7. **任务锁保护保留的写入。** manual inbox 在任务锁中校验历史 owner。lease transition 和 cleanup writer 已删除。
8. **board 不取锁，也不授予执行权限。** 双采样暴露 torn read。GitHub issue 和 PR 保存当前任务 authority。
9. **公开 envelope 与版本语义固定。** 公开 envelope 是 `protocol: 2`、`kind: "repo-harness-effective-state"`；protocol 1 以 `effective_state_protocol_unsupported` fail closed。`state_revision` 由有序 source-hash 投影内容派生；`state_version` 持久、单调，revision 不变时稳定。只有 `state resolve` 分配版本；只读调用报告最后发布的版本，该版本可能属于另一个 revision。
10. **linked worktree 共享一个版本 owner。** 版本记录在 Git common dir，不是 worktree 本地计数器。并发 linked-worktree publisher 得到连续的 `1..N`，一次发布失败不消耗版本号。
11. **foreign worktree ownership 阻断。** 不推断 owner。CLI exit 语义保持：`0` 表示 resolved/unblocked，`1` 表示 resolved/blocked 或既有 operational failure，`2` 表示 usage 或 unknown-field error。blocked 的 `--field` 输出保持抑制。
12. **workflow profile 解析确定且 fail closed。** 必需风险信号缺失、无效或低于计算出的 risk floor 时失败。workflow-only 编辑不扩大 implementation scope；strict-category token 仍抬高 safety floor。
13. **adapter 只渲染、触发或 guard。** CLI、hook 与 MCP adapter 共用 core/effects 的同一组 surfaces。adapter 不拥有 workflow policy、artifact semantics 或 capability matching，也不复制 state 算法。Stop 发布 checkpoint 与 handoff/resume 视图，所以只读解析不代表每个 hook 事件都零写入。没有 feature flag、兼容 fallback 或第二套 steady-state 实现。
14. **MCP 工件写入以 revision 为前置条件。** MCP workflow-artifact 写工具要求 `expected_sha256`，布尔 `overwrite` 被拒绝，不重新解释。写入经过 symlink 与 regular-file guard、hash precondition、temp + fsync + rename + parent fsync。跨进程锁仍未实现，所以 guard 只在一个 server process 内精确，跨进程仍有 check-to-rename 窗口。

### 3.2 关键权衡

涉及版本 owner、resolver 与只读 Effective State 的行是历史记录。

| 决策 | 权衡 |
| --- | --- |
| 共享协调面是本 capability 的组件，不是独立 capability（2026-10-11 用户决定） | 协调面复用 Effective State 的工件读取、只读解析与纯核心门禁。它独立成 capability 会把这些调用变成跨 capability 依赖。代价是本 capability 有 50 个文件、约 13.9k 行，需要组件表来说明内部边界 |
| 版本 owner 放在 Git common dir，而不是 worktree 本地 | 所有 linked worktree 共享一个单调版本（§3.1 第 12 条）。代价是每次发布都要解析 common dir 并取第二把锁 |
| board 无锁读取，用双采样暴露撕裂 | 观察者不会串行化所有 agent。代价是读者可能拿到 `changed_during_read` 文档，只能当诊断用 |
| Hook、MCP 和 Strategy 只读 Effective State | 只读调用报告最后发布的 `state_version`。用 `state_revision` 判断内容是否变化。 |
| CLI 通过依赖注入把 resolver 传给命令函数 | 命令函数可以在测试中替换 resolver。代价是 CodeGraph 只记录 `references` 边，flow 选择器只能从 effects 层开始 |
| adapter 只渲染、触发或 guard | 每个 host 适配器共享同一套 pure projection 与 effects。代价是 adapter 不能针对 host 做语义特化，只能在渲染层表达差异 |

### 3.3 组件

组件 footprint 是组件节点上的 `source.include`。规模见 §1.5。

| 组件 | 职责 |
| --- | --- |
| `component.workflow-state.primary`（Workflow State Core） | 工件解析、风险 profile、policy schema、worktree sweep 调度，全部是纯核心 |
| `component.workflow-state.primary-effects`（Workflow State Helpers） | policy 读取、仓库内路径检查、capability ownership 解析 |
| `component.workflow-state.primary-cli`（Workflow State Commands） | `project-profile` 命令 |
| `component.workflow-state.coordination-plane` | worktree 安全与 task session admission 观察。它读取 policy 值，并调用 sweep 调度 |

coordination-plane 用文件名通配符声明 footprint（例如 `src/effects/state/coordination-*.ts`）。新的 `coordination-*` 文件自动归入该组件。其他新文件只归入 capability，直到有人把它加入某个组件。

### 3.4 10x 规模下先垮的点

1. **同步的 Git 调用。** 早期设计已记录：第一个 10x 压力点是重复的同步 Git 与源收集，不是纯投影。Effective State 的源收集已删除。worktree 清理与 ownership 解析仍使用同步 Git 调用。

锁的已知边界：PID reuse 可让 stale token 看起来仍 live；bounded timeout 与人工清理保持 mutual exclusion，且不引入 host-native 依赖。最终 identity check 之后的 hostile ancestor rename 需要 `openat`/dirfd，超出 portable Bun/Node boundary；静态与中间 symlink redirection 会被拒绝。

## 4. 歷史決策記錄(append-only)

### 2026-10-11 Capability node minted

- 本 capability 第一次进入架构模型。之前 `src/core/state/**`、`src/effects/state/**`、`src/core/workflow/**` 等 50 个文件没有任何 capability 节点（`docs/researches/20261011-archctx-signal-and-architecture-coverage.md`）。
- 共享协调面作为组件进入本 capability。早期协调面文档中“不 mint capability node”的记录已同步更新。
- `src/effects/review/diff-fingerprint.ts` 不归本 capability。并行的 acceptance-review 分组整体认领了 `src/effects/review/**`。

### 2026-11-03 删除 provider 看板、hook 看板切片与 session 发现链（#1507）

- 删除 state 的 `board` 子命令、[src/core/state/provider-board.ts](https://github.com/Ancienttwo/repo-harness/blob/a525f8716ecbda4dd1f0426ca0b2047a768ced58/src/core/state/provider-board.ts)、[src/effects/state/collect-provider-board-inputs.ts](https://github.com/Ancienttwo/repo-harness/blob/a525f8716ecbda4dd1f0426ca0b2047a768ced58/src/effects/state/collect-provider-board-inputs.ts) 与 [src/effects/state/collect-slice-inputs.ts](https://github.com/Ancienttwo/repo-harness/blob/a525f8716ecbda4dd1f0426ca0b2047a768ced58/src/effects/state/collect-slice-inputs.ts)。`flow.workflow-state.board` 与 `entrypoint.workflow-state.board` 一起删除。
- 删除 `readAdmittedTaskSessions`、`observeAdmittedSessionSource` 与 admitted session selector。PR #1541 合并后它们没有读者。`TASK_SESSIONS_MAX_ENTRIES` 留在 [src/core/sessions/task-sessions.ts](https://github.com/Ancienttwo/repo-harness/blob/65e8c8c6cee08416c6ebd16c4c0ff8bf766b50dc/src/core/sessions/task-sessions.ts)，因为当时的 operator task execution state 用它限制会话目录数（该读取方已随 #4359 删除）。
- coordination-plane 改名为 Task Session Admission and Historical Worktree Safety。它保留 session 观察失败码与只读 git runner，operator 的 task diff 与 doc session 读取用它们。

## Optimization Backlog

以下是回边与边界缺口。它们是重构证据，不是声明的关系。

- **coordination-plane 读取 task session 记录。** `src/effects/state/coordination-worktree-topology.ts:30` 从 `src/effects/terminal/task-session-record.ts`（execution-primitives）读取 `taskWorktreeRuntimeClosed`，在 prune 前确认 task runtime 已关闭。#1402 后 workflow-state 不导入 task-agent-host，模型也不再声明 coordination-plane → task-agent-host。coordination-plane 拥有 `src/effects/terminal/task-session-admission.ts`。
- **`diff-fingerprint.ts` 的归属（after arch-context#296）。** 它归 acceptance-review。`src/effects/state/state-capability-ownership.ts:5` 导入 `buildReviewSubject` 与 `isImplementationSurfacePath`，用它们确定 ownership 检查的路径。
- **resolver 留下的模型条目。** `component.workflow-state.primary-scripts` 没有源文件。`relation.workflow-state.primary.execution-primitives` 与 `relation.workflow-state.primary.contract-assets` 描述已删除的 resolver，而 primary 现在只含纯核心文件。候选：删除该组件，并把仍然存在的依赖改到 `component.workflow-state.primary-effects`。
- **workflow-state 不导入 publication（#907）。** `observeProviderBranchMergeCommit` 只被 worktree prune 调用，它在 `src/effects/state/coordination-provider-merge.ts`。模型中没有 `relation.workflow-state.imports.publication`。
- **coordination-plane footprint 用文件名 glob。** 它包含 `src/effects/state/coordination-*.ts` 与 `src/core/worktree-*`。新增同名模式的文件自动进入组件。
- **证据与状态分开。** 事件追加和只读观察使用 execution-primitives 的实现。状态解析不读取历史尝试记录。

## 2026-10-18: Slice C snapshot boundary

State snapshot no longer reads a task contract. Its contract presence and path
fields are removed. Recovery policy no longer contains `reviews_dir` or
`notes_dir`. Historical operator reads and worktree safety remain separate
from current GitHub task authority.

## 2026-10-25: Read-only adapters

Historical: the resolver, `rh state resolve` and the MCP state summary that
this entry describes are gone (checked 2026-12-31).

Every hook event and the MCP state summary use the read-only resolution. They
take no lock and write no state, and they report the last published
`state_version`. `rh state resolve` is the only version allocator.
The `.ai/harness/state/effective.json` cache had no reader and is deleted with
its writer.
