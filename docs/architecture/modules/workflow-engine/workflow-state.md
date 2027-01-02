# workflow-engine/workflow-state 架構文檔

## 3. P3:設計決策與不變量

Effective State 的决定、冻结不变量与 P2 解析轨迹已并入本章。Provider board、admission 与 worktree 安全的决策并入 `organization/task-fleet`。本文只保留本 capability 的边界与组件划分。

### 3.1 必须保持的不变量

1. **GitHub issue/PR 拥有当前任务身份。** Effective State 投影 Git、worktree 和 capability 事实。Handoff/resume 指针和 review/verification evidence 是 recovery 或 acceptance 输入，不授予任务所有权。Effective State 没有持久化的 JSON 读模型，旧 `.ai/harness/state/effective.json` 没有 reader。
2. **纯核心不做 IO。** `src/core/state`、`src/core/workflow` 与 `src/core/capabilities` 在纯核心 `src/core` 内（`src/core/ci/state-boundaries.ts#CORE_ROOTS`）。它们不能导入 `fs`、`child_process` 等运行时模块（`#FORBIDDEN_CORE_MODULES`），也不能导入 `src/cli` 或 `src/effects`（`src/effects/rules/code-boundaries.ts#checkStateBoundaries` 的 `CORE_REVERSE_IMPORT`）。门禁命令是 `bun run check:state-boundaries`，即 `rh rules check StateBoundaries`。
3. **Effective State 版本存储已退役（#4652）。** 原 Git common dir 版本 owner 与 `rh state` 已随 #4652 删除；当前仓库策略由 `src/effects/state/policy-file.ts` 只读解码并由 `src/effects/state/policy-update.ts` 统一更新。
4. **策略写入走单一事务路径。** `src/effects/state/policy-update.ts#updatePolicy` 先校验常规文件与无 symlink 路径，再经 `src/effects/fs-transaction.ts#applyAdoptionPlan` 写入 `.ai/harness/policy.json`；原 Effective State 状态锁与稳定性重试解析器已随 #4652 删除。
5. **策略读取保持只读并 fail closed。** `src/effects/state/policy-file.ts#readWorkflowPolicyFile` 通过 `src/core/workflow/policy-schema.ts#decodeWorkflowPolicy` 解码策略且不产生写入；原只读 Effective State 解析路径已随 #4652 删除。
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

| 决策 | 权衡 |
| --- | --- |
| 共享协调面是本 capability 的组件，不是独立 capability（2026-10-11 用户决定） | 协调面复用 Effective State 的工件读取、只读解析与纯核心门禁。它独立成 capability 会把这些调用变成跨 capability 依赖。代价是本 capability 有 50 个文件、约 13.9k 行，需要组件表来说明内部边界 |
| 版本 owner 放在 Git common dir，而不是 worktree 本地 | 所有 linked worktree 共享一个单调版本（§3.1 第 12 条）。代价是每次发布都要解析 common dir 并取第二把锁 |
| board 无锁读取，用双采样暴露撕裂 | 观察者不会串行化所有 agent。代价是读者可能拿到 `changed_during_read` 文档，只能当诊断用 |
| Hook、MCP 和 Strategy 只读 Effective State | 只读调用报告最后发布的 `state_version`。用 `state_revision` 判断内容是否变化。 |
| CLI 通过依赖注入把 resolver 传给命令函数 | 命令函数可以在测试中替换 resolver。代价是 CodeGraph 只记录 `references` 边，flow 选择器只能从 effects 层开始 |
| adapter 只渲染、触发或 guard | 每个 host 适配器共享同一套 pure projection 与 effects。代价是 adapter 不能针对 host 做语义特化，只能在渲染层表达差异 |

### 3.3 组件

组件 footprint 是组件节点上的 `source.include`。数字来自 `archctx refactor scan`（2026-10-11）。

| 组件 | 文件 / 行 | 职责 | 主要出向关系 |
| --- | ---: | --- | --- |
| `component.workflow-state.primary`（Effective State Resolver） | 17 / 4,434 | 工件解析、风险 profile、稳定读取、版本发布、`state` CLI、`interfaces/**`、边界门禁 | execution-primitives（状态锁与版本锁）、contract-assets（能力注册表） |
| `component.workflow-state.coordination-plane`（Shared Coordination Plane） | 28 / 8,924 | worktree 安全与 task session admission 观察 | primary（工件读取与 owner 只读解析）、execution-primitives（任务锁、worktree 拓扑） |

coordination-plane 用文件名通配符声明 footprint（例如 `src/effects/state/coordination-*.ts`）。新的 `coordination-*` 文件自动归入该组件。其他新文件只归入 capability，直到有人把它加入某个组件。

### 3.4 10x 规模下先垮的点

1. **同步的 Git 与源收集。** 早期设计已记录：第一个 10x 压力点是重复的同步 Git 与源收集，不是纯投影。hook 侧现在走无锁的只读解析，剩余的重试边界记在 `hook-adapters.md` §3.4 第 5 条。

锁的已知边界：PID reuse 可让 stale token 看起来仍 live；bounded timeout 与人工清理保持 mutual exclusion，且不引入 host-native 依赖。最终 identity check 之后的 hostile ancestor rename 需要 `openat`/dirfd，超出 portable Bun/Node boundary；静态与中间 symlink redirection 会被拒绝。
