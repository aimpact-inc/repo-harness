# workflow-engine/contract-assets 架构文档

## 3. P3：设计决策与不变量

生成仓库必须能在没有任何服务的情况下自证。tracked 契约文件是持久真相。`.ai/harness/checks/*`、handoff packet、failure log、worktrees 与 run snapshots 都是 ignored runtime 状态。删掉或损坏 ignored 缓存不能让版本回退：`state_version` 是 Git common dir 下的单调计数器（见 workflow-state），`state_revision` 是确定性内容哈希。

### 3.1 必须保持的不变量

| # | 不变量 | 执行者 |
| --- | --- | --- |
| I1 | `assets/workflow-contract.v1.json` 是唯一契约主体；`.ai/harness/policy.json` 是仓库 opt-in 的唯一文件 | `tests/cli/adoption-plan.test.ts` “rh init writes only the policy, registry, root context, scripts and ignore block” |
| I2 | `helpers.scripts` 与 `helpers.descriptions` 一一对应，描述非空 | `src/effects/runtime/helper-runner.ts:246-268` + `tests/workflow-contract.test.ts` |
| I3 | `helpers.scripts` 是“有哪些 helper”的唯一 id 列表；descriptions 只挂显示数据 | 契约结构 + 上述双向校验 |
| I4 | `context.capability_source` 选择唯一 capability 权威。本仓库是 `archcontext`，读 `.archcontext/model/nodes/*.yaml`；不双读，不回退 | `.ai/harness/policy.json:12`；`src/core/capabilities/registry.ts:514` |
| I5 | archcontext 模式下，路径归属只由 `archctx resolve` 决定。注册表不检查 include 形状，也接受 `source.exclude`。歧义归属与 archctx 失败都 fail closed。registry 模式仍按最长前缀匹配，同长度歧义 fail closed | `registry.ts` 的 `capabilityPathResolutionFromArchcontextOwners`、`src/effects/architecture/archcontext-owners.ts`、`registry.ts` 的 `matchCapabilityPath` |
| I6 | 受保护 helper 的 source、helper、HOME、PATH 与解释器解析不受调用者影响 | `protectedChildEnv()`（`helper-runner.ts:73`）、`resolveHelperRuntime(env, !protectedHelper)`（`:367`） |
| I7 | merge gate 对每个候选都必需。它没有启用位，所以候选不能自我豁免。推送前，`pre-push` 按目标 base 扫描候选 diff；`fingerprint` 只报告身份 | `scripts/merge-gate.ts` 的 `runMergeGateCli`（`:284`，`const required = true`）；`scripts/ship-worktrees.sh:884`（`merge-gate.ts pre-push --base`） |
| I8 | 55 个 helper 中 52 个与 `scripts/` 逐字节一致；3 个例外由投影脚本声明：`capability-resolver.ts` 与 `recovery-view-cli.ts` 带 `@generated-from` 头，`acceptance-receipt.ts` 只改写一条 import 路径 | `bun run check:helpers`；`scripts/sync-helper-sources.ts:48`、`:88`、`:108-113` |
| I9 | 本地 contract publication 每个 work package 只向 target 增加一个 commit，publication tree 必须与 seal 验证后的 lifecycle HEAD 一致 | `scripts/contract-worktree.sh` 的 `publication_prepared` journal phase |

本 capability 还依赖两条外部不变量。它们不归这里执行：adoption 事务不会静默覆盖用户内容（public-surface.adoption）；install profile 的唯一 authored 权威是 `profile`（hook-adapters 与 global-runtime-reconciliation）。

### 3.2 关键权衡

- **契约是 JSON 而非可执行配置。** 代价是表达力弱。收益是 byte parity 可判定、diff 可读、任何语言都能校验。
- **超时按类别硬编码而非策略可配。** 普通 helper 120 s，closeout helper 900 s，verifier helper 3,660 s（`helper-runner.ts:20-23`）。策略文件因此不能变成无限挂起的入口。
- **Branch shipping freezes the candidate commit.** A failure before push can restore the local journal snapshot. After push, recovery preserves the external effect. Contract finish and local merge are removed.
- **`merge-gate` 不调用 provider。** 它是确定性封印，不是语义评审。语义验收由独立的 AcceptanceReceipt 承担。闸门因此可离线、可重放。
- **证据边界不等于 public commit 边界。** source branch 保留 checkpoint 与 lifecycle commits。local merge 用 frozen target base 加 verified lifecycle tree 合成一个 publication commit。代价是 source topology 不进入 target ancestry。
- **lease 与 closeout journal 没有跨存储原子事务。** abort 先幂等恢复 lease，再把 journal 标为 `aborted`。两步之间崩溃时，`recover abort` 重放同一个 fenced transition。
- **组件按职责拆，不按目录拆（2026-10-11）。** 五个组件各自对应一个入口面。代价是 `scripts/` 下的文件只能逐个列出，因为同一目录还有其他 capability 的脚本。

### 3.3 组件

组件 footprint 是组件节点上的 `source.include`。数字来自 `archctx refactor scan`（2026-10-11）。capability 本身还保留 4 个多重归属文件（reference configs），等待 arch-context#296。

| 组件 | 文件 / 行 | 职责 | 主要出向关系 |
| --- | ---: | --- | --- |
| `component.contract-assets.primary`（Workflow Contract And Policy） | 12 / 4,410 | 契约主体、契约加载器与 context 文件检查 | capability-registry |
| `component.contract-assets.capability-registry` | 148 / 6,981 | `.archcontext/**` 模型文件、纯注册表、resolver 与 config CLI、capability context 命令 | 无组件外调用；workflow-state 的 resolver 调用它 |
| `component.contract-assets.template-projection`（可扩展） | 180 / 35,687 | standalone resolver 与 reference config 投影、`rh init` | primary、planning-helpers、workflow-state、execution-primitives、adoption、hook-adapters、global-runtime-reconciliation |
| `component.contract-assets.contract-worktree-lifecycle` | 8 / 6,505 | worktree 生命周期、publication、merge gate、contract brief runner、归档 | workflow-state（worktree 拓扑锁）、execution-primitives（Git binary） |
| `component.contract-assets.planning-helpers` | 21 / 4,034 | spec、失败摘要与 SQL 检查 helper，`run` 命令，受保护 helper runner | execution-primitives（有界子进程） |

template-projection 标记为可扩展。`assets/templates/helpers/` 现在只有 `capability-resolver.ts`，它是投影副本。`src/cli/commands/init.ts` 是一个组合根。按本次提案的归属，它导入 8 个其他 capability 的代码。现在不拆。

### 3.4 10x 规模下先垮的点

按“先垮”排序：

1. **helper 数量增长（当前 53）。** 每加一个 helper 要改 3 处：`helpers.scripts`、`helpers.descriptions`、`scripts/<name>`。包只投影 `capability-resolver.ts`，其他 helper 从包内 `scripts/` 运行。
2. **policy 顶层域数量（当前 25）。** `deepMergeDefaults`（`src/effects/adoption/standard-plan.ts:236`）是无 schema 的结构合并。域数继续涨时，“默认值改了但已装仓库拿不到”这类偏差更难发现。
3. **capability 数量（当前 29 个节点）与最长前缀匹配。** 注册表不支持 exclude，`scripts/` 这类共享目录只能逐个列文件。新脚本默认没有 owner。
4. **`assets/templates/` 21,876 行。** 它是投影，正确性由 `--check` 保证。但每次 helper 改动都在 diff 里出现两次，review 信噪比下降。

最小连贯的护栏仍是现有那套：parity 测试、`sync-helper-sources.ts --check`、`capability-resolver validate` 与自迁移 dry-run。下一步应给 `.ai/harness/policy.json` 引入 schema 版本与迁移断言，而不是加抽象。
